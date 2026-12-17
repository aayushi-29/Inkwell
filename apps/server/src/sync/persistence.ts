import * as Y from 'yjs';
import type { Pool } from '../db/pool.js';

/**
 * Postgres storage for Yjs documents.
 *
 * Layout: one compacted snapshot per document plus an append only log of
 * merged updates. Loading = snapshot + every remaining log row. Because Yjs
 * updates are idempotent and commutative, the order of rows does not matter
 * and replaying a row twice is harmless.
 */
export class Persistence {
  constructor(
    private readonly pool: Pool,
    private readonly nodeId: string,
  ) {}

  /** Returns the merged state and how many log rows it was built from. */
  async load(docId: string): Promise<{ update: Uint8Array | null; logRows: number }> {
    const client = await this.pool.connect();
    try {
      // REPEATABLE READ so the snapshot and the log are read at one instant;
      // otherwise a compaction could commit between the two reads.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const snap = await client.query<{ state: Buffer }>('SELECT state FROM doc_snapshots WHERE doc_id = $1', [docId]);
      const log = await client.query<{ data: Buffer }>('SELECT data FROM doc_updates WHERE doc_id = $1 ORDER BY id', [docId]);
      await client.query('COMMIT');
      const parts: Uint8Array[] = [];
      if (snap.rows[0]) parts.push(new Uint8Array(snap.rows[0].state));
      for (const r of log.rows) parts.push(new Uint8Array(r.data));
      return { update: parts.length ? Y.mergeUpdates(parts) : null, logRows: log.rows.length };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async append(docId: string, update: Uint8Array): Promise<void> {
    await this.pool.query('INSERT INTO doc_updates (doc_id, data, node_id) VALUES ($1, $2, $3)', [
      docId,
      Buffer.from(update),
      this.nodeId,
    ]);
  }

  /**
   * Fold the log into the snapshot. Returns false if another server holds the
   * lock for this document (it is compacting it right now).
   *
   * Deletes exactly the rows it merged. A range delete (id <= max) would be a
   * bug: bigserial ids are assigned before commit, so a row with a smaller id
   * can become visible after we read the log, and a range delete would drop it
   * without it being in the snapshot.
   */
  async compact(docId: string): Promise<{ merged: number } | false> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const lock = await client.query<{ ok: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtext('compact:' || $1)) AS ok",
        [docId],
      );
      if (!lock.rows[0]?.ok) {
        await client.query('ROLLBACK');
        return false;
      }
      const snap = await client.query<{ state: Buffer }>('SELECT state FROM doc_snapshots WHERE doc_id = $1', [docId]);
      const log = await client.query<{ id: string; data: Buffer }>(
        'SELECT id, data FROM doc_updates WHERE doc_id = $1 ORDER BY id LIMIT 5000',
        [docId],
      );
      if (log.rows.length === 0) {
        await client.query('ROLLBACK');
        return { merged: 0 };
      }
      const parts: Uint8Array[] = [];
      if (snap.rows[0]) parts.push(new Uint8Array(snap.rows[0].state));
      for (const r of log.rows) parts.push(new Uint8Array(r.data));
      // Encode through a Y.Doc rather than mergeUpdates so deleted content is
      // garbage collected and the snapshot stays small.
      const doc = new Y.Doc();
      for (const p of parts) Y.applyUpdate(doc, p);
      const state = Y.encodeStateAsUpdate(doc);
      doc.destroy();
      await client.query(
        `INSERT INTO doc_snapshots (doc_id, state, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (doc_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
        [docId, Buffer.from(state)],
      );
      await client.query('DELETE FROM doc_updates WHERE doc_id = $1 AND id = ANY($2::bigint[])', [
        docId,
        log.rows.map((r) => r.id),
      ]);
      await client.query('COMMIT');
      return { merged: log.rows.length };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
}
