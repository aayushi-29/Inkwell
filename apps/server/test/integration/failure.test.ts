import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendParagraph } from '@inkwell/protocol/text';
import { connect, createDoc, dbText, share, signup, startNode, synced, waitFor, sleep, type Node, type TestUser } from './helpers.js';

let b: Node;
let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  b = await startNode();
  alice = await signup(b.base, 'Alice');
  bob = await signup(b.base, 'Bob');
});
afterAll(async () => {
  await b.handle.stop();
});

describe('failure recovery', () => {
  it('recovers an edit that was only in the memory of a server that crashed', async () => {
    // This server never flushes on its own, so its buffer is lost in the crash.
    const a = await startNode({ FLUSH_INTERVAL_MS: 60_000, FLUSH_MAX_UPDATES: 100_000 });
    const id = await createDoc(a.base, alice);
    const c = connect(a, alice, id);
    await synced(c);
    appendParagraph(c.doc, 'written just before the crash');
    await sleep(150); // the server has applied it, but not written it
    expect(await dbText(id)).toBe('');

    await a.handle.crash();
    // The load balancer now sends the client to a healthy server.
    c.node.current = b;
    await waitFor(() => c.provider.synced && c.node.current === b, 8000, 'reconnected');
    // The two way handshake pushed the lost edit to the new server.
    await waitFor(async () => (await dbText(id)) === 'written just before the crash', 5000, 'repaired');
    c.provider.destroy();
  });

  it('another server that saw the edit persists it even if the author never returns', async () => {
    const a = await startNode({ FLUSH_INTERVAL_MS: 60_000, FLUSH_MAX_UPDATES: 100_000 });
    const id = await createDoc(a.base, alice);
    await share(a.base, alice, id, bob, 'editor');
    const author = connect(a, alice, id);
    const reader = connect(b, bob, id);
    await Promise.all([synced(author), synced(reader)]);
    appendParagraph(author.doc, 'seen by the other server');
    await waitFor(() => reader.text() === 'seen by the other server', 3000, 'relayed');
    author.provider.destroy(); // the author closes the laptop
    await a.handle.crash();
    await waitFor(async () => (await dbText(id)) === 'seen by the other server', 5000, 'persisted by peer');
    reader.provider.destroy();
  });

  it('a graceful stop flushes everything and sends clients elsewhere', async () => {
    const a = await startNode({ FLUSH_INTERVAL_MS: 60_000, FLUSH_MAX_UPDATES: 100_000 });
    const id = await createDoc(a.base, alice);
    const c = connect(a, alice, id);
    await synced(c);
    for (let i = 0; i < 20; i++) appendParagraph(c.doc, `line ${i}`);
    await sleep(100);
    expect(await dbText(id)).toBe('');
    c.node.current = b;
    await a.handle.stop();
    expect((await dbText(id)).split('\n')).toHaveLength(20);
    await waitFor(() => c.provider.synced, 5000, 'moved to another server');
    appendParagraph(c.doc, 'after the move');
    await waitFor(async () => (await dbText(id)).includes('after the move'), 5000, 'writes continue');
    c.provider.destroy();
  });

  it('a server that loads a document catches up from peers before their buffers are written', async () => {
    const a = await startNode({ FLUSH_INTERVAL_MS: 60_000, FLUSH_MAX_UPDATES: 100_000 });
    const id = await createDoc(a.base, alice);
    await share(a.base, alice, id, bob, 'editor');
    const c1 = connect(a, alice, id);
    await synced(c1);
    appendParagraph(c1.doc, 'only in server A memory');
    await sleep(100);
    expect(await dbText(id)).toBe('');
    // A viewer-like client joins on server B, which loads from Postgres (empty)
    // and must still see the text, through the peer catch up request.
    const c2 = connect(b, bob, id);
    await synced(c2);
    await waitFor(() => c2.text() === 'only in server A memory', 3000, 'catch up');
    c1.provider.destroy();
    c2.provider.destroy();
    await a.handle.stop();
  });
});
