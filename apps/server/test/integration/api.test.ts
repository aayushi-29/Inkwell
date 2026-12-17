import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { appendParagraph, fragmentToText } from '@inkwell/protocol/text';
import { api, connect, createDoc, exportText, share, signup, startNode, synced, waitFor, type Node, type TestUser } from './helpers.js';

let a: Node;
let owner: TestUser;
let viewer: TestUser;
let stranger: TestUser;

beforeAll(async () => {
  a = await startNode();
  owner = await signup(a.base, 'Owner');
  viewer = await signup(a.base, 'Viewer');
  stranger = await signup(a.base, 'Stranger');
});
afterAll(async () => {
  await a.handle.stop();
});

describe('accounts', () => {
  it('rejects duplicates, bad input and wrong passwords', async () => {
    expect((await api(a.base, '/api/auth/signup', { body: { email: owner.email, name: 'X', password: 'longenough1' } })).status).toBe(409);
    expect((await api(a.base, '/api/auth/signup', { body: { email: 'not-an-email', name: 'X', password: 'longenough1' } })).status).toBe(400);
    expect((await api(a.base, '/api/auth/signup', { body: { email: 'short@example.com', name: 'X', password: 'short' } })).status).toBe(400);
    expect((await api(a.base, '/api/auth/login', { body: { email: owner.email, password: 'wrong password' } })).status).toBe(401);
    expect((await api(a.base, '/api/auth/login', { body: { email: 'nobody@example.com', password: 'whatever1' } })).status).toBe(401);
    const ok = await api<{ token: string }>(a.base, '/api/auth/login', { body: { email: owner.email.toUpperCase(), password: 'correct horse battery' } });
    expect(ok.status).toBe(200);
    expect((await api(a.base, '/api/me', { token: ok.body.token })).status).toBe(200);
    expect((await api(a.base, '/api/me', { token: 'garbage' })).status).toBe(401);
  });

  it('rate limits sign in attempts per IP', async () => {
    const strict = await startNode({ AUTH_RATE_LIMIT: 3 });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await api(strict.base, '/api/auth/login', { body: { email: 'x@example.com', password: 'wrong-pass' } })).status);
    }
    await strict.handle.stop();
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(1);
  });

  it('sends security headers', async () => {
    const res = await fetch(`${a.base}/healthz`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect((await fetch(`${a.base}/readyz`)).status).toBe(200);
    expect(await (await fetch(`${a.base}/metrics`)).text()).toContain('inkwell_ws_connections');
  });
});

describe('documents and sharing', () => {
  it('hides documents from people who are not members', async () => {
    const id = await createDoc(a.base, owner, 'Secret plan');
    expect((await api(a.base, `/api/docs/${id}`, { token: stranger.token })).status).toBe(404);
    expect((await api(a.base, `/api/docs/${id}/members`, { body: { email: stranger.email, role: 'editor' }, token: stranger.token })).status).toBe(404);
    const list = await api<{ docs: Array<{ id: string }> }>(a.base, '/api/docs', { token: stranger.token });
    expect(list.body.docs.find((d) => d.id === id)).toBeUndefined();
  });

  it('lets only the owner share, and only editors rename', async () => {
    const id = await createDoc(a.base, owner, 'Plan');
    await share(a.base, owner, id, viewer, 'viewer');
    expect((await api(a.base, `/api/docs/${id}`, { method: 'PATCH', body: { title: 'Hacked' }, token: viewer.token })).status).toBe(403);
    expect((await api(a.base, `/api/docs/${id}/members`, { body: { email: stranger.email, role: 'editor' }, token: viewer.token })).status).toBe(403);
    expect((await api(a.base, `/api/docs/${id}`, { method: 'PATCH', body: { title: 'Plan v2' }, token: owner.token })).status).toBe(200);
    const members = await api<{ members: Array<{ email: string; role: string }> }>(a.base, `/api/docs/${id}/members`, { token: viewer.token });
    expect(members.body.members.map((m) => m.role).sort()).toEqual(['owner', 'viewer']);
    expect((await api(a.base, `/api/docs/${id}/members/${owner.id}`, { method: 'DELETE', token: owner.token })).status).toBe(400);
    const activity = await api<{ activity: Array<{ action: string }> }>(a.base, `/api/docs/${id}/activity`, { token: owner.token });
    expect(activity.body.activity.map((x) => x.action)).toEqual(expect.arrayContaining(['create', 'share']));
  });
});

describe('version history', () => {
  it('saves, previews and restores a version live, and keeps the pre-restore state', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, viewer, 'viewer');
    const c = connect(a, owner, id);
    const watcher = connect(a, viewer, id);
    await Promise.all([synced(c), synced(watcher)]);
    appendParagraph(c.doc, 'first draft');
    await waitFor(async () => (await exportText(a.base, owner, id)) === 'first draft', 3000, 'draft');
    const v = await api<{ id: string }>(a.base, `/api/docs/${id}/versions`, { body: { name: 'Draft 1' }, token: owner.token });
    expect(v.status).toBe(201);

    appendParagraph(c.doc, 'a paragraph we regret');
    await waitFor(() => watcher.text().includes('regret'), 3000, 'edit');

    // Preview: the stored state decodes to the old text.
    const pv = await api<{ state: string }>(a.base, `/api/docs/${id}/versions/${v.body.id}`, { token: viewer.token });
    const old = new Y.Doc();
    Y.applyUpdate(old, Buffer.from(pv.body.state, 'base64'));
    expect(fragmentToText(old.getXmlFragment('default'))).toBe('first draft');

    expect((await api(a.base, `/api/docs/${id}/versions/${v.body.id}/restore`, { body: {}, token: viewer.token })).status).toBe(403);
    expect((await api(a.base, `/api/docs/${id}/versions/${v.body.id}/restore`, { body: {}, token: owner.token })).status).toBe(200);
    // Everyone connected sees the restore as a live edit.
    await waitFor(() => c.text() === 'first draft' && watcher.text() === 'first draft', 3000, 'restored live');

    const list = await api<{ versions: Array<{ name: string }> }>(a.base, `/api/docs/${id}/versions`, { token: owner.token });
    expect(list.body.versions.map((x) => x.name)).toContain('Before restoring "Draft 1"');
    c.provider.destroy();
    watcher.provider.destroy();
  });
});
