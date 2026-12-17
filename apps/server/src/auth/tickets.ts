import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';

export interface Ticket {
  userId: string;
  name: string;
  docId: string;
}

const TTL_SECONDS = 30;

/**
 * Single use WebSocket tickets. Browsers cannot send an Authorization header
 * on a WebSocket, and a long lived JWT in a URL ends up in proxy logs, so the
 * client trades its JWT for a ticket that works once, for one document, for 30s.
 */
export class TicketStore {
  constructor(private readonly redis: Redis) {}

  async issue(t: Ticket): Promise<string> {
    const id = randomBytes(24).toString('base64url');
    await this.redis.set(`ticket:${id}`, JSON.stringify(t), 'EX', TTL_SECONDS);
    return id;
  }

  /** Atomically read and delete, so a ticket can be used only once. */
  async redeem(id: string): Promise<Ticket | null> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(id)) return null;
    const raw = await this.redis.getdel(`ticket:${id}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Ticket;
    } catch {
      return null;
    }
  }
}
