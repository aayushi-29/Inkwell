import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import { BusType, decodeBus, encodeBus, encodeUpdate, encodeSyncStep1, peekSyncType, SyncType, canWrite } from '@inkwell/protocol';
import { guardAwarenessUpdate } from '../../src/sync/awareness-guard.js';
import { hashPassword, verifyPassword, DUMMY_HASH } from '../../src/auth/password.js';
import { TokenService } from '../../src/auth/jwt.js';
import { Conn } from '../../src/sync/conn.js';
import { createMetrics } from '../../src/metrics.js';
import { LIMITS } from '@inkwell/protocol';

function awarenessUpdate(state: unknown, clientId = 7): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  const aw = new awarenessProtocol.Awareness(doc);
  aw.setLocalState(state as Record<string, unknown>);
  const u = awarenessProtocol.encodeAwarenessUpdate(aw, [clientId]);
  aw.destroy();
  return u;
}

function decode(update: Uint8Array) {
  const doc = new Y.Doc();
  const aw = new awarenessProtocol.Awareness(doc);
  awarenessProtocol.applyAwarenessUpdate(aw, update, null);
  return aw.getStates();
}

describe('awareness guard', () => {
  it('replaces a spoofed name and id with the authenticated identity', () => {
    const raw = awarenessUpdate({ user: { name: 'The CEO', id: 'someone-else', color: '#123456' }, cursor: { a: 1 } });
    const out = guardAwarenessUpdate(raw, { userId: 'u1', name: 'Bob' }, () => false)!;
    const st = decode(out.update).get(7) as { user: { name: string; id: string; color: string }; cursor: unknown };
    expect(st.user).toEqual({ id: 'u1', name: 'Bob', color: '#123456' });
    expect(st.cursor).toEqual({ a: 1 });
  });

  it('drops updates for a client id owned by another connection, and bad colours', () => {
    const raw = awarenessUpdate({ user: { color: 'javascript:alert(1)' } });
    expect(guardAwarenessUpdate(raw, { userId: 'u', name: 'n' }, () => true)).toBeNull();
    const out = guardAwarenessUpdate(raw, { userId: 'u', name: 'n' }, () => false)!;
    expect((decode(out.update).get(7) as { user: { color: string } }).user.color).toBe('#888888');
  });

  it('refuses oversized presence payloads', () => {
    const raw = awarenessUpdate({ blob: 'x'.repeat(20_000) });
    expect(guardAwarenessUpdate(raw, { userId: 'u', name: 'n' }, () => false)).toBeNull();
  });
});

describe('protocol', () => {
  it('round trips bus frames and recognises sync sub types', () => {
    const payload = new Uint8Array([1, 2, 3]);
    expect(decodeBus(encodeBus({ type: BusType.Awareness, origin: 'n1', payload }))).toEqual({ type: BusType.Awareness, origin: 'n1', payload });
    const doc = new Y.Doc();
    expect(peekSyncType(encodeSyncStep1(doc))).toBe(SyncType.Step1);
    expect(peekSyncType(encodeUpdate(new Uint8Array([0, 0])))).toBe(SyncType.Update);
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 1);
    expect(peekSyncType(encoding.toUint8Array(enc))).toBe(-1);
    expect(peekSyncType(new Uint8Array())).toBe(-1);
    expect(canWrite('viewer')).toBe(false);
    expect(canWrite('editor')).toBe(true);
  });
});

describe('auth', () => {
  it('hashes and verifies passwords with scrypt', async () => {
    const h = await hashPassword('correct horse');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse', h)).toBe(true);
    expect(await verifyPassword('wrong horse', h)).toBe(false);
    expect(await verifyPassword('anything', DUMMY_HASH)).toBe(false);
    expect(await verifyPassword('x', 'md5$abc')).toBe(false);
  });

  it('signs and verifies JWTs and rejects tampering', async () => {
    const t = new TokenService('s'.repeat(40));
    const token = await t.sign({ sub: 'u1', name: 'A', email: 'a@x.io', tv: 3 });
    const claims = await t.verify(token);
    expect(claims.sub).toBe('u1');
    expect(claims.tv).toBe(3);
    await expect(new TokenService('o'.repeat(40)).verify(token)).rejects.toThrow();
    await expect(t.verify(token.slice(0, -2) + 'xx')).rejects.toThrow();
  });
});

describe('connection limits', () => {
  it('token bucket allows the burst then refuses until it refills', () => {
    const ws = { readyState: 1, bufferedAmount: 0, send: () => {}, close: () => {} };
    const c = new Conn(ws as never, 'u', 'n', 'editor', createMetrics('t'));
    let allowed = 0;
    for (let i = 0; i < LIMITS.burstMessages + 50; i++) if (c.allow()) allowed++;
    expect(allowed).toBeGreaterThanOrEqual(LIMITS.burstMessages);
    expect(allowed).toBeLessThan(LIMITS.burstMessages + 50);
  });

  it('disconnects a slow consumer instead of buffering without limit', () => {
    let closed: number | null = null;
    const ws = { readyState: 1, bufferedAmount: LIMITS.maxSendBufferBytes + 1, send: () => {}, close: (code: number) => (closed = code) };
    const c = new Conn(ws as never, 'u', 'n', 'editor', createMetrics('t2'));
    c.send(new Uint8Array([1]));
    expect(closed).toBe(4408);
  });
});
