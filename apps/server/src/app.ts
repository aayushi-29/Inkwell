import Fastify, { type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import * as Y from 'yjs';
import {
  docCan,
  FRAGMENT,
  permissionMatrix,
  Roles,
  systemCan,
  SystemRoles,
  type DocPermission,
  type Role,
  type SystemPermission,
  type SystemRole,
} from '@inkwell/protocol';
import { generateSessionCode, UNIQUE_VIOLATION } from './sessions.js';
import { fragmentToText } from '@inkwell/protocol/text';
import { listOf, type Config } from './config.js';
import type { Repo } from './repo.js';
import type { TokenService } from './auth/jwt.js';
import type { LoginLockout } from './auth/lockout.js';
import type { SessionCache } from './auth/session-cache.js';
import type { TicketStore } from './auth/tickets.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from './auth/password.js';
import { rateLimit } from './redis.js';
import type { Redis } from 'ioredis';
import type { Bus } from './sync/bus.js';
import type { DocManager } from './sync/docs.js';
import type { Metrics } from './metrics.js';
import type { Logger } from './logger.js';
import { appOrigin } from './config.js';
import { randomBytes, createHash } from 'node:crypto';
import type { Mailer } from './mailer.js';

export interface AppDeps {
  cfg: Config;
  repo: Repo;
  sessions: SessionCache;
  tokens: TokenService;
  tickets: TicketStore;
  lockout: LoginLockout;
  redis: Redis;
  bus: Bus;
  docs: DocManager;
  metrics: Metrics;
  log: Logger;
  ready: () => Promise<boolean>;
  mailer: Mailer;
}

/** The caller, as checked against the database on every request. */
export interface AuthedUser {
  sub: string;
  email: string;
  name: string;
  systemRole: SystemRole;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthedUser;
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** A stable machine-readable tag, for the one or two cases where the client branches on more than the status code. */
    readonly code?: string,
  ) {
    super(message);
  }
}

const email = z.string().trim().toLowerCase().email().max(254);
const signupBody = z.object({
  email,
  name: z.string().trim().min(1).max(80),
  password: z.string().min(8).max(200),
});
const loginBody = z.object({ email, password: z.string().min(1).max(200) });
const nameBody = z.object({ name: z.string().trim().min(1).max(80) });
const changePasswordBody = z.object({ current_password: z.string().min(1).max(200), new_password: z.string().min(8).max(200) });
const emailOnlyBody = z.object({ email });
const resetPasswordBody = z.object({ token: z.string().trim().min(1).max(512), password: z.string().min(8).max(200) });
const verifyEmailBody = z.object({ token: z.string().trim().min(1).max(512) });
const deleteAccountBody = z.object({ password: z.string().min(1).max(200) });
const folderNameBody = z.object({ name: z.string().trim().min(1).max(80) });
const docFolderBody = z.object({ folder_id: z.string().uuid().nullable() });
const titleBody = z.object({ title: z.string().trim().min(1).max(200) });
const shareRole = z.enum(['editor', 'commenter', 'viewer']);
const memberBody = z.object({ email, role: shareRole });
const transferBody = z.object({ email });
const adminUserPatch = z
  .object({ system_role: z.enum(SystemRoles).optional(), disabled: z.boolean().optional() })
  .refine((b) => b.system_role !== undefined || b.disabled !== undefined, 'nothing to change');
const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const auditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });
const roleBody = z.object({ role: shareRole });
const sessionAccess = z.enum(['editor', 'viewer']);
const startSessionBody = z.object({ access: sessionAccess.default('editor') });
const sessionAccessBody = z.object({ access: sessionAccess });
const joinCode = z.object({ code: z.string().trim().toUpperCase().min(1).max(32) });
/** A Yjs relative position, base64. Small: an item id plus a type reference. */
const anchor = z
  .string()
  .max(2048)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'not base64');
const commentBody = z.string().trim().min(1).max(5000);
const newThreadBody = z.object({ anchor_from: anchor, anchor_to: anchor, quote: z.string().max(1000), body: commentBody });
const replyBody = z.object({ body: commentBody });
const threadPatch = z.object({ resolved: z.boolean() });
const versionBody = z.object({ name: z.string().trim().min(1).max(120) });
const ticketBody = z.object({ docId: z.string().uuid() });

export async function buildApp(d: AppDeps) {
  const app = Fastify({
    loggerInstance: d.log,
    bodyLimit: 256 * 1024,
    // Only our own gateway may set X-Forwarded-For; see config.TRUST_PROXY.
    trustProxy: d.cfg.TRUST_PROXY,
    // Correlate a request across the gateway and the server logs.
    requestIdHeader: 'x-request-id',
  });
  const admins = new Set(listOf(d.cfg.ADMIN_EMAILS).map((e) => e.toLowerCase()));

  await app.register(cors, {
    origin: d.cfg.CORS_ORIGIN.split(',').map((s) => s.trim()),
    credentials: false,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Request-Id', req.id);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.status(400).send({ error: 'invalid input', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: (err as Error).message });
    req.log.error({ err }, 'request failed');
    return reply.status(500).send({ error: 'internal error' });
  });

  /**
   * Verify the JWT, then check it against the database: the account must
   * still exist, not be suspended, and the token's version must match (a
   * "sign out everywhere" or an admin action bumps it). The system role comes
   * from the database, never from the token, so role changes apply at once.
   */
  const auth = async (req: FastifyRequest): Promise<AuthedUser> => {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) throw new HttpError(401, 'sign in required');
    let claims;
    try {
      claims = await d.tokens.verify(h.slice(7));
    } catch {
      throw new HttpError(401, 'session expired, sign in again');
    }
    const st = await d.sessions.get(claims.sub);
    if (!st || st.disabled_at || st.token_version !== claims.tv) {
      d.metrics.authEvents.inc({ event: 'token_rejected' });
      throw new HttpError(401, 'session ended, sign in again');
    }
    req.user = { sub: st.id, email: st.email, name: st.name, systemRole: st.system_role };
    return req.user;
  };

  /** Workspace level permission (create documents, admin). */
  const requireSystem = (u: AuthedUser, perm: SystemPermission) => {
    if (!systemCan(u.systemRole, perm)) throw new HttpError(403, 'not allowed');
  };

  /**
   * Document level permission. Not a member at all gives 404, not 403, so
   * nobody can probe which document ids exist. A member without the
   * permission gets 403.
   */
  const requireDoc = async (docId: string, userId: string, perm: DocPermission): Promise<Role> => {
    const role = await d.repo.roleOf(docId, userId);
    if (!role) throw new HttpError(404, 'document not found');
    if (!docCan(role, perm)) throw new HttpError(403, 'not allowed');
    return role;
  };

  /** Close the user's live WebSockets on every server. */
  const kickUser = async (userId: string) => {
    // Forget locally first, so this server is right even before Redis echoes the message back.
    d.sessions.forget(userId);
    await d.bus.publishControl({ kind: 'user', userId });
  };

  const limitAuth = async (req: FastifyRequest) => {
    if (!(await rateLimit(d.redis, `auth:${req.ip}`, d.cfg.AUTH_RATE_LIMIT, 60))) {
      d.metrics.authEvents.inc({ event: 'ip_rate_limited' });
      throw new HttpError(429, 'too many attempts, try again in a minute');
    }
  };

  const session = async (u: { id: string; email: string; name: string; system_role: SystemRole; token_version: number }) => ({
    token: await d.tokens.sign({ sub: u.id, email: u.email, name: u.name, tv: u.token_version }),
    user: { id: u.id, email: u.email, name: u.name, system_role: u.system_role },
  });

  // ---- static web app (single-instance hosts only; see STATIC_DIR) ---------
  if (d.cfg.STATIC_DIR) {
    await app.register(fastifyStatic, { root: d.cfg.STATIC_DIR, index: false, wildcard: false });
    // The web app routes itself with a URL hash (#/login, #/doc/<id>), so the
    // server only ever needs to hand back index.html; it never sees the route.
    app.setNotFoundHandler((req, reply) => {
      if (req.raw.method === 'GET' && !req.url.startsWith('/api') && !req.url.startsWith('/ws')) {
        return reply.sendFile('index.html');
      }
      return reply.status(404).send({ error: 'not found' });
    });
  }

  // ---- health --------------------------------------------------------------
  app.get('/healthz', async () => ({ ok: true, node: d.cfg.NODE_ID }));
  app.get('/readyz', async (_req, reply) => {
    const ok = await d.ready();
    return reply.status(ok ? 200 : 503).send({ ok, node: d.cfg.NODE_ID });
  });
  app.get('/metrics', async (_req, reply) => {
    reply.header('Content-Type', d.metrics.registry.contentType);
    return d.metrics.registry.metrics();
  });

  // ---- accounts ------------------------------------------------------------

  /** Issues a fresh verification link for an account, emailing it when a mailer is configured. Returns the link only when it wasn't (e)mailed. */
  const sendVerification = async (user: { id: string; email: string }): Promise<string | undefined> => {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('base64url');
    await d.repo.createEmailVerification(user.id, tokenHash, new Date(Date.now() + 24 * 60 * 60 * 1000));
    const verifyUrl = `${appOrigin(d.cfg)}/#/verify-email/${token}`;
    const { sent } = await d.mailer.sendVerification(user.email, verifyUrl);
    return sent ? undefined : verifyUrl;
  };

  app.post('/api/auth/signup', async (req, reply) => {
    await limitAuth(req);
    const body = signupBody.parse(req.body);
    const role: SystemRole = admins.has(body.email) ? 'admin' : 'member';
    const user = await d.repo.createUser(body.email, body.name, await hashPassword(body.password), role);
    if (!user) throw new HttpError(409, 'an account with this email already exists');
    await d.repo.audit(null, user.id, 'signup', { system_role: role });
    const verify_url = await sendVerification(user);
    // No token yet: signing in has to wait until the email is confirmed.
    return reply.status(201).send({ ok: true, email: user.email, verify_url });
  });

  app.post('/api/auth/login', async (req) => {
    await limitAuth(req);
    const body = loginBody.parse(req.body);
    const locked = await d.lockout.lockedFor(body.email);
    if (locked) {
      d.metrics.authEvents.inc({ event: 'locked_attempt' });
      throw new HttpError(429, `too many failed sign ins for this account, try again in ${Math.ceil(locked / 60)} minutes`);
    }
    const user = await d.repo.userByEmail(body.email);
    // Hash even when the user does not exist, so timing does not reveal emails.
    const ok = await verifyPassword(body.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      const nowLocked = await d.lockout.fail(body.email);
      d.metrics.authEvents.inc({ event: nowLocked ? 'account_locked' : 'login_failed' });
      if (user) await d.repo.audit(null, user.id, nowLocked ? 'account_locked' : 'login_failed', { ip: req.ip });
      throw new HttpError(401, 'wrong email or password');
    }
    await d.lockout.succeed(body.email);
    // Only after the right password, so suspension or an unverified email does not reveal which emails have accounts.
    if (user.disabled_at) throw new HttpError(403, 'this account is suspended, contact an admin');
    if (!user.email_verified_at) throw new HttpError(403, 'verify your email first, check your inbox for the link', 'email_unverified');
    await d.repo.markLogin(user.id);
    await d.repo.audit(null, user.id, 'login', { ip: req.ip });
    return session(user);
  });

  /** Follows the link in a verification email: confirms the address and signs the account in. */
  app.post('/api/auth/verify-email', async (req) => {
    await limitAuth(req);
    const { token } = verifyEmailBody.parse(req.body);
    const tokenHash = createHash('sha256').update(token).digest('base64url');
    const user = await d.repo.consumeEmailVerification(tokenHash);
    if (!user) throw new HttpError(400, 'that verification link is invalid or has expired');
    await d.repo.audit(null, user.id, 'email_verified');
    return session(user);
  });

  /** Always looks the same whether or not the account exists or is already verified, so it can't be used to find accounts. */
  app.post('/api/auth/resend-verification', async (req) => {
    await limitAuth(req);
    const { email: addr } = emailOnlyBody.parse(req.body);
    const user = await d.repo.userByEmail(addr);
    const verify_url = user && !user.disabled_at && !user.email_verified_at ? await sendVerification(user) : undefined;
    return { ok: true, verify_url };
  });

  /** Sign out on every device: bumps the token version and closes live sockets. */
  app.post('/api/auth/logout-all', async (req) => {
    const u = await auth(req);
    await d.repo.bumpTokenVersion(u.sub);
    await kickUser(u.sub);
    await d.repo.audit(null, u.sub, 'logout_all');
    return { ok: true };
  });

  app.get('/api/me', async (req) => {
    const u = await auth(req);
    const m = permissionMatrix();
    return { id: u.sub, email: u.email, name: u.name, system_role: u.systemRole, permissions: m.system[u.systemRole] };
  });

  app.get('/api/permissions', async (req) => {
    await auth(req);
    return permissionMatrix();
  });

  app.patch('/api/me', async (req) => {
    const u = await auth(req);
    const { name } = nameBody.parse(req.body);
    await d.repo.renameSelf(u.sub, name);
    await d.repo.audit(null, u.sub, 'rename_self', { name });
    return { ok: true };
  });

  /** Change password while signed in: re-signs this session's token so the current device stays in, others are signed out. */
  app.post('/api/auth/change-password', async (req) => {
    const u = await auth(req);
    const { current_password, new_password } = changePasswordBody.parse(req.body);
    const hash = await d.repo.passwordHash(u.sub);
    if (!hash || !(await verifyPassword(current_password, hash))) throw new HttpError(401, 'current password is incorrect');
    const fresh = await d.repo.setPassword(u.sub, await hashPassword(new_password));
    if (!fresh) throw new HttpError(404, 'account not found');
    await d.repo.audit(null, u.sub, 'change_password');
    return session(fresh);
  });

  /**
   * Deletes the account and every document it owns. A document it only
   * belongs to (shared with it, invited to) is untouched for everyone else;
   * this just drops that membership. Requires the current password, since
   * there's no undo.
   */
  app.post('/api/auth/delete-account', async (req) => {
    const u = await auth(req);
    const { password } = deleteAccountBody.parse(req.body);
    const hash = await d.repo.passwordHash(u.sub);
    if (!hash || !(await verifyPassword(password, hash))) throw new HttpError(401, 'current password is incorrect');
    const result = await d.repo.deleteAccount(u.sub);
    if (result.status === 'last_admin') {
      throw new HttpError(409, 'the workspace needs at least one active admin; make someone else admin first');
    }
    if (result.status === 'not_found') throw new HttpError(404, 'account not found');
    for (const docId of result.docIds) await d.bus.publishControl({ kind: 'deleted', docId });
    await kickUser(u.sub);
    return { ok: true };
  });

  /** Always looks the same whether or not the email exists, so it can't be used to find accounts. */
  app.post('/api/auth/forgot-password', async (req) => {
    await limitAuth(req);
    const { email: addr } = emailOnlyBody.parse(req.body);
    const user = await d.repo.userByEmail(addr);
    let resetUrl: string | undefined;
    if (user && !user.disabled_at) {
      const token = randomBytes(32).toString('base64url');
      const tokenHash = createHash('sha256').update(token).digest('base64url');
      await d.repo.createPasswordReset(user.id, tokenHash, new Date(Date.now() + 60 * 60 * 1000));
      resetUrl = `${appOrigin(d.cfg)}/#/reset-password/${token}`;
      const { sent } = await d.mailer.sendPasswordReset(user.email, resetUrl);
      await d.repo.audit(null, user.id, 'password_reset_requested', { sent });
      // An email went out: don't also hand the link back in the response.
      if (sent) resetUrl = undefined;
    }
    // No email service configured (or no such account): the caller still gets
    // a working link back, so the feature works end to end without one.
    return { ok: true, reset_url: resetUrl };
  });

  app.post('/api/auth/reset-password', async (req) => {
    await limitAuth(req);
    const { token, password } = resetPasswordBody.parse(req.body);
    const tokenHash = createHash('sha256').update(token).digest('base64url');
    const userId = await d.repo.consumePasswordReset(tokenHash);
    if (!userId) throw new HttpError(400, 'that reset link is invalid or has expired');
    await d.repo.setPassword(userId, await hashPassword(password));
    await kickUser(userId);
    await d.repo.audit(null, userId, 'password_reset');
    return { ok: true };
  });

  // ---- folders ---------------------------------------------------------
  // Personal to each viewer: see repo.ts for why this isn't a column on documents.
  app.get('/api/folders', async (req) => {
    const u = await auth(req);
    return { folders: await d.repo.listFolders(u.sub) };
  });

  app.post('/api/folders', async (req, reply) => {
    const u = await auth(req);
    const { name } = folderNameBody.parse(req.body);
    return reply.status(201).send(await d.repo.createFolder(u.sub, name));
  });

  app.patch<{ Params: { id: string } }>('/api/folders/:id', async (req) => {
    const u = await auth(req);
    const { name } = folderNameBody.parse(req.body);
    if (!(await d.repo.renameFolder(u.sub, req.params.id, name))) throw new HttpError(404, 'folder not found');
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/folders/:id', async (req) => {
    const u = await auth(req);
    if (!(await d.repo.deleteFolder(u.sub, req.params.id))) throw new HttpError(404, 'folder not found');
    return { ok: true };
  });

  // ---- documents -----------------------------------------------------------
  app.get('/api/docs', async (req) => {
    const u = await auth(req);
    return { docs: await d.repo.listDocs(u.sub) };
  });

  app.post('/api/docs', async (req, reply) => {
    const u = await auth(req);
    requireSystem(u, 'docs.create');
    const { title } = titleBody.parse(req.body);
    const doc = await d.repo.createDoc(u.sub, title);
    await d.repo.audit(doc.id, u.sub, 'create', { title });
    return reply.status(201).send({ id: doc.id, title, role: 'owner' });
  });

  app.get<{ Params: { id: string } }>('/api/docs/:id', async (req) => {
    const u = await auth(req);
    const role = await requireDoc(req.params.id, u.sub, 'doc.read');
    const meta = await d.repo.docMeta(req.params.id);
    if (!meta) throw new HttpError(404, 'document not found');
    const perms = permissionMatrix().document[role];
    return { id: meta.id, title: meta.title, role, permissions: perms, updated_at: meta.updated_at };
  });

  app.patch<{ Params: { id: string } }>('/api/docs/:id', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.rename');
    const { title } = titleBody.parse(req.body);
    await d.repo.renameDoc(req.params.id, title);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/docs/:id', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.delete');
    await d.repo.softDeleteDoc(req.params.id);
    await d.repo.audit(req.params.id, u.sub, 'delete');
    await d.bus.publishControl({ kind: 'deleted', docId: req.params.id });
    return { ok: true };
  });

  /** Which of the caller's own folders this document sits in. Any member may file their own copy of the list; it doesn't touch anyone else's. */
  app.patch<{ Params: { id: string } }>('/api/docs/:id/folder', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.read');
    const { folder_id } = docFolderBody.parse(req.body);
    if (!(await d.repo.setDocFolder(req.params.id, u.sub, folder_id))) throw new HttpError(400, 'not one of your folders');
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/api/docs/:id/export.txt', async (req, reply) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.read');
    const state = await d.docs.encodeState(req.params.id);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    const text = fragmentToText(doc.getXmlFragment(FRAGMENT));
    doc.destroy();
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    return text;
  });

  // ---- sharing -------------------------------------------------------------
  app.get<{ Params: { id: string } }>('/api/docs/:id/members', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.read');
    return { members: await d.repo.members(req.params.id) };
  });

  app.post<{ Params: { id: string } }>('/api/docs/:id/members', async (req, reply) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.share');
    const body = memberBody.parse(req.body);
    const target = await d.repo.userByEmail(body.email);
    if (!target) throw new HttpError(404, 'no account with that email yet');
    if (target.id === u.sub) throw new HttpError(400, 'you already own this document');
    await d.repo.setMember(req.params.id, target.id, body.role);
    await d.repo.audit(req.params.id, u.sub, 'share', { email: target.email, role: body.role });
    await d.bus.publishControl({ kind: 'role', docId: req.params.id, userId: target.id, role: body.role });
    return reply.status(201).send({ user_id: target.id, email: target.email, name: target.name, role: body.role });
  });

  app.patch<{ Params: { id: string; userId: string } }>('/api/docs/:id/members/:userId', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.share');
    const { role } = roleBody.parse(req.body);
    const current = await d.repo.roleOf(req.params.id, req.params.userId);
    if (!current) throw new HttpError(404, 'not a member');
    if (current === 'owner') throw new HttpError(400, 'the owner role cannot be changed');
    await d.repo.setMember(req.params.id, req.params.userId, role);
    await d.repo.audit(req.params.id, u.sub, 'change_role', { user_id: req.params.userId, role });
    await d.bus.publishControl({ kind: 'role', docId: req.params.id, userId: req.params.userId, role });
    return { ok: true };
  });

  app.delete<{ Params: { id: string; userId: string } }>('/api/docs/:id/members/:userId', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.share');
    const current = await d.repo.roleOf(req.params.id, req.params.userId);
    if (current === 'owner') throw new HttpError(400, 'the owner cannot be removed');
    if (!(await d.repo.removeMember(req.params.id, req.params.userId))) throw new HttpError(404, 'not a member');
    await d.repo.audit(req.params.id, u.sub, 'unshare', { user_id: req.params.userId });
    await d.bus.publishControl({ kind: 'role', docId: req.params.id, userId: req.params.userId, role: null });
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/api/docs/:id/activity', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.activity');
    return { activity: await d.repo.auditFor(req.params.id) };
  });

  /** Hand ownership to an existing member; the old owner becomes an editor. */
  app.post<{ Params: { id: string } }>('/api/docs/:id/transfer', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.transfer');
    const { email: to } = transferBody.parse(req.body);
    const target = await d.repo.userByEmail(to);
    const targetRole = target ? await d.repo.roleOf(req.params.id, target.id) : null;
    if (!target || !targetRole) throw new HttpError(400, 'share the document with them first');
    if (target.id === u.sub) throw new HttpError(400, 'you already own this document');
    if (target.disabled_at) throw new HttpError(400, 'that account is suspended');
    await d.repo.transferOwnership(req.params.id, u.sub, target.id);
    await d.repo.audit(req.params.id, u.sub, 'transfer', { to: target.email });
    await d.bus.publishControl({ kind: 'role', docId: req.params.id, userId: target.id, role: 'owner' });
    await d.bus.publishControl({ kind: 'role', docId: req.params.id, userId: u.sub, role: 'editor' });
    return { ok: true };
  });

  // ---- live sessions ---------------------------------------------------
  // A Meet-style join code for a document: while it's active, anyone signed
  // in who has the code can open the document with editor or viewer access,
  // without the owner inviting them by email first. Only the owner can start,
  // adjust or end one (same bar as sharing). Ending it revokes access from
  // everyone it was the one to let in.
  const rank = (r: Role) => Roles.indexOf(r);

  /** Ends a session (if any) and revokes access from everyone it was the one to grant. */
  const endLiveSession = async (docId: string, live: { id: string }) => {
    const guests = await d.repo.endSession(live.id);
    for (const userId of guests) {
      await d.repo.removeMember(docId, userId);
      await d.bus.publishControl({ kind: 'role', docId, userId, role: null });
    }
    return guests.length;
  };

  app.get<{ Params: { id: string } }>('/api/docs/:id/sessions/active', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.share');
    const live = await d.repo.activeSession(req.params.id);
    return { session: live && { code: live.code, access: live.access } };
  });

  app.post<{ Params: { id: string } }>('/api/docs/:id/sessions', async (req, reply) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.share');
    const { access } = startSessionBody.parse(req.body ?? {});
    const already = await d.repo.activeSession(req.params.id);
    if (already) await endLiveSession(req.params.id, already);
    let live: Awaited<ReturnType<typeof d.repo.startSession>> | null = null;
    for (let attempt = 0; !live && attempt < 5; attempt++) {
      try {
        live = await d.repo.startSession(req.params.id, u.sub, access, generateSessionCode());
      } catch (e) {
        if ((e as { code?: string }).code !== UNIQUE_VIOLATION || attempt === 4) throw e;
      }
    }
    await d.repo.audit(req.params.id, u.sub, 'session_start', { access });
    return reply.status(201).send({ session: { code: live!.code, access: live!.access } });
  });

  app.patch<{ Params: { id: string } }>('/api/docs/:id/sessions/active', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.share');
    const { access } = sessionAccessBody.parse(req.body);
    const live = await d.repo.activeSession(req.params.id);
    if (!live) throw new HttpError(404, 'no live session');
    await d.repo.setSessionAccess(live.id, access);
    await d.repo.audit(req.params.id, u.sub, 'session_access', { access });
    return { session: { code: live.code, access } };
  });

  app.post<{ Params: { id: string } }>('/api/docs/:id/sessions/active/end', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.share');
    const live = await d.repo.activeSession(req.params.id);
    if (!live) throw new HttpError(404, 'no live session');
    const guests = await endLiveSession(req.params.id, live);
    await d.repo.audit(req.params.id, u.sub, 'session_end', { guests });
    return { ok: true };
  });

  /** Anyone signed in can try a code; a bad or ended one just looks like "not found". */
  app.post('/api/sessions/join', async (req) => {
    const u = await auth(req);
    const { code } = joinCode.parse(req.body);
    const live = await d.repo.sessionByCode(code);
    if (!live) throw new HttpError(404, 'that session code is invalid or has ended');
    const current = await d.repo.roleOf(live.doc_id, u.sub);
    if (!current || rank(current) > rank(live.access)) {
      await d.repo.setMember(live.doc_id, u.sub, live.access);
      await d.repo.recordSessionJoin(live.id, u.sub, true);
      await d.bus.publishControl({ kind: 'role', docId: live.doc_id, userId: u.sub, role: live.access });
    } else {
      await d.repo.recordSessionJoin(live.id, u.sub, false);
    }
    await d.repo.audit(live.doc_id, u.sub, 'session_join', {});
    const meta = await d.repo.docMeta(live.doc_id);
    return { doc_id: live.doc_id, title: meta?.title ?? 'Untitled' };
  });

  // ---- comments ------------------------------------------------------------
  // Comments live in Postgres, not in the Yjs document, so a commenter (who
  // cannot write to the document) can still discuss it, and every action can
  // be checked and audited per person. A thread is anchored to text by two
  // Yjs relative positions, which follow the text as people edit around it.
  // After each change every server tells that document's open editors to
  // fetch the comments again (message 101 over the socket).
  const commentsChanged = (docId: string) => d.bus.publishControl({ kind: 'comments', docId });

  const thread = async (docId: string, threadId: string) => {
    const t = await d.repo.threadMeta(docId, threadId);
    if (!t) throw new HttpError(404, 'comment not found');
    return t;
  };

  app.get<{ Params: { id: string } }>('/api/docs/:id/comments', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.read');
    return { threads: await d.repo.listComments(req.params.id) };
  });

  app.post<{ Params: { id: string } }>('/api/docs/:id/comments', async (req, reply) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.comment');
    const b = newThreadBody.parse(req.body);
    const t = await d.repo.createThread(
      req.params.id,
      u.sub,
      Buffer.from(b.anchor_from, 'base64'),
      Buffer.from(b.anchor_to, 'base64'),
      b.quote,
      b.body,
    );
    await d.repo.audit(req.params.id, u.sub, 'comment', { thread_id: t.id });
    await commentsChanged(req.params.id);
    return reply.status(201).send({ id: t.id });
  });

  app.post<{ Params: { id: string; tid: string } }>('/api/docs/:id/comments/:tid/replies', async (req, reply) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.comment');
    await thread(req.params.id, req.params.tid);
    const { body } = replyBody.parse(req.body);
    const r = await d.repo.addReply(req.params.tid, u.sub, body);
    await commentsChanged(req.params.id);
    return reply.status(201).send({ id: r.id });
  });

  /** Resolve or reopen. Anyone who can resolve, or the person who started the thread. */
  app.patch<{ Params: { id: string; tid: string } }>('/api/docs/:id/comments/:tid', async (req) => {
    const u = await auth(req);
    const role = await requireDoc(req.params.id, u.sub, 'doc.comment');
    const t = await thread(req.params.id, req.params.tid);
    if (!docCan(role, 'doc.comment.resolve') && t.author_id !== u.sub) throw new HttpError(403, 'not allowed');
    const { resolved } = threadPatch.parse(req.body);
    await d.repo.setThreadResolved(req.params.tid, resolved ? u.sub : null);
    await d.repo.audit(req.params.id, u.sub, resolved ? 'resolve_comment' : 'reopen_comment', { thread_id: req.params.tid });
    await commentsChanged(req.params.id);
    return { ok: true };
  });

  /** Delete a whole thread: its author, or someone who can moderate (the owner). */
  app.delete<{ Params: { id: string; tid: string } }>('/api/docs/:id/comments/:tid', async (req) => {
    const u = await auth(req);
    const role = await requireDoc(req.params.id, u.sub, 'doc.comment');
    const t = await thread(req.params.id, req.params.tid);
    if (!docCan(role, 'doc.comment.moderate') && t.author_id !== u.sub) throw new HttpError(403, 'not allowed');
    await d.repo.deleteThread(req.params.tid);
    await d.repo.audit(req.params.id, u.sub, 'delete_comment', { thread_id: req.params.tid });
    await commentsChanged(req.params.id);
    return { ok: true };
  });

  /** Edit your own reply. Nobody can edit someone else's words. */
  app.patch<{ Params: { id: string; tid: string; rid: string } }>('/api/docs/:id/comments/:tid/replies/:rid', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.comment');
    await thread(req.params.id, req.params.tid);
    const r = await d.repo.replyMeta(req.params.tid, req.params.rid);
    if (!r) throw new HttpError(404, 'reply not found');
    if (r.author_id !== u.sub) throw new HttpError(403, 'not allowed');
    const { body } = replyBody.parse(req.body);
    await d.repo.editReply(req.params.rid, body);
    await commentsChanged(req.params.id);
    return { ok: true };
  });

  /** Delete one reply. The opening comment goes only with its whole thread. */
  app.delete<{ Params: { id: string; tid: string; rid: string } }>('/api/docs/:id/comments/:tid/replies/:rid', async (req) => {
    const u = await auth(req);
    const role = await requireDoc(req.params.id, u.sub, 'doc.comment');
    await thread(req.params.id, req.params.tid);
    const r = await d.repo.replyMeta(req.params.tid, req.params.rid);
    if (!r) throw new HttpError(404, 'reply not found');
    if (!docCan(role, 'doc.comment.moderate') && r.author_id !== u.sub) throw new HttpError(403, 'not allowed');
    if (r.first) throw new HttpError(400, 'delete the whole thread instead');
    await d.repo.deleteReply(req.params.rid);
    await commentsChanged(req.params.id);
    return { ok: true };
  });

  // ---- versions ------------------------------------------------------------
  app.get<{ Params: { id: string } }>('/api/docs/:id/versions', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.read');
    return { versions: await d.repo.listVersions(req.params.id) };
  });

  app.post<{ Params: { id: string } }>('/api/docs/:id/versions', async (req, reply) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.version.create');
    const { name } = versionBody.parse(req.body);
    const state = await d.docs.encodeState(req.params.id);
    const v = await d.repo.createVersion(req.params.id, name, state, u.sub);
    return reply.status(201).send({ id: v.id, name, created_at: v.created_at });
  });

  app.get<{ Params: { id: string; vid: string } }>('/api/docs/:id/versions/:vid', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.read');
    const v = await d.repo.versionState(req.params.id, req.params.vid);
    if (!v) throw new HttpError(404, 'version not found');
    return { name: v.name, state: v.state.toString('base64') };
  });

  app.post<{ Params: { id: string; vid: string } }>('/api/docs/:id/versions/:vid/restore', async (req) => {
    const u = await auth(req);
    await requireDoc(req.params.id, u.sub, 'doc.version.restore');
    const v = await d.repo.versionState(req.params.id, req.params.vid);
    if (!v) throw new HttpError(404, 'version not found');
    // Save the current state first, so a restore can itself be undone.
    const before = await d.docs.encodeState(req.params.id);
    await d.repo.createVersion(req.params.id, `Before restoring "${v.name}"`, before, u.sub);
    await d.docs.restore(req.params.id, new Uint8Array(v.state));
    await d.repo.audit(req.params.id, u.sub, 'restore', { version: v.name });
    return { ok: true };
  });

  // ---- WebSocket ticket ----------------------------------------------------
  app.post('/api/ws-ticket', async (req) => {
    const u = await auth(req);
    const { docId } = ticketBody.parse(req.body);
    await requireDoc(docId, u.sub, 'doc.read');
    return { ticket: await d.tickets.issue({ userId: u.sub, name: u.name, docId }) };
  });

  // ---- workspace admin -----------------------------------------------------
  // Admins manage accounts and can take a document down, but cannot read
  // documents they are not members of (least privilege).
  app.get('/api/admin/users', async (req) => {
    const u = await auth(req);
    requireSystem(u, 'admin.users.read');
    const q = listQuery.parse(req.query);
    return { users: await d.repo.listUsers(q.limit, q.offset, q.q || undefined) };
  });

  app.patch<{ Params: { userId: string } }>('/api/admin/users/:userId', async (req) => {
    const u = await auth(req);
    requireSystem(u, 'admin.users.manage');
    const patch = adminUserPatch.parse(req.body);
    const r = await d.repo.updateUser(req.params.userId, patch);
    if (r === 'not_found') throw new HttpError(404, 'no such user');
    if (r === 'last_admin') throw new HttpError(409, 'the workspace needs at least one active admin');
    await kickUser(req.params.userId);
    await d.repo.audit(null, u.sub, 'admin_update_user', { user_id: req.params.userId, ...patch });
    return { ok: true };
  });

  app.post<{ Params: { userId: string } }>('/api/admin/users/:userId/sign-out', async (req) => {
    const u = await auth(req);
    requireSystem(u, 'admin.users.manage');
    if (!(await d.repo.authState(req.params.userId))) throw new HttpError(404, 'no such user');
    await d.repo.bumpTokenVersion(req.params.userId);
    await kickUser(req.params.userId);
    await d.repo.audit(null, u.sub, 'admin_sign_out', { user_id: req.params.userId });
    return { ok: true };
  });

  app.post<{ Params: { userId: string } }>('/api/admin/users/:userId/unlock', async (req) => {
    const u = await auth(req);
    requireSystem(u, 'admin.users.manage');
    const target = await d.repo.authState(req.params.userId);
    if (!target) throw new HttpError(404, 'no such user');
    await d.lockout.clear(target.email);
    await d.repo.audit(null, u.sub, 'admin_unlock', { user_id: req.params.userId });
    return { ok: true };
  });

  app.get('/api/admin/audit', async (req) => {
    const u = await auth(req);
    requireSystem(u, 'admin.audit.read');
    const { limit } = auditQuery.parse(req.query);
    return { events: await d.repo.workspaceAudit(limit) };
  });

  app.delete<{ Params: { id: string } }>('/api/admin/docs/:id', async (req) => {
    const u = await auth(req);
    requireSystem(u, 'admin.docs.delete');
    if (!(await d.repo.docMeta(req.params.id))) throw new HttpError(404, 'document not found');
    await d.repo.softDeleteDoc(req.params.id);
    await d.repo.audit(req.params.id, u.sub, 'admin_delete');
    await d.bus.publishControl({ kind: 'deleted', docId: req.params.id });
    return { ok: true };
  });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
