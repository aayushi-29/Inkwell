/**
 * Load test: many documents, many concurrent editors per document, each typing
 * at a steady rate through the real client provider.
 *
 * Measures end to end propagation latency (one client's keystroke appearing
 * in every other client of the same document), throughput, reconnects, and
 * finally checks that every replica of every document converged and matches
 * what the server returns.
 *
 *   npx tsx tools/loadtest/src/loadtest.ts --base http://localhost:8080 \
 *     --docs 100 --clients 10 --rate 2 --duration 60
 *
 *   # Force every edit across servers (worst case, all fan out via Redis):
 *   ... --targets ws://localhost:4001/ws,ws://localhost:4002/ws,ws://localhost:4003/ws
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { CollabProvider, type WebSocketCtor } from '@inkwell/client';
import { fragmentToText, typeInto } from '@inkwell/protocol/text';

const { values: a } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://localhost:8080' },
    targets: { type: 'string' },
    docs: { type: 'string', default: '20' },
    clients: { type: 'string', default: '5' },
    rate: { type: 'string', default: '2' },
    duration: { type: 'string', default: '30' },
    users: { type: 'string', default: '10' },
    out: { type: 'string' },
    settle: { type: 'string', default: '60' },
  },
});
const BASE = a.base!;
const DOCS = Number(a.docs);
const CLIENTS = Number(a.clients);
const RATE = Number(a.rate);
const DURATION = Number(a.duration) * 1000;
const SETTLE = Number(a.settle) * 1000;
const USERS = Number(a.users);
const TARGETS = a.targets?.split(',') ?? [BASE.replace(/^http/, 'ws') + '/ws'];

// Setup calls (sign up, create, share) are retried on gateway errors so a
// rolling restart during setup does not abort the run. Sharing is an upsert,
// so a retry is safe; a retried create at worst leaves an unused document.
async function post<T>(path: string, body: unknown, token?: string, attempt = 0): Promise<T> {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  if ([502, 503, 504].includes(r.status) && attempt < 5) {
    await new Promise((res) => setTimeout(res, 300 * 2 ** attempt));
    return post<T>(path, body, token, attempt + 1);
  }
  if (!r.ok) throw new Error(`${path} ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
}

interface Client {
  doc: Y.Doc;
  provider: CollabProvider;
  docIdx: number;
  index: number;
}

const latencies: number[] = [];
let sent = 0;
let received = 0;
let reconnects = 0;
let fatal = 0;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

async function main() {
  console.log(`setup: ${DOCS} docs x ${CLIENTS} clients, ${RATE} edits/s each, ${DURATION / 1000}s, targets=${TARGETS.length}`);
  const users = await Promise.all(
    Array.from({ length: USERS }, (_, i) =>
      post<{ token: string; user: { id: string; email: string } }>('/api/auth/signup', {
        email: `load-${i}-${randomUUID().slice(0, 8)}@example.com`,
        name: `Load ${i}`,
        password: 'load-test-password',
      }),
    ),
  );
  const owner = users[0]!;
  const docIds: string[] = [];
  for (let d = 0; d < DOCS; d++) {
    const { id } = await post<{ id: string }>('/api/docs', { title: `load ${d}` }, owner.token);
    for (const u of users.slice(1)) await post(`/api/docs/${id}/members`, { email: u.user.email, role: 'editor' }, owner.token);
    docIds.push(id);
  }

  const clients: Client[] = [];
  const connectStart = Date.now();
  const connectTimes: number[] = [];
  let n = 0;
  for (let d = 0; d < DOCS; d++) {
    for (let c = 0; c < CLIENTS; c++) {
      const u = users[(d * CLIENTS + c) % users.length]!;
      const target = TARGETS[n++ % TARGETS.length]!;
      const doc = new Y.Doc();
      const docId = docIds[d]!;
      const t0 = Date.now();
      const provider = new CollabProvider({
        url: target,
        docId,
        doc,
        getTicket: async () => (await post<{ ticket: string }>('/api/ws-ticket', { docId }, u.token)).ticket,
        WebSocket: WebSocket as unknown as WebSocketCtor,
        minBackoff: 100,
        maxBackoff: 2000,
      });
      let first = true;
      provider.on('synced', (s) => {
        if (s && first) {
          first = false;
          connectTimes.push(Date.now() - t0);
        } else if (s) reconnects++;
      });
      provider.on('fatal', () => fatal++);
      // Latency probe: every client writes its send time into a shared map.
      doc.getMap<number>('bench').observe((ev) => {
        if (ev.transaction.origin !== provider) return; // only remote changes
        const now = Date.now();
        for (const key of ev.keysChanged) {
          const ts = ev.target.get(key);
          if (typeof ts === 'number') {
            latencies.push(now - ts);
            received++;
          }
        }
      });
      clients.push({ doc, provider, docIdx: d, index: c });
      // Ramp up gently so the test measures steady state, not a thundering herd.
      if (clients.length % 50 === 0) await new Promise((r) => setTimeout(r, 50));
    }
  }
  const deadline = Date.now() + 60_000;
  while (clients.some((c) => !c.provider.synced)) {
    if (Date.now() > deadline) throw new Error('clients did not connect in 60s');
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log(`connected ${clients.length} clients in ${Date.now() - connectStart} ms`);

  // One paragraph per client, created once, so each client types in its own line.
  for (let d = 0; d < DOCS; d++) {
    const first = clients.find((c) => c.docIdx === d)!;
    first.doc.transact(() => {
      const frag = first.doc.getXmlFragment('default');
      for (let i = 0; i < CLIENTS; i++) {
        const p = new Y.XmlElement('paragraph');
        p.insert(0, [new Y.XmlText('')]);
        frag.insert(frag.length, [p]);
      }
    });
  }
  while (clients.some((c) => c.doc.getXmlFragment('default').length < CLIENTS)) {
    await new Promise((r) => setTimeout(r, 50));
  }

  // Every client types into its own paragraph and stamps the probe.
  const startedAt = Date.now();
  const timers = clients.map((cl) => {
    const key = String(cl.doc.clientID);
    const interval = 1000 / RATE;
    return setInterval(
      () => {
        cl.doc.transact(() => {
          typeInto(cl.doc, cl.index, 0, 'x');
          cl.doc.getMap<number>('bench').set(key, Date.now());
        });
        sent++;
      },
      interval * (0.9 + Math.random() * 0.2),
    );
  });
  const progress = setInterval(() => {
    const s = (Date.now() - startedAt) / 1000;
    console.log(`t=${s.toFixed(0)}s sent=${sent} (${(sent / s).toFixed(0)}/s) deliveries=${received} (${(received / s).toFixed(0)}/s)`);
  }, 10_000);
  await new Promise((r) => setTimeout(r, DURATION));
  timers.forEach(clearInterval);
  clearInterval(progress);
  const elapsed = (Date.now() - startedAt) / 1000;

  // Let everything settle, then check convergence per document. Clients that
  // were cut off by a server restart may still be in reconnect backoff, so
  // wait (up to SETTLE seconds) until every client is connected and synced and
  // every replica matches the server. Report how long that took.
  const settleStart = Date.now();
  let diverged: number;
  let serverMismatch: number;
  let notConnected: number;
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    notConnected = clients.filter((c) => !c.provider.synced).length;
    diverged = 0;
    serverMismatch = 0;
    if (notConnected === 0) {
      for (let d = 0; d < DOCS; d++) {
        const group = clients.filter((c) => c.docIdx === d);
        const texts = group.map((c) => fragmentToText(c.doc.getXmlFragment('default')));
        if (new Set(texts).size !== 1) diverged++;
        const r = await fetch(`${BASE}/api/docs/${docIds[d]}/export.txt`, { headers: { authorization: `Bearer ${owner.token}` } });
        if ((await r.text()) !== texts[0]) serverMismatch++;
      }
      if (diverged === 0 && serverMismatch === 0) break;
    }
    if (Date.now() - settleStart > SETTLE) {
      if (notConnected > 0) diverged = serverMismatch = -1; // could not check
      break;
    }
  }
  const settleMs = Date.now() - settleStart;
  clients.forEach((c) => c.provider.destroy());

  latencies.sort((x, y) => x - y);
  connectTimes.sort((x, y) => x - y);
  const expected = sent * (CLIENTS - 1);
  const summary = {
    docs: DOCS,
    clientsPerDoc: CLIENTS,
    connections: clients.length,
    targets: TARGETS.length,
    ratePerClient: RATE,
    durationSec: elapsed,
    editsSent: sent,
    editsPerSec: Math.round(sent / elapsed),
    deliveries: received,
    deliveriesPerSec: Math.round(received / elapsed),
    // Map keys overwrite, so a fast sender may coalesce probes: deliveries <= expected.
    deliveryRatio: Number((received / expected).toFixed(3)),
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: latencies.at(-1),
      /** How many deliveries took longer than these, to tell one outlier from a pattern. */
      over500: latencies.filter((l) => l > 500).length,
      over1000: latencies.filter((l) => l > 1000).length,
    },
    connectMs: { p50: percentile(connectTimes, 50), p99: percentile(connectTimes, 99) },
    reconnects,
    fatal,
    settleMs,
    clientsNotReconnected: notConnected,
    docsDiverged: diverged,
    docsDifferentFromServer: serverMismatch,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (a.out) writeFileSync(a.out, JSON.stringify(summary, null, 2));
  process.exit(diverged !== 0 || serverMismatch !== 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
