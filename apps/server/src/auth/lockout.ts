import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';

/**
 * Per account lockout after repeated failed sign ins, independent of the
 * caller's IP (the per-IP limit alone does not stop a botnet guessing one
 * password). Counts unknown emails the same way as real ones, so the lockout
 * itself does not reveal which emails have accounts. Keys hold a hash of the
 * email, not the email.
 */
export class LoginLockout {
  constructor(
    private readonly redis: Redis,
    private readonly maxFails: number,
    private readonly lockSeconds: number,
  ) {}

  private key(kind: 'fail' | 'lock', email: string): string {
    return `login:${kind}:${createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 32)}`;
  }

  /** Seconds until the account unlocks, or 0 if it is not locked. */
  async lockedFor(email: string): Promise<number> {
    const ttl = await this.redis.ttl(this.key('lock', email));
    return ttl > 0 ? ttl : 0;
  }

  /** Record a failure; returns true if this failure locked the account. */
  async fail(email: string): Promise<boolean> {
    const k = this.key('fail', email);
    const n = await this.redis.multi().incr(k).expire(k, this.lockSeconds, 'NX').exec();
    const count = Number(n?.[0]?.[1] ?? 0);
    if (count >= this.maxFails) {
      await this.redis.multi().set(this.key('lock', email), '1', 'EX', this.lockSeconds).del(k).exec();
      return true;
    }
    return false;
  }

  async succeed(email: string): Promise<void> {
    await this.redis.del(this.key('fail', email));
  }

  /** Admin unlock. */
  async clear(email: string): Promise<void> {
    await this.redis.del(this.key('fail', email), this.key('lock', email));
  }
}
