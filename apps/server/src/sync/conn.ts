import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import {
  CloseCode,
  LIMITS,
  MessageType,
  SyncType,
  canWrite,
  encodeAwareness,
  encodeRole,
  encodeSyncStep1,
  peekSyncType,
  syncProtocol,
  type Role,
} from '@inkwell/protocol';
import { guardAwarenessUpdate } from './awareness-guard.js';
import type { DocManager, SharedDoc } from './docs.js';
import type { TicketStore } from '../auth/tickets.js';
import type { Repo } from '../repo.js';
import type { SessionCache } from '../auth/session-cache.js';
import type { Logger } from '../logger.js';
import type { Metrics } from '../metrics.js';

/** One browser tab connected to one document. */
export class Conn {
  sd: SharedDoc | null = null;
  alive = true;
  private tokens: number = LIMITS.burstMessages;
  private lastRefill = Date.now();
  private closed = false;

  constructor(
    readonly ws: WebSocket,
    readonly userId: string,
    readonly name: string,
    public role: Role,
    private readonly metrics: Metrics,
  ) {}

  send(msg: Uint8Array): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
    // Backpressure: a client that cannot keep up is disconnected instead of
    // letting its buffer grow without limit. It will reconnect and resync.
    if (this.ws.bufferedAmount > LIMITS.maxSendBufferBytes) {
      this.kick(CloseCode.SlowConsumer, 'too slow');
      return;
    }
    this.ws.send(msg);
    this.metrics.messagesOut.inc();
    this.metrics.bytesOut.inc(msg.byteLength);
  }

  /** Token bucket: 200 messages per second, bursts up to 400. */
  allow(): boolean {
    const now = Date.now();
    this.tokens = Math.min(
      LIMITS.burstMessages,
      this.tokens + ((now - this.lastRefill) / 1000) * LIMITS.maxMessagesPerSecond,
    );
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  kick(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.metrics.kicks.inc({ reason });
    this.ws.close(code, reason);
  }
}

export interface SyncServerDeps {
  docs: DocManager;
  tickets: TicketStore;
  repo: Repo;
  sessions: SessionCache;
  log: Logger;
  metrics: Metrics;
  pingIntervalMs: number;
  /** Browser origins allowed to connect; requests without Origin (non-browsers) are allowed. */
  allowedOrigins: string[];
}

/** Accepts WebSocket upgrades on /ws/:docId and runs the sync protocol. */
export class SyncServer {
  readonly wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxMessageBytes, perMessageDeflate: false });
  readonly conns = new Set<Conn>();
  draining = false;
  private pinger: ReturnType<typeof setInterval>;

  constructor(private readonly d: SyncServerDeps) {
    this.pinger = setInterval(() => {
      for (const c of this.conns) {
        if (!c.alive) {
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        c.ws.ping();
      }
    }, d.pingIntervalMs);
  }

  /** Authenticate before upgrading so unauthenticated sockets cost nothing. */
  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const reject = (status: number, text: string) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const url = new URL(req.url ?? '/', 'http://localhost');
    const m = /^\/ws\/([0-9a-fA-F-]{36})$/.exec(url.pathname);
    if (!m) return reject(404, 'Not Found');
    if (this.draining) return reject(503, 'Service Unavailable');
    // Cross-site WebSocket hijacking guard: a page on another site cannot
    // open a socket here, even before we look at the ticket.
    const origin = req.headers.origin;
    if (origin && !this.d.allowedOrigins.includes(origin)) {
      this.d.metrics.rejectedUpgrades.inc({ reason: 'origin' });
      return reject(403, 'Forbidden');
    }
    const docId = m[1]!.toLowerCase();
    const ticket = await this.d.tickets.redeem(url.searchParams.get('ticket') ?? '');
    if (!ticket || ticket.docId !== docId) {
      this.d.metrics.rejectedUpgrades.inc({ reason: 'ticket' });
      return reject(401, 'Unauthorized');
    }
    // The account may have been suspended since the ticket was issued.
    const st = await this.d.sessions.get(ticket.userId);
    if (!st || st.disabled_at) {
      this.d.metrics.rejectedUpgrades.inc({ reason: 'suspended' });
      return reject(401, 'Unauthorized');
    }
    // Check the role now, not when the ticket was issued: it may have changed.
    const role = await this.d.repo.roleOf(docId, ticket.userId);
    if (!role) {
      this.d.metrics.rejectedUpgrades.inc({ reason: 'role' });
      return reject(403, 'Forbidden');
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      void this.onConnection(ws, docId, ticket.userId, ticket.name, role);
    });
  }

  private async onConnection(ws: WebSocket, docId: string, userId: string, name: string, role: Role): Promise<void> {
    const { docs, log, metrics } = this.d;
    const conn = new Conn(ws, userId, name, role, metrics);
    this.conns.add(conn);
    metrics.connections.set(this.conns.size);

    // Messages can arrive while the document loads; queue them.
    const early: Uint8Array[] = [];
    ws.on('message', (data: RawData) => {
      const bytes = toBytes(data);
      if (!conn.sd) early.push(bytes);
      else this.onMessage(conn, bytes);
    });
    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('close', () => {
      this.conns.delete(conn);
      metrics.connections.set(this.conns.size);
      if (conn.sd) {
        conn.sd.removeConn(conn);
        docs.release(conn.sd);
      }
    });
    ws.on('error', (e) => log.debug({ err: e }, 'ws error'));

    let sd: SharedDoc;
    try {
      sd = await docs.acquire(docId);
    } catch (e) {
      log.error({ err: e, docId }, 'could not load document');
      ws.close(CloseCode.ServiceRestart, 'load failed');
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) {
      docs.release(sd);
      return;
    }
    conn.sd = sd;
    sd.addConn(conn);

    conn.send(encodeRole(role));
    conn.send(encodeSyncStep1(sd.doc));
    const states = sd.awareness.getStates();
    if (states.size > 0) {
      conn.send(encodeAwareness(awarenessProtocol.encodeAwarenessUpdate(sd.awareness, Array.from(states.keys()))));
    }
    for (const b of early) this.onMessage(conn, b);
  }

  private onMessage(conn: Conn, bytes: Uint8Array): void {
    const { metrics } = this.d;
    const sd = conn.sd!;
    metrics.bytesIn.inc(bytes.byteLength);
    if (!conn.allow()) {
      conn.kick(CloseCode.RateLimited, 'rate limited');
      return;
    }
    try {
      const dec = decoding.createDecoder(bytes);
      const type = decoding.readVarUint(dec);
      metrics.messagesIn.inc({ type: String(type) });
      switch (type) {
        case MessageType.Sync: {
          const sub = peekSyncType(bytes);
          // Enforced here, not in the UI: a modified client still cannot write.
          if (sub !== SyncType.Step1 && !canWrite(conn.role)) {
            if (sub === SyncType.Update) metrics.droppedViewerWrites.inc();
            return;
          }
          const end = metrics.applySeconds.startTimer();
          const reply = encoding.createEncoder();
          encoding.writeVarUint(reply, MessageType.Sync);
          syncProtocol.readSyncMessage(dec, reply, sd.doc, conn);
          end();
          if (encoding.length(reply) > 1) conn.send(encoding.toUint8Array(reply));
          break;
        }
        case MessageType.Awareness: {
          const raw = decoding.readVarUint8Array(dec);
          const guarded = guardAwarenessUpdate(
            raw,
            { userId: conn.userId, name: conn.name },
            (id) => sd.isOwnedByOther(conn, id),
            (id) => (sd.awareness.states.has(id) ? 0 : (sd.awareness.meta.get(id)?.clock ?? -1) + 1),
          );
          if (!guarded) return;
          sd.claimAwareness(conn, guarded.clientIds, guarded.clocks);
          awarenessProtocol.applyAwarenessUpdate(sd.awareness, guarded.update, conn);
          // Tell the sender the clock we used, so its next update counts too.
          if (guarded.bumped.length)
            conn.send(encodeAwareness(awarenessProtocol.encodeAwarenessUpdate(sd.awareness, guarded.bumped)));
          break;
        }
        case MessageType.QueryAwareness:
          conn.send(
            encodeAwareness(
              awarenessProtocol.encodeAwarenessUpdate(sd.awareness, Array.from(sd.awareness.getStates().keys())),
            ),
          );
          break;
        default:
          break;
      }
    } catch (e) {
      this.d.log.warn({ err: e, docId: sd.id, userId: conn.userId }, 'bad message, closing');
      conn.kick(1003, 'bad message');
    }
  }

  /** Stop accepting, then ask every client to reconnect elsewhere. */
  /** Drop every socket of one user on this server (suspension, sign out everywhere). */
  closeUser(userId: string): number {
    let n = 0;
    for (const c of this.conns) {
      if (c.userId === userId) {
        c.kick(CloseCode.Unauthorized, 'signed out');
        n++;
      }
    }
    return n;
  }

  closeAll(code: number, reason: string): void {
    this.draining = true;
    clearInterval(this.pinger);
    for (const c of this.conns) c.kick(code, reason);
  }

  stop(): void {
    clearInterval(this.pinger);
    this.wss.close();
  }
}

function toBytes(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data);
}
