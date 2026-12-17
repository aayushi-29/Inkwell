import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { appendParagraph } from '@inkwell/protocol/text';
import { api, connect, createDoc, dbPool, share, signup, startNode, synced, waitFor, type Node, type TestUser } from './helpers.js';

// Workspace roles (admin / member / guest), session revocation, account lockout,
// the WebSocket origin check and ownership transfer. Two nodes, so "kick" has to
// travel over Redis to reach a socket on the other server.

const adminEmail = `admin-${randomUUID().slice(0, 8)}@example.com`;
const guestEmail = `guest-${randomUUID().slice(0, 8)}@example.com`;

let a: Node;
let b: Node;
let admin: TestUser;

async function signupAs(base: string, email: string, name: string): Promise<TestUser> {
  const r = await api<{ ok: true; verify_url?: string }>(base, '/api/auth/signup', {
    body: { email, name, password: 'correct horse battery' },
  });
  if (r.status !== 201) throw new Error(`signup ${r.status}`);
  const token = r.body.verify_url?.split('/verify-email/')[1];
  if (!token) throw new Error('signup did not return a verification link');
  const v = await api<{ token: string; user: { id: string } }>(base, '/api/auth/verify-email', { body: { token } });
  if (v.status !== 200) throw new Error(`verify-email ${v.status}`);
  return { id: v.body.user.id, email, name, token: v.body.token };
}

const login = (base: string, email: string, password = 'correct horse battery') =>
  api<{ token: string; user: { system_role: string } }>(base, '/api/auth/login', { body: { email, password } });

/** Set a workspace role directly, as an existing admin would. */
async function setSystemRole(u: TestUser, role: 'admin' | 'member' | 'guest') {
  const r = await api(a.base, `/api/admin/users/${u.id}`, { method: 'PATCH', body: { system_role: role }, token: admin.token });
  expect(r.status).toBe(200);
  // Changing a role ends the person's sessions; sign them in again.
  const l = await login(a.base, u.email);
  u.token = l.body.token;
}

beforeAll(async () => {
  const cfg = { ADMIN_EMAILS: adminEmail, LOGIN_MAX_FAILS: 3, LOGIN_LOCK_SECONDS: 60 };
  a = await startNode(cfg);
  b = await startNode(cfg);
  admin = await signupAs(a.base, adminEmail, 'Admin');
});

afterAll(async () => {
  await Promise.all([a.handle.stop(), b.handle.stop()]);
});

describe('workspace roles', () => {
  it('the email in ADMIN_EMAILS becomes an admin; everyone else is a member', async () => {
    const me = await api<{ system_role: string; permissions: string[] }>(a.base, '/api/me', { token: admin.token });
    expect(me.body.system_role).toBe('admin');
    expect(me.body.permissions).toContain('admin.users.manage');

    const m = await signup(a.base, 'Member');
    const mm = await api<{ system_role: string; permissions: string[] }>(a.base, '/api/me', { token: m.token });
    expect(mm.body.system_role).toBe('member');
    expect(mm.body.permissions).toEqual(['docs.create']);
  });

  it('members get 403 on every admin route', async () => {
    const m = await signup(a.base, 'Nosy');
    for (const [method, path] of [
      ['GET', '/api/admin/users'],
      ['GET', '/api/admin/audit'],
      ['PATCH', `/api/admin/users/${m.id}`],
      ['POST', `/api/admin/users/${m.id}/sign-out`],
      ['DELETE', `/api/admin/docs/${randomUUID()}`],
    ] as const) {
      const r = await api(a.base, path, { method, token: m.token, body: method === 'PATCH' ? { system_role: 'admin' } : method === 'POST' ? {} : undefined });
      expect(r.status, `${method} ${path}`).toBe(403);
    }
  });

  it('a guest cannot create documents but can edit one shared with them', async () => {
    const owner = await signup(a.base, 'Owner');
    const guest = await signupAs(a.base, guestEmail, 'Guest');
    await setSystemRole(guest, 'guest');

    const create = await api(a.base, '/api/docs', { body: { title: 'nope' }, token: guest.token });
    expect(create.status).toBe(403);

    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, guest, 'editor');
    const c = connect(b, guest, id);
    await synced(c);
    appendParagraph(c.doc, 'written by a guest');
    await waitFor(async () => (await api<string>(a.base, `/api/docs/${id}/export.txt`, { token: owner.token })).body.includes('written by a guest'), 5000, 'guest edit');
    c.provider.destroy();
  });

  it('admins cannot read a document they are not a member of, but can take it down', async () => {
    const owner = await signup(a.base, 'Owner');
    const id = await createDoc(a.base, owner);
    expect((await api(a.base, `/api/docs/${id}`, { token: admin.token })).status).toBe(404);
    expect((await api(a.base, `/api/docs/${id}/export.txt`, { token: admin.token })).status).toBe(404);

    const c = connect(b, owner, id);
    await synced(c);
    let fatal: number | null = null;
    c.provider.on('fatal', (code) => {
      fatal = code;
    });
    expect((await api(a.base, `/api/admin/docs/${id}`, { method: 'DELETE', token: admin.token })).status).toBe(200);
    await waitFor(() => fatal !== null, 3000, 'open editor closed');
    expect(fatal).toBe(4404);
    expect((await api(a.base, `/api/docs/${id}`, { token: owner.token })).status).toBe(404);
    c.provider.destroy();
  });

  it('the last active admin cannot be demoted or suspended', async () => {
    // The test database is shared across runs, so make this admin the only one first.
    await dbPool().query(`UPDATE users SET system_role = 'member' WHERE system_role = 'admin' AND id <> $1`, [admin.id]);
    const r1 = await api(a.base, `/api/admin/users/${admin.id}`, { method: 'PATCH', body: { system_role: 'member' }, token: admin.token });
    expect(r1.status).toBe(409);
    const r2 = await api(a.base, `/api/admin/users/${admin.id}`, { method: 'PATCH', body: { disabled: true }, token: admin.token });
    expect(r2.status).toBe(409);
    // Nothing changed, so the admin's session still works.
    expect((await api(a.base, '/api/admin/users', { token: admin.token })).status).toBe(200);
  });
});

describe('sessions', () => {
  it('suspending someone ends their API session, blocks sign in, and closes live editors on every node', async () => {
    const owner = await signup(a.base, 'Owner');
    const sam = await signup(a.base, 'Sam');
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, sam, 'editor');

    const onA = connect(a, sam, id);
    const onB = connect(b, sam, id);
    await Promise.all([synced(onA), synced(onB)]);
    const fatal: number[] = [];
    onA.provider.on('fatal', (code) => fatal.push(code));
    onB.provider.on('fatal', (code) => fatal.push(code));

    const r = await api(a.base, `/api/admin/users/${sam.id}`, { method: 'PATCH', body: { disabled: true }, token: admin.token });
    expect(r.status).toBe(200);

    await waitFor(() => fatal.length === 2, 5000, 'both editors closed');
    expect((await api(a.base, '/api/docs', { token: sam.token })).status).toBe(401);
    expect((await login(a.base, sam.email)).status).toBe(403);
    // A wrong password must not reveal that the account is suspended.
    expect((await login(a.base, sam.email, 'not the password')).status).toBe(401);

    // Reactivate: they can sign in again.
    await api(a.base, `/api/admin/users/${sam.id}`, { method: 'PATCH', body: { disabled: false }, token: admin.token });
    expect((await login(a.base, sam.email)).status).toBe(200);
    onA.provider.destroy();
    onB.provider.destroy();
  });

  it('"sign out everywhere" invalidates every token issued before it', async () => {
    const u = await signup(a.base, 'Roamer');
    const second = (await login(a.base, u.email)).body.token;
    expect((await api(a.base, '/api/docs', { token: second })).status).toBe(200);

    // Warm the other server's session cache, so the test proves the Redis message clears it.
    expect((await api(b.base, '/api/docs', { token: second })).status).toBe(200);

    expect((await api(a.base, '/api/auth/logout-all', { body: {}, token: u.token })).status).toBe(200);
    // This server forgot the session before answering.
    expect((await api(a.base, '/api/docs', { token: u.token })).status).toBe(401);
    // The other server forgets it when the Redis message arrives (milliseconds), not after the cache TTL.
    const t0 = Date.now();
    await waitFor(async () => (await api(b.base, '/api/docs', { token: second })).status === 401, 1000, 'revoked on the other server');
    expect(Date.now() - t0).toBeLessThan(1000);

    const fresh = (await login(a.base, u.email)).body.token;
    expect((await api(a.base, '/api/docs', { token: fresh })).status).toBe(200);
  });

  it('a role change takes effect at once: the old token stops working and the new one carries the new role', async () => {
    const u = await signup(a.base, 'Promoted');
    const old = u.token;
    await setSystemRole(u, 'guest');
    expect((await api(a.base, '/api/me', { token: old })).status).toBe(401);
    const me = await api<{ system_role: string }>(a.base, '/api/me', { token: u.token });
    expect(me.body.system_role).toBe('guest');
  });

  it('locks an account after repeated failures, even with the right password, until it expires or an admin unlocks it', async () => {
    const u = await signup(a.base, 'Target');
    for (let i = 0; i < 3; i++) expect((await login(a.base, u.email, `guess ${i}`)).status).toBe(401);
    // Locked: the correct password is refused too.
    const locked = await login(a.base, u.email);
    expect(locked.status).toBe(429);
    // The lock is shared through Redis, so the other node refuses as well.
    expect((await login(b.base, u.email)).status).toBe(429);

    expect((await api(a.base, `/api/admin/users/${u.id}/unlock`, { body: {}, token: admin.token })).status).toBe(200);
    expect((await login(b.base, u.email)).status).toBe(200);
  });

  it('locks unknown emails the same way, so the response does not reveal who has an account', async () => {
    const ghost = `nobody-${randomUUID().slice(0, 8)}@example.com`;
    for (let i = 0; i < 3; i++) expect((await login(a.base, ghost, 'x'.repeat(12))).status).toBe(401);
    expect((await login(a.base, ghost, 'x'.repeat(12))).status).toBe(429);
  });
});

describe('transport and ownership', () => {
  it('rejects a WebSocket from another site before the ticket is used', async () => {
    const owner = await signup(a.base, 'Owner');
    const id = await createDoc(a.base, owner);
    const t = await api<{ ticket: string }>(a.base, '/api/ws-ticket', { body: { docId: id }, token: owner.token });
    const url = `${a.ws}/${id}?ticket=${t.body.ticket}`;

    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(url, { headers: { origin: 'https://evil.example' } });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => resolve(101));
    });
    expect(status).toBe(403);

    // The ticket was not consumed by the rejected attempt, so the real page can still use it.
    const ok = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
      ws.on('open', () => {
        ws.close();
        resolve(true);
      });
      ws.on('unexpected-response', () => resolve(false));
    });
    expect(ok).toBe(true);
  });

  it('transfers ownership only to an existing member, and only by the owner', async () => {
    const owner = await signup(a.base, 'Owner');
    const ed = await signup(a.base, 'Editor');
    const stranger = await signup(a.base, 'Stranger');
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, ed, 'editor');

    expect((await api(a.base, `/api/docs/${id}/transfer`, { body: { email: owner.email }, token: ed.token })).status).toBe(403);
    expect((await api(a.base, `/api/docs/${id}/transfer`, { body: { email: stranger.email }, token: owner.token })).status).toBe(400);

    const c = connect(b, ed, id);
    await synced(c);
    expect(c.provider.role).toBe('editor');
    expect((await api(a.base, `/api/docs/${id}/transfer`, { body: { email: ed.email }, token: owner.token })).status).toBe(200);
    // The open editor learns its new role without reconnecting.
    await waitFor(() => c.provider.role === 'owner', 3000, 'promoted live');

    const meta = await api<{ role: string }>(a.base, `/api/docs/${id}`, { token: owner.token });
    expect(meta.body.role).toBe('editor');
    // The old owner can no longer share.
    expect((await api(a.base, `/api/docs/${id}/members`, { body: { email: stranger.email, role: 'viewer' }, token: owner.token })).status).toBe(403);
    c.provider.destroy();
  });

  it('echoes a request id on every response', async () => {
    const r = await fetch(`${a.base}/api/me`, { headers: { 'x-request-id': 'trace-123' } });
    expect(r.headers.get('x-request-id')).toBe('trace-123');
    const r2 = await fetch(`${a.base}/healthz`);
    expect(r2.headers.get('x-request-id')).toBeTruthy();
  });
});
