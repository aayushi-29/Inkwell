/**
 * Property based convergence tests.
 *
 * fast-check generates random editing sessions for several replicas and a
 * hostile network that reorders, duplicates and delays messages and splits
 * replicas into partitions. Whatever happens, once every replica has seen
 * every message, all replicas must hold exactly the same document.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import * as Y from 'yjs';
import { appendParagraph, deleteFrom, fragmentToText, typeInto } from '@inkwell/protocol/text';

type Op =
  | { kind: 'type'; replica: number; para: number; offset: number; text: string }
  | { kind: 'delete'; replica: number; para: number; offset: number; len: number }
  | { kind: 'para'; replica: number; text: string }
  | { kind: 'deliver'; pick: number; duplicate: boolean }
  | { kind: 'partition'; replica: number; offline: boolean };

const REPLICAS = 4;
const word = fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom('a', 'b', 'c', 'x', 'y', ' ', 'é', '字', '😀') });
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('type' as const), replica: fc.nat(REPLICAS - 1), para: fc.nat(3), offset: fc.nat(20), text: word }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('delete' as const), replica: fc.nat(REPLICAS - 1), para: fc.nat(3), offset: fc.nat(20), len: fc.integer({ min: 1, max: 5 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('para' as const), replica: fc.nat(REPLICAS - 1), text: word }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('deliver' as const), pick: fc.nat(1000), duplicate: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('partition' as const), replica: fc.nat(REPLICAS - 1), offline: fc.boolean() }) },
);

interface Msg {
  to: number;
  update: Uint8Array;
}

function simulate(ops: Op[]) {
  const docs = Array.from({ length: REPLICAS }, () => new Y.Doc());
  const offline = new Array<boolean>(REPLICAS).fill(false);
  const inflight: Msg[] = [];
  const outbox: Array<Array<Uint8Array>> = docs.map(() => []); // held while offline
  docs.forEach((d, i) => {
    d.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin === 'net') return;
      if (offline[i]) outbox[i]!.push(u);
      else for (let j = 0; j < REPLICAS; j++) if (j !== i) inflight.push({ to: j, update: u });
    });
  });
  const deliverOne = (idx: number, dup: boolean) => {
    const m = inflight[idx]!;
    if (offline[m.to]) return;
    Y.applyUpdate(docs[m.to]!, m.update, 'net');
    if (!dup) inflight.splice(idx, 1);
  };
  for (const o of ops) {
    switch (o.kind) {
      case 'type':
        typeInto(docs[o.replica]!, o.para, o.offset, o.text);
        break;
      case 'delete':
        deleteFrom(docs[o.replica]!, o.para, o.offset, o.len);
        break;
      case 'para':
        appendParagraph(docs[o.replica]!, o.text);
        break;
      case 'deliver':
        if (inflight.length) deliverOne(o.pick % inflight.length, o.duplicate);
        break;
      case 'partition':
        offline[o.replica] = o.offline;
        if (!o.offline) {
          // Reconnect: flush what was written offline (like the provider's handshake).
          for (const u of outbox[o.replica]!.splice(0)) for (let j = 0; j < REPLICAS; j++) if (j !== o.replica) inflight.push({ to: j, update: u });
        }
        break;
    }
  }
  // Heal the network and deliver everything, in reverse order for good measure.
  for (let i = 0; i < REPLICAS; i++) {
    offline[i] = false;
    for (const u of outbox[i]!.splice(0)) for (let j = 0; j < REPLICAS; j++) if (j !== i) inflight.push({ to: j, update: u });
  }
  for (const m of inflight.reverse()) Y.applyUpdate(docs[m.to]!, m.update, 'net');
  return docs;
}

describe('CRDT convergence', () => {
  it('all replicas converge under reordering, duplication and partitions', () => {
    fc.assert(
      fc.property(fc.array(op, { minLength: 1, maxLength: 120 }), (ops) => {
        const docs = simulate(ops);
        const texts = docs.map((d) => fragmentToText(d.getXmlFragment('default')));
        const svs = docs.map((d) => Buffer.from(Y.encodeStateVector(d)).toString('hex'));
        for (let i = 1; i < REPLICAS; i++) {
          expect(texts[i]).toBe(texts[0]);
          expect(svs[i]).toBe(svs[0]);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('the sync handshake (state vector diff) is enough to converge two replicas', () => {
    fc.assert(
      fc.property(fc.array(word, { maxLength: 30 }), fc.array(word, { maxLength: 30 }), (as, bs) => {
        const a = new Y.Doc();
        const b = new Y.Doc();
        as.forEach((t, i) => typeInto(a, i % 3, i, t));
        bs.forEach((t, i) => typeInto(b, i % 2, 0, t));
        // Step 1 and 2 in both directions, exactly what the provider does on reconnect.
        const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
        const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
        Y.applyUpdate(b, toB);
        Y.applyUpdate(a, toA);
        expect(fragmentToText(a.getXmlFragment('default'))).toBe(fragmentToText(b.getXmlFragment('default')));
      }),
      { numRuns: 300 },
    );
  });

  it('merging updates in any grouping gives the same state (group commit is safe)', () => {
    fc.assert(
      fc.property(fc.array(word, { minLength: 2, maxLength: 40 }), fc.nat(), (words, seed) => {
        const doc = new Y.Doc();
        const ups: Uint8Array[] = [];
        doc.on('update', (u: Uint8Array) => ups.push(u));
        words.forEach((w, i) => typeInto(doc, i % 2, (seed + i) % 7, w));
        const cut = 1 + (seed % (ups.length - 1 || 1));
        const merged = [Y.mergeUpdates(ups.slice(0, cut)), Y.mergeUpdates(ups.slice(cut))];
        const fromMerged = new Y.Doc();
        // Apply the batches in reverse order too.
        merged.reverse().forEach((m) => Y.applyUpdate(fromMerged, m));
        expect(fragmentToText(fromMerged.getXmlFragment('default'))).toBe(fragmentToText(doc.getXmlFragment('default')));
      }),
      { numRuns: 300 },
    );
  });
});
