import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { appendParagraph, typeInto } from '@inkwell/protocol/text';
import { api, connect, createDoc, dbText, share, signup, sleep, startNode, synced, waitFor, type Node, type TestUser } from './helpers.js';

let a: Node;
let b: Node;
let owner: TestUser;
let ed: TestUser;
let carol: TestUser; // commenter
let vic: TestUser; // viewer
let stranger: TestUser;

interface Thread {
  id: string;
  author_id: string;
  anchor_from: string;
  anchor_to: string;
  quote: string;
  resolved_at: string | null;
  replies: { id: string; author_id: string; body: string; edited_at: string | null }[];
}

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

/** Anchor a comment to characters [from, to) of the first paragraph, the way the browser does. */
function anchors(doc: Y.Doc, from: number, to: number) {
  const text = (doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
  return {
    anchor_from: b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, from))),
    anchor_to: b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, to, -1))),
    text,
  };
}

const list = async (who: TestUser, id: string, node = a) =>
  (await api<{ threads: Thread[] }>(node.base, `/api/docs/${id}/comments`, { token: who.token })).body.threads;

beforeAll(async () => {
  a = await startNode();
  b = await startNode();
  const users = await Promise.all(['Owner', 'Ed', 'Carol', 'Vic', 'Stranger'].map((n) => signup(a.base, n)));
  [owner, ed, carol, vic, stranger] = users as [TestUser, TestUser, TestUser, TestUser, TestUser];
});

afterAll(async () => {
  await Promise.all([a.handle.stop(), b.handle.stop()]);
});

describe('comments', () => {
  it('commenters can comment but their edits are dropped', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, carol, 'commenter');
    const o = connect(a, owner, id);
    const c = connect(b, carol, id);
    await Promise.all([synced(o), synced(c)]);
    await waitFor(() => c.provider.role === 'commenter', 2000, 'commenter role');
    appendParagraph(o.doc, '');
    typeInto(o.doc, 0, 0, 'The quick brown fox');
    await waitFor(() => c.text() === 'The quick brown fox', 3000, 'commenter sees text');

    // A commenter typing locally never reaches the server.
    typeInto(c.doc, 0, 0, 'HACK ');
    await sleep(400);
    expect(o.text()).toBe('The quick brown fox');

    const { anchor_from, anchor_to } = anchors(o.doc, 4, 9);
    const r = await api<{ id: string }>(a.base, `/api/docs/${id}/comments`, {
      body: { anchor_from, anchor_to, quote: 'quick', body: 'Is "quick" too informal?' },
      token: carol.token,
    });
    expect(r.status).toBe(201);
    const threads = await list(owner, id, b);
    expect(threads).toHaveLength(1);
    expect(threads[0]!.quote).toBe('quick');
    expect(threads[0]!.replies.map((x) => x.body)).toEqual(['Is "quick" too informal?']);
    o.provider.destroy();
    c.provider.destroy();
    expect(await dbText(id)).toBe('The quick brown fox');
  });

  it('anchors follow the text when someone types before them', async () => {
    const id = await createDoc(a.base, owner);
    const o = connect(a, owner, id);
    await synced(o);
    appendParagraph(o.doc, '');
    typeInto(o.doc, 0, 0, 'hello world');
    const { anchor_from, anchor_to, text } = anchors(o.doc, 6, 11);
    await api(a.base, `/api/docs/${id}/comments`, { body: { anchor_from, anchor_to, quote: 'world', body: 'which world?' }, token: owner.token });
    typeInto(o.doc, 0, 0, 'well, ');

    // A second client resolves the stored anchors against its own copy.
    const o2 = connect(b, owner, id);
    await synced(o2);
    await waitFor(() => o2.text() === 'well, hello world', 3000, 'second copy');
    const [t] = await list(owner, id);
    const from = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Buffer.from(t!.anchor_from, 'base64')), o2.doc);
    const to = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Buffer.from(t!.anchor_to, 'base64')), o2.doc);
    expect(from?.index).toBe(12);
    expect(to?.index).toBe(17);
    expect(text.toString().slice(from!.index, to!.index)).toBe('world');
    o.provider.destroy();
    o2.provider.destroy();
  });

  it('open editors on another server hear about new comments at once', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, ed, 'editor');
    const e = connect(b, ed, id);
    await synced(e);
    let heard = 0;
    e.provider.on('comments', () => heard++);
    const o = connect(a, owner, id);
    await synced(o);
    appendParagraph(o.doc, 'text');
    const { anchor_from, anchor_to } = anchors(o.doc, 0, 4);
    const r = await api<{ id: string }>(a.base, `/api/docs/${id}/comments`, { body: { anchor_from, anchor_to, quote: 'text', body: 'hi' }, token: owner.token });
    await waitFor(() => heard === 1, 2000, 'comment notice');
    await api(a.base, `/api/docs/${id}/comments/${r.body.id}/replies`, { body: { body: 'hello back' }, token: ed.token });
    await waitFor(() => heard === 2, 2000, 'reply notice');
    e.provider.destroy();
    o.provider.destroy();
  });

  it('enforces who may comment, resolve, edit and delete', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, ed, 'editor');
    await share(a.base, owner, id, carol, 'commenter');
    await share(a.base, owner, id, vic, 'viewer');
    const ydoc = new Y.Doc();
    appendParagraph(ydoc, 'anchor text');
    const { anchor_from, anchor_to } = anchors(ydoc, 0, 6);
    const thread = { anchor_from, anchor_to, quote: 'anchor', body: 'first' };
    const post = (who: TestUser, body: unknown, path = '') =>
      api<{ id: string }>(a.base, `/api/docs/${id}/comments${path}`, { body, token: who.token });

    // Viewers read but cannot comment; strangers cannot even see the doc.
    expect((await post(vic, thread)).status).toBe(403);
    expect((await post(stranger, thread)).status).toBe(404);
    expect((await api(a.base, `/api/docs/${id}/comments`, { token: vic.token })).status).toBe(200);
    expect((await api(a.base, `/api/docs/${id}/comments`, { token: stranger.token })).status).toBe(404);

    // Input checks.
    expect((await post(carol, { ...thread, body: '   ' })).status).toBe(400);
    expect((await post(carol, { ...thread, anchor_from: 'not base64!' })).status).toBe(400);
    expect((await post(carol, { ...thread, body: 'x'.repeat(5001) })).status).toBe(400);

    const carolT = (await post(carol, thread)).body.id;
    const ownerT = (await post(owner, { ...thread, body: 'owner thread' })).body.id;
    const r1 = (await post(ed, { body: 'editor reply' }, `/${carolT}/replies`)).body.id;

    // Resolve: editors can resolve anyone's thread; a commenter only their own.
    const patch = (who: TestUser, tid: string, resolved: boolean) =>
      api(a.base, `/api/docs/${id}/comments/${tid}`, { method: 'PATCH', body: { resolved }, token: who.token });
    expect((await patch(carol, ownerT, true)).status).toBe(403);
    expect((await patch(carol, carolT, true)).status).toBe(200);
    expect((await patch(ed, carolT, false)).status).toBe(200);
    expect((await patch(ed, ownerT, true)).status).toBe(200);
    expect((await list(owner, id)).find((t) => t.id === ownerT)!.resolved_at).not.toBeNull();

    // Edit: only your own words.
    const edit = (who: TestUser, tid: string, rid: string, body: string) =>
      api(a.base, `/api/docs/${id}/comments/${tid}/replies/${rid}`, { method: 'PATCH', body: { body }, token: who.token });
    expect((await edit(owner, carolT, r1, 'owner rewrote it')).status).toBe(403);
    expect((await edit(ed, carolT, r1, 'editor reply, fixed')).status).toBe(200);
    const after = (await list(owner, id)).find((t) => t.id === carolT)!;
    expect(after.replies[1]!.body).toBe('editor reply, fixed');
    expect(after.replies[1]!.edited_at).not.toBeNull();

    // Delete: author or owner; the opening comment only with the thread.
    const del = (who: TestUser, path: string) => api(a.base, `/api/docs/${id}/comments${path}`, { method: 'DELETE', token: who.token });
    expect((await del(carol, `/${ownerT}`)).status).toBe(403);
    expect((await del(ed, `/${carolT}`)).status).toBe(403);
    const first = after.replies[0]!.id;
    expect((await del(owner, `/${carolT}/replies/${first}`)).status).toBe(400);
    expect((await del(owner, `/${carolT}/replies/${r1}`)).status).toBe(200);
    expect((await del(carol, `/${carolT}`)).status).toBe(200);
    expect((await del(owner, `/${ownerT}`)).status).toBe(200);
    expect(await list(owner, id)).toHaveLength(0);
  });

  it('a thread id from one document cannot be used on another', async () => {
    const id1 = await createDoc(a.base, owner);
    const id2 = await createDoc(a.base, ed);
    const ydoc = new Y.Doc();
    appendParagraph(ydoc, 'abc');
    const { anchor_from, anchor_to } = anchors(ydoc, 0, 1);
    const t = await api<{ id: string }>(a.base, `/api/docs/${id1}/comments`, { body: { anchor_from, anchor_to, quote: 'a', body: 'x' }, token: owner.token });
    // Ed owns doc 2 and may moderate there, but the thread belongs to doc 1.
    expect((await api(a.base, `/api/docs/${id2}/comments/${t.body.id}`, { method: 'DELETE', token: ed.token })).status).toBe(404);
    expect(await list(owner, id1)).toHaveLength(1);
  });

  it('downgrading a commenter to viewer stops new comments immediately', async () => {
    const id = await createDoc(a.base, owner);
    await share(a.base, owner, id, carol, 'commenter');
    const ydoc = new Y.Doc();
    appendParagraph(ydoc, 'abc');
    const { anchor_from, anchor_to } = anchors(ydoc, 0, 1);
    const body = { anchor_from, anchor_to, quote: 'a', body: 'x' };
    expect((await api(b.base, `/api/docs/${id}/comments`, { body, token: carol.token })).status).toBe(201);
    await api(a.base, `/api/docs/${id}/members/${carol.id}`, { method: 'PATCH', body: { role: 'viewer' }, token: owner.token });
    expect((await api(b.base, `/api/docs/${id}/comments`, { body, token: carol.token })).status).toBe(403);
  });
});
