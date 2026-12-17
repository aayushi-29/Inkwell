import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { appendParagraph, typeInto, deleteFrom } from '@inkwell/protocol/text';
import { connect, createDoc, dbText, share, signup, startNode, synced, waitFor, sleep, type Node, type TestUser } from './helpers.js';

let a: Node;
let b: Node;
let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  a = await startNode();
  b = await startNode();
  alice = await signup(a.base, 'Alice');
  bob = await signup(a.base, 'Bob');
});
afterAll(async () => {
  await Promise.all([a.handle.stop(), b.handle.stop()]);
});

describe('offline editing', () => {
  it('merges edits made while offline with edits made online, without losing either', async () => {
    const id = await createDoc(a.base, alice);
    await share(a.base, alice, id, bob, 'editor');
    const online = connect(a, alice, id);
    await synced(online);
    appendParagraph(online.doc, 'The quick brown fox');
    const offline = connect(b, bob, id);
    await synced(offline);
    await waitFor(() => offline.text() === 'The quick brown fox', 3000, 'initial');

    // Bob loses the network.
    offline.provider.disconnect();
    await waitFor(() => offline.provider.status === 'disconnected', 2000, 'offline');

    // Both keep editing the same sentence.
    typeInto(online.doc, 0, 4, 'very ');                // "The very quick brown fox"
    typeInto(offline.doc, 0, 19, ' jumps over the dog'); // appended at the end
    deleteFrom(offline.doc, 0, 4, 6);                   // delete "quick "
    appendParagraph(offline.doc, 'Written on a plane');
    await sleep(200);
    expect(online.text()).not.toContain('plane');

    // Bob comes back.
    await offline.provider.connect();
    await synced(offline);
    await waitFor(() => online.text() === offline.text() && online.text().includes('plane'), 5000, 'merge');
    expect(online.text()).toBe('The very brown fox jumps over the dog\nWritten on a plane');

    // And it is durable.
    await waitFor(async () => (await dbText(id)) === online.text(), 5000, 'persisted');
    online.provider.destroy();
    offline.provider.destroy();
  });

  it('merges two long offline sessions on different servers', async () => {
    const id = await createDoc(a.base, alice);
    await share(a.base, alice, id, bob, 'editor');
    const c1 = connect(a, alice, id);
    const c2 = connect(b, bob, id);
    await Promise.all([synced(c1), synced(c2)]);
    c1.provider.disconnect();
    c2.provider.disconnect();
    for (let i = 0; i < 200; i++) {
      appendParagraph(c1.doc, `alice line ${i}`);
      appendParagraph(c2.doc, `bob line ${i}`);
    }
    await Promise.all([c1.provider.connect(), c2.provider.connect()]);
    await waitFor(() => c1.text() === c2.text() && c1.text().split('\n').length === 400, 8000, 'merge');
    expect(Y.encodeStateVector(c1.doc)).toEqual(Y.encodeStateVector(c2.doc));
    await waitFor(async () => (await dbText(id)).split('\n').length === 400, 5000, 'persisted');
    c1.provider.destroy();
    c2.provider.destroy();
  });
});
