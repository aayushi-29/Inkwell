import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import { BusType, FRAGMENT, encodeAwareness, encodeCommentsChanged, encodeRole, encodeUpdate, CloseCode, type BusMessage } from '@inkwell/protocol';
import type { Bus, ControlEvent } from './bus.js';
import type { Persistence } from './persistence.js';
import type { Logger } from '../logger.js';
import type { Metrics } from '../metrics.js';
import type { Conn } from './conn.js';

/** Transaction origins, so the update handler knows where a change came from. */
export const LOAD_ORIGIN = Symbol('load');
export const BUS_ORIGIN = Symbol('bus');
export const RESTORE_ORIGIN = Symbol('restore');

export interface DocManagerOptions {
  flushIntervalMs: number;
  flushMaxUpdates: number;
  compactThreshold: number;
  unloadAfterMs: number;
  onFlushed?: (docId: string) => void;
}

/**
 * One document held in memory by this server: the Y.Doc, the presence of
 * everyone connected, the local connections, and the group commit buffer.
 */
export class SharedDoc {
  readonly doc = new Y.Doc({ gc: true });
  readonly awareness = new awarenessProtocol.Awareness(this.doc);
  /** Connection -> awareness client ids it controls. */
  readonly conns = new Map<Conn, Set<number>>();
  /** awareness client id -> owning connection */
  private readonly owners = new Map<number, Conn>();
  holders = 0;
  ready = false;
  closing: Promise<void> | null = null;
  logRows = 0;

  private pending: Uint8Array[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private retryDelay = 100;
  private compacting = false;
  private destroyed = false;
  unloadTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly id: string,
    private readonly mgr: DocManager,
  ) {
    this.awareness.setLocalState(null); // the server has no cursor
    this.doc.on('update', this.onUpdate);
    this.awareness.on('update', this.onAwareness);
  }

  // ---- fan out -------------------------------------------------------------

  private onUpdate = (update: Uint8Array, origin: unknown): void => {
    const msg = encodeUpdate(update);
    for (const conn of this.conns.keys()) if (conn !== origin) conn.send(msg);
    if (origin !== BUS_ORIGIN && origin !== LOAD_ORIGIN) this.mgr.bus.publishDoc(this.id, BusType.Update, update);
    // Every server that holds the document persists what it sees (idempotent).
    // With consistent hashing that is almost always exactly one server.
    if (origin !== LOAD_ORIGIN) this.enqueue(update);
  };

  private onAwareness = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    const changed = added.concat(updated, removed);
    if (changed.length === 0) return;
    const update = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed);
    const msg = encodeAwareness(update);
    for (const conn of this.conns.keys()) if (conn !== origin) conn.send(msg);
    if (origin !== BUS_ORIGIN) this.mgr.bus.publishDoc(this.id, BusType.Awareness, update);
    for (const id of removed) this.owners.delete(id);
  };

  claimAwareness(conn: Conn, clientIds: number[], clocks: number[]): void {
    const set = this.conns.get(conn);
    if (!set) return;
    clientIds.forEach((id, i) => {
      // The same user reconnecting (for example after their network dropped
      // and the old socket is not closed yet) takes the cursor over, so the
      // old socket closing later does not remove their presence. Only a newer
      // state moves it, so a late message from the old socket cannot take it back.
      const prev = this.owners.get(id);
      if (prev && prev !== conn) {
        const known = this.awareness.meta.get(id)?.clock ?? -1;
        if ((clocks[i] ?? -1) <= known) return;
        this.conns.get(prev)?.delete(id);
      }
      set.add(id);
      this.owners.set(id, conn);
    });
  }

  /** True when another user's connection owns this cursor. Your own older connection does not count. */
  isOwnedByOther(conn: Conn, clientId: number): boolean {
    const o = this.owners.get(clientId);
    return o !== undefined && o !== conn && o.userId !== conn.userId;
  }

  addConn(conn: Conn): void {
    this.conns.set(conn, new Set());
    if (this.unloadTimer) {
      clearTimeout(this.unloadTimer);
      this.unloadTimer = null;
    }
  }

  removeConn(conn: Conn): void {
    const ids = this.conns.get(conn);
    this.conns.delete(conn);
    if (ids && ids.size) {
      for (const id of ids) this.owners.delete(id);
      awarenessProtocol.removeAwarenessStates(this.awareness, Array.from(ids), null);
    }
    this.mgr.maybeUnload(this);
  }

  handleBus(msg: BusMessage): void {
    switch (msg.type) {
      case BusType.Update:
        Y.applyUpdate(this.doc, msg.payload, BUS_ORIGIN);
        break;
      case BusType.Awareness:
        awarenessProtocol.applyAwarenessUpdate(this.awareness, msg.payload, BUS_ORIGIN);
        break;
      case BusType.StateRequest: {
        // A peer just loaded this doc from Postgres. Send it whatever it is
        // missing, which includes updates still sitting in our flush buffer.
        const diff = Y.encodeStateAsUpdate(this.doc, msg.payload);
        if (diff.length > 2) this.mgr.bus.publishDoc(this.id, BusType.Update, diff);
        break;
      }
    }
  }

  // ---- group commit --------------------------------------------------------

  private enqueue(update: Uint8Array): void {
    if (this.destroyed) return;
    this.pending.push(update);
    if (this.pending.length >= this.mgr.opts.flushMaxUpdates) void this.flush();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => void this.flush(), this.mgr.opts.flushIntervalMs);
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /** Write buffered updates as one merged row. Retries with backoff on error. */
  flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.flushing) return this.flushing.then(() => (this.pending.length ? this.flush() : undefined));
    if (this.pending.length === 0) return Promise.resolve();
    const batch = this.pending;
    this.pending = [];
    const merged = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch);
    const end = this.mgr.metrics.flushSeconds.startTimer();
    this.flushing = this.mgr.persistence
      .append(this.id, merged)
      .then(() => {
        end();
        this.retryDelay = 100;
        this.mgr.metrics.flushBatch.observe(batch.length);
        this.logRows++;
        this.mgr.opts.onFlushed?.(this.id);
        if (this.logRows > this.mgr.opts.compactThreshold) this.compact();
      })
      .catch((e: unknown) => {
        end();
        this.mgr.metrics.flushErrors.inc();
        this.mgr.log.error({ err: e, docId: this.id }, 'flush failed, will retry');
        this.pending = batch.concat(this.pending); // keep order, lose nothing
        const delay = this.retryDelay;
        this.retryDelay = Math.min(this.retryDelay * 2, 5000);
        if (!this.flushTimer && !this.destroyed) this.flushTimer = setTimeout(() => void this.flush(), delay);
      })
      .finally(() => {
        this.flushing = null;
      });
    return this.flushing;
  }

  private compact(): void {
    if (this.compacting) return;
    this.compacting = true;
    this.mgr.persistence
      .compact(this.id)
      .then((r) => {
        if (r) {
          this.logRows = Math.max(0, this.logRows - r.merged);
          this.mgr.metrics.compactions.inc();
        }
      })
      .catch((e: unknown) => this.mgr.log.error({ err: e, docId: this.id }, 'compaction failed'))
      .finally(() => {
        this.compacting = false;
      });
  }

  destroy(): void {
    this.destroyed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.unloadTimer) clearTimeout(this.unloadTimer);
    this.awareness.destroy();
    this.doc.destroy();
  }
}

/** Keeps the set of documents this server holds in memory. */
export class DocManager {
  readonly docs = new Map<string, SharedDoc>();
  private readonly loading = new Map<string, Promise<SharedDoc>>();

  constructor(
    readonly bus: Bus,
    readonly persistence: Persistence,
    readonly log: Logger,
    readonly metrics: Metrics,
    readonly opts: DocManagerOptions,
  ) {}

  /** Get a loaded document and hold it until release(). */
  async acquire(docId: string): Promise<SharedDoc> {
    const sd = await this.get(docId);
    sd.holders++;
    if (sd.unloadTimer) {
      clearTimeout(sd.unloadTimer);
      sd.unloadTimer = null;
    }
    return sd;
  }

  release(sd: SharedDoc): void {
    sd.holders = Math.max(0, sd.holders - 1);
    this.maybeUnload(sd);
  }

  /** Load (or return) the document without holding it. */
  async get(docId: string): Promise<SharedDoc> {
    for (;;) {
      const existing = this.docs.get(docId);
      if (existing && !existing.closing) return existing;
      if (existing?.closing) {
        await existing.closing;
        continue;
      }
      let p = this.loading.get(docId);
      if (!p) {
        p = this.load(docId).finally(() => this.loading.delete(docId));
        this.loading.set(docId, p);
      }
      return p;
    }
  }

  private async load(docId: string): Promise<SharedDoc> {
    const end = this.metrics.docLoadSeconds.startTimer();
    const sd = new SharedDoc(docId, this);
    // Subscribe before reading Postgres, and queue what arrives meanwhile, so
    // no update published during the load is missed.
    const queued: BusMessage[] = [];
    await this.bus.subscribeDoc(docId, (m) => (sd.ready ? sd.handleBus(m) : queued.push(m)));
    try {
      const { update, logRows } = await this.persistence.load(docId);
      if (update) Y.applyUpdate(sd.doc, update, LOAD_ORIGIN);
      sd.logRows = logRows;
    } catch (e) {
      await this.bus.unsubscribeDoc(docId);
      sd.destroy();
      throw e;
    }
    sd.ready = true;
    for (const m of queued) sd.handleBus(m);
    this.docs.set(docId, sd);
    this.metrics.docsLoaded.set(this.docs.size);
    // Ask peers for anything not yet in Postgres (their flush buffers).
    this.bus.publishDoc(docId, BusType.StateRequest, Y.encodeStateVector(sd.doc));
    end();
    return sd;
  }

  private stopped = false;

  /** Stop all timers and drop every document. Call after the final flush. */
  shutdown(): void {
    this.stopped = true;
    for (const d of this.docs.values()) d.destroy();
    this.docs.clear();
  }

  maybeUnload(sd: SharedDoc): void {
    if (this.stopped) return;
    if (sd.conns.size > 0 || sd.holders > 0 || sd.unloadTimer || sd.closing) return;
    sd.unloadTimer = setTimeout(() => {
      sd.unloadTimer = null;
      if (sd.conns.size > 0 || sd.holders > 0) return;
      sd.closing = (async () => {
        await sd.flush();
        await this.bus.unsubscribeDoc(sd.id);
        // An update could have arrived while we were flushing.
        await sd.flush();
        this.docs.delete(sd.id);
        sd.destroy();
        this.metrics.docsLoaded.set(this.docs.size);
      })().catch((e: unknown) => this.log.error({ err: e, docId: sd.id }, 'unload failed'));
    }, this.opts.unloadAfterMs);
  }

  /** Permission changes published by any server. */
  onControl(e: ControlEvent): void {
    if (e.kind === 'user') return; // handled by SyncServer.closeUser
    const sd = this.docs.get(e.docId);
    if (!sd) return;
    if (e.kind === 'comments') {
      const msg = encodeCommentsChanged();
      for (const conn of sd.conns.keys()) conn.send(msg);
      return;
    }
    for (const conn of Array.from(sd.conns.keys())) {
      if (e.kind === 'deleted') {
        conn.kick(CloseCode.NotFound, 'document deleted');
      } else if (conn.userId === e.userId) {
        if (e.role === null) conn.kick(CloseCode.Forbidden, 'access removed');
        else {
          conn.role = e.role;
          conn.send(encodeRole(e.role));
        }
      }
    }
  }

  /** Current full state, for saving a version. */
  async encodeState(docId: string): Promise<Uint8Array> {
    const sd = await this.acquire(docId);
    try {
      return Y.encodeStateAsUpdate(sd.doc);
    } finally {
      this.release(sd);
    }
  }

  /**
   * Restore an old version. A CRDT only moves forward, so this is a normal new
   * edit that replaces the content with a copy of the old content. Everyone
   * connected sees it live, and offline clients merge it like any other edit.
   */
  async restore(docId: string, state: Uint8Array): Promise<void> {
    const sd = await this.acquire(docId);
    try {
      const old = new Y.Doc();
      Y.applyUpdate(old, state);
      const src = old.getXmlFragment(FRAGMENT);
      const dst = sd.doc.getXmlFragment(FRAGMENT);
      sd.doc.transact(() => {
        dst.delete(0, dst.length);
        const copies = src
          .toArray()
          .filter((n): n is Y.XmlElement | Y.XmlText => n instanceof Y.XmlElement || n instanceof Y.XmlText)
          .map((n) => n.clone());
        dst.insert(0, copies);
      }, RESTORE_ORIGIN);
      old.destroy();
      await sd.flush();
    } finally {
      this.release(sd);
    }
  }

  /** Graceful shutdown: write every buffer. */
  async flushAll(): Promise<void> {
    await Promise.all(Array.from(this.docs.values()).map((d) => d.flush()));
  }
}
