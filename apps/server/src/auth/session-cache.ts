import type { AuthState, Repo } from '../repo.js';
import type { Metrics } from '../metrics.js';

/**
 * A few seconds of memory for "is this account still allowed in?".
 *
 * Every API request and WebSocket upgrade checks the account's token version
 * and suspended flag. Without a cache that is one Postgres query per request,
 * and when a server restarts, hundreds of editors reconnect at once and queue
 * on the connection pool. With it, a reconnect storm costs one query per user.
 *
 * Revocation stays immediate: suspend, sign out everywhere and role changes
 * publish a `user` message on Redis, and every server drops that user's entry
 * (and closes their sockets) when it arrives. The TTL only bounds how stale an
 * entry can be if that message were lost.
 *
 * Concurrent misses for the same user share one query.
 */
export class SessionCache {
  private readonly entries = new Map<string, { state: AuthState | null; expires: number }>();
  private readonly inflight = new Map<string, Promise<AuthState | null>>();
  /** Bumped on every forget, so a query that started before it is not cached. */
  private readonly generation = new Map<string, number>();

  constructor(
    private readonly repo: Pick<Repo, 'authState'>,
    private readonly ttlMs: number,
    private readonly metrics?: Pick<Metrics, 'sessionCache'>,
    private readonly maxEntries = 50_000,
  ) {}

  async get(userId: string): Promise<AuthState | null> {
    if (this.ttlMs <= 0) return this.repo.authState(userId);
    const hit = this.entries.get(userId);
    if (hit && hit.expires > Date.now()) {
      this.metrics?.sessionCache.inc({ result: 'hit' });
      return hit.state;
    }
    const pending = this.inflight.get(userId);
    if (pending) {
      this.metrics?.sessionCache.inc({ result: 'shared' });
      return pending;
    }
    this.metrics?.sessionCache.inc({ result: 'miss' });
    const gen = this.generation.get(userId) ?? 0;
    const p = this.repo
      .authState(userId)
      .then((state) => {
        // Don't cache an answer that a revocation overtook while it was in flight.
        if ((this.generation.get(userId) ?? 0) === gen) {
          if (this.entries.size >= this.maxEntries) this.entries.clear();
          this.entries.set(userId, { state, expires: Date.now() + this.ttlMs });
        }
        return state;
      })
      .finally(() => {
        if (this.inflight.get(userId) === p) this.inflight.delete(userId);
      });
    this.inflight.set(userId, p);
    return p;
  }

  /** Called for every `user` control message, and locally right after a revocation. */
  forget(userId: string): void {
    this.entries.delete(userId);
    this.inflight.delete(userId);
    this.generation.set(userId, (this.generation.get(userId) ?? 0) + 1);
    if (this.generation.size > this.maxEntries) this.generation.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
