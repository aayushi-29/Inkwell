import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import WebSocket from 'ws';
import { appendParagraph, typeInto } from '@inkwell/protocol/text';
import { CloseCode, encodeAwareness } from '@inkwell/protocol';
import * as awarenessProtocol from 'y-protocols/awareness';
import { api, connect, createDoc, share, signup, startNode, synced, waitFor, type Node, type TestUser } from './helpers.js';

let a: Node;
let b: Node;
let owner: TestUser;
let bob: TestUser;
let vera: TestUser;

beforeAll(async () => {
  a = await startNode();
  b = await startNode();
  owner = await signup(a.base, 'Owner');
  bob = await signup(a.base, 'Bob');
  vera = await signup(a.base, 'Vera');
});

afterAll(async () => {
  await Promise.all([a.handle.stop(), b.handle.stop()]);
});

describe('real time sync', () => {
  it('two editors on the same server converge', async () => {
    const id = await createDoc(a.base, owner);
    const c1 = connect(a, owner, id);
    const c2 = connect(a, owner, id);
    await Promise.all([synced(c1), synced(c2)]);
    appendParagraph(c1.doc, 'hello from one');
    appendParagraph(c2.doc, 'hello from two');
    await waitFor(() => c1.text() === c2.text() && c1.text().split('\n').length === 2, 3000, 'converge');
    expect(c1.text()).toContain('hello from one');
    expect(c1.text()).toContain('hello from two');
    c1.provider.destroy();
    c2.provider.destroy();
  });

  it('editors on different servers converge through Redis', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, bob, 'editor');
    const c1 = connect(a, owner, id);
    const c2 = connect(b, bob, id);
    await Promise.all([synced(c1), synced(c2)]);
    appendParagraph(c1.doc, '');
    await waitFor(() => c2.doc.getXmlFragment('default').length === 1, 3000, 'paragraph');
    // Concurrent typing into the same paragraph.
    typeInto(c1.doc, 0, 0, 'AAAA');
    typeInto(c2.doc, 0, 0, 'BBBB');
    for (let i = 0; i < 50; i++) {
      typeInto(c1.doc, 0, i, 'a');
      typeInto(c2.doc, 0, i * 2, 'b');
    }
    await waitFor(() => c1.text() === c2.text() && c1.text().length === 108, 5000, 'cross-node converge');
    expect(Y.encodeStateVector(c1.doc)).toEqual(Y.encodeStateVector(c2.doc));
    c1.provider.destroy();
    c2.provider.destroy();
  });

  it('relays presence across servers and stamps the real name on it', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, bob, 'editor');
    const c1 = connect(a, owner, id);
    const c2 = connect(b, bob, id);
    await Promise.all([synced(c1), synced(c2)]);
    // Bob tries to show his cursor as the owner.
    c2.provider.awareness.setLocalStateField('user', { name: 'Owner', color: '#ff0000' });
    c2.provider.awareness.setLocalStateField('cursor', { anchor: 1, head: 1 });
    await waitFor(() => c1.provider.awareness.getStates().has(c2.doc.clientID), 3000, 'presence');
    const seen = c1.provider.awareness.getStates().get(c2.doc.clientID) as { user: { name: string; id: string; color: string } };
    expect(seen.user.name).toBe('Bob');
    expect(seen.user.id).toBe(bob.id);
    expect(seen.user.color).toBe('#ff0000');
    // Leaving removes the cursor for everyone.
    c2.provider.destroy();
    await waitFor(() => !c1.provider.awareness.getStates().has(c2.doc.clientID), 3000, 'presence removed');
    c1.provider.destroy();
  });
});

describe('permissions', () => {
  it('drops writes from a viewer even with a modified client', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, vera, 'viewer');
    const ed = connect(a, owner, id);
    const viewer = connect(b, vera, id);
    await Promise.all([synced(ed), synced(viewer)]);
    await waitFor(() => viewer.provider.role === 'viewer', 2000, 'role');
    appendParagraph(ed.doc, 'owner text');
    await waitFor(() => viewer.text() === 'owner text', 3000, 'viewer sees edits');
    // The viewer's client ignores read only mode and sends an update anyway.
    appendParagraph(viewer.doc, 'sneaky edit');
    await new Promise((r) => setTimeout(r, 400));
    expect(ed.text()).toBe('owner text');
    // A fresh client sees only the owner's text.
    const fresh = connect(a, owner, id);
    await synced(fresh);
    expect(fresh.text()).toBe('owner text');
    for (const c of [ed, viewer, fresh]) c.provider.destroy();
  });

  it('applies a role change to live connections on every server', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, bob, 'editor');
    const ed = connect(a, owner, id);
    const c = connect(b, bob, id);
    await Promise.all([synced(ed), synced(c)]);
    await waitFor(() => c.provider.role === 'editor', 2000, 'editor role');

    const r = await api(a.base, `/api/docs/${id}/members/${bob.id}`, { method: 'PATCH', body: { role: 'viewer' }, token: owner.token });
    expect(r.status).toBe(200);
    await waitFor(() => c.provider.role === 'viewer', 3000, 'downgraded');
    appendParagraph(c.doc, 'after downgrade');
    await new Promise((r) => setTimeout(r, 300));
    expect(ed.text()).not.toContain('after downgrade');

    let fatal: number | null = null;
    c.provider.on('fatal', (code) => {
      fatal = code;
    });
    await api(a.base, `/api/docs/${id}/members/${bob.id}`, { method: 'DELETE', token: owner.token });
    await waitFor(() => fatal !== null, 3000, 'kicked');
    expect(fatal).toBe(CloseCode.Forbidden);
    ed.provider.destroy();
    c.provider.destroy();
  });

  it('disconnects everyone when the document is deleted', async () => {
    const id = await createDoc(a.base, owner);
    const c = connect(b, owner, id);
    await synced(c);
    let fatal: number | null = null;
    c.provider.on('fatal', (code) => {
      fatal = code;
    });
    await api(a.base, `/api/docs/${id}`, { method: 'DELETE', token: owner.token });
    await waitFor(() => fatal !== null, 3000, 'kicked');
    expect(fatal).toBe(CloseCode.NotFound);
    c.provider.destroy();
  });

  it('refuses reused, wrong-document and missing tickets', async () => {
    const id = await createDoc(a.base, owner);
    const other = await createDoc(a.base, owner);
    const t = await api<{ ticket: string }>(a.base, '/api/ws-ticket', { body: { docId: id }, token: owner.token });
    const tryOpen = (url: string) =>
      new Promise<number | 'open'>((resolve) => {
        const ws = new WebSocket(url);
        ws.on('open', () => {
          ws.close();
          resolve('open');
        });
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('error', () => {});
      });
    expect(await tryOpen(`${a.ws}/${other}?ticket=${t.body.ticket}`)).toBe(401); // wrong doc burns it
    expect(await tryOpen(`${a.ws}/${id}?ticket=${t.body.ticket}`)).toBe(401); // already used
    expect(await tryOpen(`${a.ws}/${id}`)).toBe(401);
    const t2 = await api<{ ticket: string }>(a.base, '/api/ws-ticket', { body: { docId: id }, token: owner.token });
    expect(await tryOpen(`${a.ws}/${id}?ticket=${t2.body.ticket}`)).toBe('open');
    // Someone without access cannot get a ticket.
    const r = await api(a.base, '/api/ws-ticket', { body: { docId: id }, token: vera.token });
    expect(r.status).toBe(404);
  });
  it('lets the same user reconnect and keep their cursor, but not someone else take it', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, bob, 'editor');
    await share(a.base, owner, id, vera, 'editor');
    const watcher = connect(a, owner, id);
    const first = connect(a, bob, id);
    await Promise.all([synced(watcher), synced(first)]);
    first.provider.awareness.setLocalStateField('cursor', { anchor: 1, head: 1 });
    const cid = first.doc.clientID;
    await waitFor(() => watcher.provider.awareness.getStates().has(cid), 3000, 'presence');
    // The same cursor id, sent from a second socket while the first is still
    // open (what a browser does when its network drops and comes back).
    const sendAs = (client: ReturnType<typeof connect>, anchor: number) => {
      const d = new Y.Doc();
      d.clientID = cid;
      const aw = new awarenessProtocol.Awareness(d);
      for (let i = 0; i < 20; i++) aw.setLocalState({ cursor: { anchor, head: anchor }, n: i });
      (client.provider as unknown as { send(m: Uint8Array): void }).send(
        encodeAwareness(awarenessProtocol.encodeAwarenessUpdate(aw, [cid])),
      );
      aw.destroy();
    };
    const cursorOf = () => (watcher.provider.awareness.getStates().get(cid) as { cursor?: { anchor: number } } | undefined)?.cursor?.anchor;
    const other = connect(a, vera, id);
    await synced(other);
    sendAs(other, 9);
    const again = connect(a, bob, id);
    await synced(again);
    sendAs(again, 7);
    await waitFor(() => cursorOf() === 7, 3000, 'same user takes the cursor over');
    // The old socket dying (no goodbye, like a dropped network) no longer
    // removes the cursor the new socket now owns.
    const dead = (first.provider as unknown as { ws: WebSocket & { onclose: unknown; onmessage: unknown } }).ws;
    dead.onclose = null;
    dead.onmessage = null;
    dead.terminate();
    await new Promise((r) => setTimeout(r, 300));
    expect(cursorOf()).toBe(7);
    for (const c of [watcher, other, again, first]) c.provider.destroy();
  });

  it('shows a cursor again after its old socket was closed while the browser was offline', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, bob, 'editor');
    const watcher = connect(a, owner, id);
    const bobC = connect(a, bob, id);
    await Promise.all([synced(watcher), synced(bobC)]);
    bobC.provider.awareness.setLocalStateField('cursor', { anchor: 1, head: 1 });
    const cid = bobC.doc.clientID;
    await waitFor(() => watcher.provider.awareness.getStates().has(cid), 3000, 'presence');
    // The browser goes offline: it stops listening, and the server closes the
    // old socket and removes the cursor (which uses up the next clock value).
    bobC.provider.disconnect();
    await waitFor(() => !watcher.provider.awareness.getStates().has(cid), 3000, 'presence removed');
    // Back online: one local change, then reconnect, exactly as the app does.
    bobC.provider.awareness.setLocalStateField('cursor', { anchor: 2, head: 2 });
    bobC.provider.connect();
    await synced(bobC);
    await waitFor(() => watcher.provider.awareness.getStates().has(cid), 3000, 'presence back');
    // And later moves still get through.
    bobC.provider.awareness.setLocalStateField('cursor', { anchor: 5, head: 5 });
    await waitFor(
      () => (watcher.provider.awareness.getStates().get(cid) as { cursor?: { anchor: number } })?.cursor?.anchor === 5,
      3000,
      'later move',
    );
    watcher.provider.destroy();
    bobC.provider.destroy();
  });
});
