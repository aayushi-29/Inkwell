import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { appendParagraph } from '@inkwell/protocol/text';
import { fragmentToText } from '@inkwell/protocol/text';
import { Persistence } from '../../src/sync/persistence.js';
import { createDoc, dbPool, dbText, signup, startNode, type Node, type TestUser } from './helpers.js';

let a: Node;
let u: TestUser;
let p: Persistence;

beforeAll(async () => {
  a = await startNode();
  u = await signup(a.base, 'Writer');
  p = new Persistence(dbPool(), 'test');
});
afterAll(async () => {
  await a.handle.stop();
});

/** One client's edits, captured as individual updates. */
function updatesFor(lines: number, prefix: string): Uint8Array[] {
  const doc = new Y.Doc();
  const out: Uint8Array[] = [];
  doc.on('update', (up: Uint8Array) => out.push(up));
  for (let i = 0; i < lines; i++) appendParagraph(doc, `${prefix} ${i}`);
  return out;
}

const rows = async (id: string) =>
  Number((await dbPool().query('SELECT count(*) FROM doc_updates WHERE doc_id = $1', [id])).rows[0].count);

describe('Postgres persistence', () => {
  it('compaction folds the log into one snapshot without changing the document', async () => {
    const id = await createDoc(a.base, u);
    for (const up of updatesFor(300, 'line')) await p.append(id, up);
    const before = await dbText(id);
    expect(await rows(id)).toBe(300);
    const r = await p.compact(id);
    expect(r).toEqual({ merged: 300 });
    expect(await rows(id)).toBe(0);
    expect(await dbText(id)).toBe(before);
    expect(before.split('\n')).toHaveLength(300);
  });

  it('loses nothing when compactions run while other writers append', async () => {
    const id = await createDoc(a.base, u);
    const writers = Array.from({ length: 8 }, (_, w) => updatesFor(60, `w${w}`));
    let done = false;
    const compactor = (async () => {
      let n = 0;
      while (!done) {
        await p.compact(id);
        n++;
      }
      return n;
    })();
    await Promise.all(
      writers.map(async (ups) => {
        for (const up of ups) await p.append(id, up);
      }),
    );
    done = true;
    const compactions = await compactor;
    await p.compact(id);
    const text = await dbText(id);
    expect(text.split('\n')).toHaveLength(8 * 60);
    for (let w = 0; w < 8; w++) for (let i = 0; i < 60; i++) expect(text).toContain(`w${w} ${i}`);
    expect(compactions).toBeGreaterThan(1);
  });

  it('only one server compacts a document at a time', async () => {
    const id = await createDoc(a.base, u);
    for (const up of updatesFor(50, 'x')) await p.append(id, up);
    const results = await Promise.all([p.compact(id), p.compact(id), p.compact(id)]);
    const merged = results.filter((r) => r && r.merged > 0);
    expect(merged).toHaveLength(1);
    expect((await dbText(id)).split('\n')).toHaveLength(50);
  });

  it('documents why compaction deletes by id, not by range (a naive range delete loses a row)', async () => {
    const id = await createDoc(a.base, u);
    const [u1, u2] = updatesFor(2, 'r');
    const pool = dbPool();
    const late = await pool.connect();
    const compactor = await pool.connect();
    try {
      // A writer takes a sequence id but has not committed yet.
      await late.query('BEGIN');
      await late.query("INSERT INTO doc_updates (doc_id, data, node_id) VALUES ($1, $2, 'late')", [id, Buffer.from(u1!)]);
      // Another write with a larger id commits first.
      await p.append(id, u2!);
      // Naive compactor reads what it can see: only the second row.
      await compactor.query('BEGIN');
      const seen = await compactor.query('SELECT id FROM doc_updates WHERE doc_id = $1', [id]);
      const maxId = seen.rows.reduce((m: bigint, r: { id: string }) => (BigInt(r.id) > m ? BigInt(r.id) : m), 0n);
      expect(seen.rows).toHaveLength(1);
      // The late writer commits between the read and the delete.
      await late.query('COMMIT');
      const del = await compactor.query('DELETE FROM doc_updates WHERE doc_id = $1 AND id <= $2', [id, maxId.toString()]);
      await compactor.query('ROLLBACK'); // do not actually lose it in this test
      // The range delete removed two rows although only one was merged.
      expect(del.rowCount).toBe(2);
    } finally {
      late.release();
      compactor.release();
    }
    const doc = new Y.Doc();
    const { update } = await p.load(id);
    Y.applyUpdate(doc, update!);
    expect(fragmentToText(doc.getXmlFragment('default'))).toBe('r 0\nr 1');
  });
});
