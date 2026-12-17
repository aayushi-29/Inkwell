/**
 * CollabProvider: connects one Y.Doc to the Inkwell sync servers.
 *
 * Used by the browser editor, the integration tests and the load tester, so
 * all three exercise exactly the same client code.
 *
 * - Fetches a fresh single use ticket before every connection attempt.
 * - Runs the two way Yjs sync handshake on every (re)connect, which is what
 *   merges offline edits and repairs anything a crashed server lost.
 * - Reconnects with exponential backoff and full jitter, except after a fatal
 *   close (access revoked, document deleted).
 */
import type * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { ObservableV2 } from 'lib0/observable';
import * as awarenessProtocol from 'y-protocols/awareness';
import {
  MessageType,
  FATAL_CLOSE_CODES,
  decodeRole,
  encodeAwareness,
  encodeSyncStep1,
  encodeUpdate,
  syncProtocol,
  type Role,
} from '@inkwell/protocol';

export interface WebSocketLike {
  binaryType: string;
  readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type WebSocketCtor = new (url: string) => WebSocketLike;

export type Status = 'connecting' | 'connected' | 'disconnected';

export interface CollabProviderOptions {
  /** Base URL of the sync endpoint, for example wss://example.com/ws */
  url: string;
  docId: string;
  doc: Y.Doc;
  /**
   * Returns a fresh single use WebSocket ticket. Throw an error with
   * `fatal: true` (for example on HTTP 403 or 404) to stop reconnecting.
   */
  getTicket: () => Promise<string>;
  WebSocket?: WebSocketCtor;
  awareness?: awarenessProtocol.Awareness;
  connect?: boolean;
  /** Backoff limits in ms. */
  minBackoff?: number;
  maxBackoff?: number;
}

type Events = {
  status: (s: Status) => void;
  synced: (synced: boolean) => void;
  role: (role: Role) => void;
  /** Someone added, answered, resolved or deleted a comment: fetch them again. */
  comments: () => void;
  fatal: (code: number, reason: string) => void;
};

const OPEN = 1;

export class CollabProvider extends ObservableV2<Events> {
  readonly doc: Y.Doc;
  readonly docId: string;
  readonly awareness: awarenessProtocol.Awareness;
  status: Status = 'disconnected';
  synced = false;
  role: Role | null = null;
  /** Number of connection attempts since the last successful sync. */
  attempts = 0;

  private ws: WebSocketLike | null = null;
  private shouldConnect: boolean;
  /** Our presence as it was when disconnect() took it down, put back by connect(). */
  private pausedLocalState: Record<string, unknown> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly WS: WebSocketCtor;
  private readonly opts: CollabProviderOptions;

  constructor(opts: CollabProviderOptions) {
    super();
    this.opts = opts;
    this.doc = opts.doc;
    this.docId = opts.docId;
    this.awareness = opts.awareness ?? new awarenessProtocol.Awareness(opts.doc);
    const WS = opts.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
    if (!WS) throw new Error('No WebSocket implementation available');
    this.WS = WS;
    this.shouldConnect = opts.connect !== false;

    this.doc.on('update', this.onDocUpdate);
    this.awareness.on('update', this.onAwarenessUpdate);
    if (this.shouldConnect) void this.connect();
  }

  get connected(): boolean {
    return this.status === 'connected';
  }

  async connect(): Promise<void> {
    this.shouldConnect = true;
    if (this.pausedLocalState && this.awareness.getLocalState() === null) {
      this.awareness.setLocalState(this.pausedLocalState);
    }
    this.pausedLocalState = null;
    if (this.ws || this.status === 'connecting') return;
    this.setStatus('connecting');
    this.attempts++;
    let ticket: string;
    try {
      ticket = await this.opts.getTicket();
    } catch (e) {
      this.setStatus('disconnected');
      // Losing access or a deleted document is final; anything else is retried.
      const fatal = (e as { fatal?: boolean; status?: number } | null)?.fatal;
      if (fatal) {
        this.shouldConnect = false;
        const status = (e as { status?: number }).status ?? 4403;
        this.emit('fatal', [status === 404 ? 4404 : 4403, String((e as Error).message ?? 'no access')]);
        return;
      }
      this.scheduleReconnect();
      return;
    }
    if (!this.shouldConnect) {
      this.setStatus('disconnected');
      return;
    }
    const url = `${this.opts.url.replace(/\/$/, '')}/${encodeURIComponent(this.docId)}?ticket=${encodeURIComponent(ticket)}`;
    const ws = new this.WS(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.setStatus('connected');
      // Step 1 of the handshake: tell the server what we have.
      ws.send(encodeSyncStep1(this.doc));
      if (this.awareness.getLocalState() !== null) {
        ws.send(
          encodeAwareness(
            awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]),
          ),
        );
      }
    };
    ws.onmessage = (ev) => {
      const data = ev.data;
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : data instanceof Uint8Array
            ? data
            : ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : null;
      if (bytes) this.handleMessage(bytes);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setSynced(false);
      this.setStatus('disconnected');
      // Other people's cursors are stale once we are offline.
      awarenessProtocol.removeAwarenessStates(
        this.awareness,
        Array.from(this.awareness.getStates().keys()).filter((c) => c !== this.doc.clientID),
        this,
      );
      if (FATAL_CLOSE_CODES.has(ev.code)) {
        this.shouldConnect = false;
        this.emit('fatal', [ev.code, ev.reason]);
        return;
      }
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  disconnect(): void {
    this.shouldConnect = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    if (ws) {
      try {
        this.pausedLocalState = this.awareness.getLocalState();
        awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'local');
      } catch {
        /* ignore */
      }
      // Report "disconnected" now. When the network is gone the close
      // handshake can't finish, and onclose may not fire for a long time.
      this.ws = null;
      ws.onmessage = null;
      this.setSynced(false);
      this.setStatus('disconnected');
      awarenessProtocol.removeAwarenessStates(
        this.awareness,
        Array.from(this.awareness.getStates().keys()).filter((c) => c !== this.doc.clientID),
        this,
      );
      ws.close(1000);
    }
  }

  destroy(): void {
    this.disconnect();
    this.doc.off('update', this.onDocUpdate);
    this.awareness.off('update', this.onAwarenessUpdate);
    super.destroy();
  }

  private scheduleReconnect(): void {
    if (!this.shouldConnect || this.retryTimer) return;
    const min = this.opts.minBackoff ?? 250;
    const max = this.opts.maxBackoff ?? 10_000;
    const ceiling = Math.min(max, min * 2 ** Math.min(this.attempts, 10));
    const delay = Math.random() * ceiling; // full jitter avoids reconnect storms
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  private send(msg: Uint8Array): void {
    const ws = this.ws;
    if (ws && ws.readyState === OPEN) ws.send(msg);
  }

  private handleMessage(bytes: Uint8Array): void {
    const dec = decoding.createDecoder(bytes);
    const type = decoding.readVarUint(dec);
    switch (type) {
      case MessageType.Sync: {
        const reply = encoding.createEncoder();
        encoding.writeVarUint(reply, MessageType.Sync);
        const syncType = syncProtocol.readSyncMessage(dec, reply, this.doc, this);
        if (encoding.length(reply) > 1) this.send(encoding.toUint8Array(reply));
        if (syncType === syncProtocol.messageYjsSyncStep2 && !this.synced) {
          this.attempts = 0;
          this.setSynced(true);
        }
        break;
      }
      case MessageType.Awareness:
        awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), this);
        break;
      case MessageType.QueryAwareness:
        this.send(
          encodeAwareness(
            awarenessProtocol.encodeAwarenessUpdate(
              this.awareness,
              Array.from(this.awareness.getStates().keys()),
            ),
          ),
        );
        break;
      case MessageType.Role: {
        const role = decodeRole(dec);
        if (role) {
          this.role = role;
          this.emit('role', [role]);
        }
        break;
      }
      case MessageType.CommentsChanged:
        this.emit('comments', []);
        break;
      default:
        break;
    }
  }

  private onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    // Updates that came from the server must not be echoed back.
    if (origin === this) return;
    this.send(encodeUpdate(update));
  };

  private onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin === this) return;
    const changed = added.concat(updated, removed);
    this.send(encodeAwareness(awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)));
  };

  private setStatus(s: Status): void {
    if (this.status === s) return;
    this.status = s;
    this.emit('status', [s]);
  }

  private setSynced(v: boolean): void {
    if (this.synced === v) return;
    this.synced = v;
    this.emit('synced', [v]);
  }
}
