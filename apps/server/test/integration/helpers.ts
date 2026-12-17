import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { CollabProvider, type WebSocketCtor } from '@inkwell/client';
import { fragmentToText } from '@inkwell/protocol/text';
import { createServer, type ServerHandle } from '../../src/server.js';
import type { Config } from '../../src/config.js';

export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://inkwell:inkwell@localhost:5432/inkwell';
export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

export interface Node {
  handle: ServerHandle;
  base: string;
  ws: string;
  id: string;
}

export async function startNode(overrides: Partial<Config> = {}): Promise<Node> {
  const id = overrides.NODE_ID ?? `test-${randomUUID().slice(0, 6)}`;
  const handle = await createServer({
    NODE_ENV: 'test',
    NODE_ID: id,
    PORT: 0,
    HOST: '127.0.0.1',
    LOG_LEVEL: 'error',
    DATABASE_URL,
    REDIS_URL,
    FLUSH_INTERVAL_MS: 50,
    UNLOAD_AFTER_MS: 300,
    AUTH_RATE_LIMIT: 10_000,
    ...overrides,
  });
  const { port } = await handle.start();
  return { handle, base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws`, id };
}

export async function api<T = unknown>(
  base: string,
  path: string,
  opts: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body ? 'POST' : 'GET'),
    headers: {
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: res.status, body: body as T };
}

export interface TestUser {
  id: string;
  email: string;
  name: string;
  token: string;
}

/**
 * Signs up, then follows the verification link to finish creating the
 * account, exactly as a real user would (minus opening an inbox): with no
 * mailer configured in tests, the server hands the link straight back in the
 * response instead of emailing it.
 */
export async function signup(base: string, name = 'User'): Promise<TestUser> {
  const email = `${name.toLowerCase().replace(/\W/g, '')}-${randomUUID().slice(0, 8)}@example.com`;
  const r = await api<{ ok: true; email: string; verify_url?: string }>(base, '/api/auth/signup', {
    body: { email, name, password: 'correct horse battery' },
  });
  if (r.status !== 201) throw new Error(`signup failed: ${r.status} ${JSON.stringify(r.body)}`);
  const token = r.body.verify_url?.split('/verify-email/')[1];
  if (!token) throw new Error('signup did not return a verification link (is RESEND_API_KEY set in the test environment?)');
  const v = await api<{ token: string; user: { id: string } }>(base, '/api/auth/verify-email', { body: { token } });
  if (v.status !== 200) throw new Error(`verify-email failed: ${v.status} ${JSON.stringify(v.body)}`);
  return { id: v.body.user.id, email, name, token: v.body.token };
}

export async function createDoc(base: string, u: TestUser, title = 'Test doc'): Promise<string> {
  const r = await api<{ id: string }>(base, '/api/docs', { body: { title }, token: u.token });
  if (r.status !== 201) throw new Error('create doc failed');
  return r.body.id;
}

export async function share(base: string, owner: TestUser, docId: string, who: TestUser, role: 'editor' | 'commenter' | 'viewer') {
  const r = await api(base, `/api/docs/${docId}/members`, { body: { email: who.email, role }, token: owner.token });
  if (r.status !== 201) throw new Error(`share failed: ${r.status}`);
}

export interface TestClient {
  doc: Y.Doc;
  provider: CollabProvider;
  text: () => string;
  /** Point the client at another server (simulates the load balancer moving it). */
  node: { current: Node };
}

/** A headless editor using the same provider code as the browser. */
export function connect(node: Node, user: TestUser, docId: string, opts: { connect?: boolean } = {}): TestClient {
  const doc = new Y.Doc();
  const current = { current: node };
  const getTicket = async () => {
    const r = await api<{ ticket: string }>(current.current.base, '/api/ws-ticket', { body: { docId }, token: user.token });
    if (r.status !== 200) {
      const e = new Error(`ticket ${r.status}`) as Error & { fatal?: boolean; status?: number };
      e.fatal = r.status === 401 || r.status === 403 || r.status === 404;
      e.status = r.status;
      throw e;
    }
    return r.body.ticket;
  };
  // The URL is read at connect time, so swapping `current` moves the client.
  const provider = new CollabProvider({
    url: 'ws://placeholder',
    docId,
    doc,
    getTicket,
    WebSocket: class extends (WebSocket as unknown as WebSocketCtor) {
      constructor(url: string) {
        super(url.replace('ws://placeholder', current.current.ws));
      }
    } as unknown as WebSocketCtor,
    connect: opts.connect,
    minBackoff: 20,
    maxBackoff: 200,
  });
  return { doc, provider, text: () => fragmentToText(doc.getXmlFragment('default')), node: current };
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const synced = (c: TestClient, label = 'sync') => waitFor(() => c.provider.synced, 5000, label);

export async function exportText(base: string, u: TestUser, docId: string): Promise<string> {
  const r = await api<string>(base, `/api/docs/${docId}/export.txt`, { token: u.token });
  return String(r.body);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

import pg from 'pg';
import { Persistence } from '../../src/sync/persistence.js';

let sharedPool: pg.Pool | null = null;
export function dbPool(): pg.Pool {
  sharedPool ??= new pg.Pool({ connectionString: DATABASE_URL, max: 5 });
  return sharedPool;
}

/** What Postgres alone holds for a document (snapshot + log), as plain text. */
export async function dbText(docId: string): Promise<string> {
  const { update } = await new Persistence(dbPool(), 'reader').load(docId);
  const doc = new Y.Doc();
  if (update) Y.applyUpdate(doc, update);
  const t = fragmentToText(doc.getXmlFragment('default'));
  doc.destroy();
  return t;
}
