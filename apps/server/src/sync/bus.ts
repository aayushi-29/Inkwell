import type { Redis } from 'ioredis';
import { BusType, decodeBus, encodeBus, type BusMessage, type Role } from '@inkwell/protocol';
import type { Logger } from '../logger.js';
import type { Metrics } from '../metrics.js';

export type ControlEvent =
  | { kind: 'role'; docId: string; userId: string; role: Role | null }
  | { kind: 'deleted'; docId: string }
  /** Comments on the document changed: tell its open editors to fetch them again. */
  | { kind: 'comments'; docId: string }
  /** The user was suspended, demoted or signed out everywhere: drop their sockets. */
  | { kind: 'user'; userId: string };

const CONTROL = 'inkwell:control';
const docChannel = (docId: string) => `doc:${docId}`;

/**
 * Redis pub/sub between sync servers.
 *
 * - `doc:<id>` carries binary Yjs updates, awareness and catch up requests for
 *   one document. A server subscribes only while it holds the document.
 * - `inkwell:control` carries JSON permission events that every server needs.
 *
 * Pub/sub is fire and forget. A lost message is repaired by the next Yjs
 * handshake between a client and its server, so correctness does not depend on
 * Redis delivering everything.
 */
export class Bus {
  private readonly handlers = new Map<string, (m: BusMessage) => void>();
  private controlHandler: ((e: ControlEvent) => void) | null = null;

  constructor(
    private readonly pub: Redis,
    private readonly sub: Redis,
    readonly nodeId: string,
    private readonly log: Logger,
    private readonly metrics: Metrics,
  ) {
    sub.on('messageBuffer', (channelBuf: Buffer, message: Buffer) => {
      const channel = channelBuf.toString();
      if (channel === CONTROL) {
        try {
          this.controlHandler?.(JSON.parse(message.toString()) as ControlEvent);
        } catch (e) {
          this.log.warn({ err: e }, 'bad control message');
        }
        return;
      }
      const h = this.handlers.get(channel);
      if (!h) return;
      let msg: BusMessage;
      try {
        msg = decodeBus(new Uint8Array(message.buffer, message.byteOffset, message.byteLength));
      } catch (e) {
        this.log.warn({ err: e, channel }, 'bad bus message');
        return;
      }
      if (msg.origin === this.nodeId) return; // our own echo
      this.metrics.busIn.inc({ type: String(msg.type) });
      h(msg);
    });
  }

  async start(onControl: (e: ControlEvent) => void): Promise<void> {
    this.controlHandler = onControl;
    await this.sub.subscribe(CONTROL);
  }

  async subscribeDoc(docId: string, handler: (m: BusMessage) => void): Promise<void> {
    this.handlers.set(docChannel(docId), handler);
    await this.sub.subscribe(docChannel(docId));
  }

  async unsubscribeDoc(docId: string): Promise<void> {
    this.handlers.delete(docChannel(docId));
    await this.sub.unsubscribe(docChannel(docId)).catch(() => {});
  }

  publishDoc(docId: string, type: BusType, payload: Uint8Array): void {
    const end = this.metrics.publishSeconds.startTimer();
    this.pub
      .publish(docChannel(docId), Buffer.from(encodeBus({ type, origin: this.nodeId, payload })))
      .then(() => end())
      .catch((e: unknown) => this.log.warn({ err: e, docId }, 'redis publish failed'));
  }

  async publishControl(e: ControlEvent): Promise<void> {
    await this.pub.publish(CONTROL, JSON.stringify(e));
  }
}

export { BusType };
