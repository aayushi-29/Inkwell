import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { CollabProvider, type WebSocketCtor, type WebSocketLike } from '../src/index.js';

/** A socket that never talks to a network: tests drive it by hand. */
class FakeSocket implements WebSocketLike {
  static last: FakeSocket | null = null;
  binaryType = 'arraybuffer';
  readyState = 0;
  sent: Uint8Array[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close() {
    this.closed = true; // like an offline browser: the close never completes, onclose never fires
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function make(getTicket: () => Promise<string> = async () => 't') {
  const doc = new Y.Doc();
  const provider = new CollabProvider({
    url: 'ws://x/ws',
    docId: 'd1',
    doc,
    getTicket,
    WebSocket: FakeSocket as unknown as WebSocketCtor,
    minBackoff: 1,
    maxBackoff: 5,
  });
  return { doc, provider };
}

describe('CollabProvider', () => {
  it('connects with a ticket and sends sync step 1 on open', async () => {
    const { provider } = make();
    expect(provider.status).toBe('connecting');
    await tick();
    const ws = FakeSocket.last!;
    expect(ws.url).toBe('ws://x/ws/d1?ticket=t');
    ws.open();
    expect(provider.status).toBe('connected');
    expect(ws.sent.length).toBeGreaterThan(0);
    provider.destroy();
  });

  it('reports disconnected at once on disconnect, even if the socket never finishes closing', async () => {
    const { provider } = make();
    await tick();
    const ws = FakeSocket.last!;
    ws.open();
    const seen: string[] = [];
    provider.on('status', (s) => seen.push(s));
    provider.disconnect();
    expect(provider.status).toBe('disconnected');
    expect(provider.synced).toBe(false);
    expect(ws.closed).toBe(true);
    expect(seen).toEqual(['disconnected']);
    // A late close event from the old socket changes nothing and schedules no reconnect.
    ws.onclose?.({ code: 1006, reason: '' });
    await new Promise((r) => setTimeout(r, 20));
    expect(FakeSocket.last).toBe(ws);
    provider.destroy();
  });

  it('takes our cursor down while offline and puts it back, and sends it, on reconnect', async () => {
    const { provider } = make();
    await tick();
    FakeSocket.last!.open();
    provider.awareness.setLocalState({ user: { name: 'Ben', color: '#123456' }, cursor: { anchor: 3, head: 3 } });
    provider.disconnect();
    expect(provider.awareness.getLocalState()).toBeNull();
    void provider.connect();
    expect(provider.awareness.getLocalState()).toEqual({ user: { name: 'Ben', color: '#123456' }, cursor: { anchor: 3, head: 3 } });
    await tick();
    const ws = FakeSocket.last!;
    ws.open();
    expect(ws.sent.length).toBe(2); // sync step 1, then our presence
    provider.destroy();
  });

  it('a refused ticket (401, 403, 404) is final, other errors are retried', async () => {
    let calls = 0;
    const { provider } = make(async () => {
      calls++;
      throw Object.assign(new Error('boom'), { status: 503, fatal: false });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBeGreaterThan(1);
    provider.destroy();

    const fatal: number[] = [];
    const p2 = make(async () => {
      throw Object.assign(new Error('gone'), { status: 404, fatal: true });
    }).provider;
    p2.on('fatal', (code) => fatal.push(code));
    await tick();
    await tick();
    expect(fatal).toEqual([4404]);
    p2.destroy();
  });
});
