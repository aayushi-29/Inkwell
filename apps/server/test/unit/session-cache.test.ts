import { describe, expect, it } from 'vitest';
import { SessionCache } from '../../src/auth/session-cache.js';
import type { AuthState } from '../../src/repo.js';

const state = (tv: number): AuthState =>
  ({ id: 'u1', email: 'a@example.com', name: 'A', system_role: 'member', token_version: tv, disabled_at: null }) as AuthState;

function fakeRepo() {
  let tv = 0;
  let calls = 0;
  let gate: Promise<void> = Promise.resolve();
  return {
    repo: {
      authState: async () => {
        calls++;
        const seen = tv;
        await gate;
        return state(seen);
      },
    },
    bump: () => tv++,
    calls: () => calls,
    hold: () => {
      let release!: () => void;
      gate = new Promise((r) => (release = r));
      return () => release();
    },
  };
}

describe('session cache', () => {
  it('answers repeat checks from memory until the TTL ends', async () => {
    const f = fakeRepo();
    const c = new SessionCache(f.repo, 60_000);
    await c.get('u1');
    await c.get('u1');
    await c.get('u1');
    expect(f.calls()).toBe(1);
  });

  it('collapses a burst of concurrent checks into one query', async () => {
    const f = fakeRepo();
    const c = new SessionCache(f.repo, 60_000);
    const release = f.hold();
    const all = Promise.all(Array.from({ length: 200 }, () => c.get('u1')));
    release();
    await all;
    expect(f.calls()).toBe(1);
  });

  it('forget makes the next check go to the database', async () => {
    const f = fakeRepo();
    const c = new SessionCache(f.repo, 60_000);
    expect((await c.get('u1'))!.token_version).toBe(0);
    f.bump();
    c.forget('u1');
    expect((await c.get('u1'))!.token_version).toBe(1);
  });

  it('does not cache an answer that a revocation overtook while it was in flight', async () => {
    const f = fakeRepo();
    const c = new SessionCache(f.repo, 60_000);
    const release = f.hold();
    const stale = c.get('u1'); // reads version 0, then waits
    f.bump();
    c.forget('u1');
    release();
    expect((await stale)!.token_version).toBe(0);
    // The stale answer was not kept: the next check reads version 1.
    expect((await c.get('u1'))!.token_version).toBe(1);
  });

  it('TTL 0 turns the cache off', async () => {
    const f = fakeRepo();
    const c = new SessionCache(f.repo, 0);
    await c.get('u1');
    await c.get('u1');
    expect(f.calls()).toBe(2);
  });
});
