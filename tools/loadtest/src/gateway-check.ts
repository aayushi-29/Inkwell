/**
 * Checks the gateway (load balancer) against a running Compose stack started
 * with its DEFAULT limits (plain `docker compose up`, not loadtest.env):
 *
 *   1. Documents spread over all servers, and every editor of one document
 *      lands on the same server (consistent hashing on the document id).
 *   2. Open WebSockets per IP are capped (429 past the cap).
 *   3. A sign-in flood is cut off by the gateway (429) before the servers.
 *   4. A client cannot dodge the servers' per-IP sign-in limit by sending a
 *      fake X-Forwarded-For, either through the gateway or straight to a server.
 *   5. /metrics and /healthz are not reachable through the gateway.
 *
 *   npx tsx tools/loadtest/src/gateway-check.ts --out results/gateway-check.json
 *
 * Takes about two and a half minutes: the servers' sign-in limit is a
 * 60 second window, so the check waits for a fresh window twice.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import WebSocket from 'ws';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1]!);
const BASE = args.get('base') ?? 'http://localhost:8080';
const NODES = (args.get('nodes') ?? 'http://localhost:4001,http://localhost:4002,http://localhost:4003').split(',');
const ORIGIN = args.get('origin') ?? 'http://localhost:8080';
const DOCS = Number(args.get('docs') ?? 30);
const WS_CAP = Number(args.get('ws-cap') ?? 50);
const SERVER_AUTH_LIMIT = Number(args.get('server-auth-limit') ?? 20);
const OUT = args.get('out');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

interface Res {
  status: number;
  json: boolean;
  body: unknown;
}
async function call(url: string, opts: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  const r = await fetch(url, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const json = r.headers.get('content-type')?.includes('json') ?? false;
  const text = await r.text();
  return { status: r.status, json, body: json ? JSON.parse(text) : text };
}

/** Retries the gateway's own 429 (HTML) a few times; anything else is returned. */
async function callPatiently(url: string, opts: Parameters<typeof call>[1]): Promise<Res & { gateway429: number }> {
  let gateway429 = 0;
  for (;;) {
    const r = await call(url, opts);
    if (r.status === 429 && !r.json && gateway429 < 20) {
      gateway429++;
      await sleep(250);
      continue;
    }
    return { ...r, gateway429 };
  }
}

async function metric(node: string, name: string): Promise<number> {
  const text = String((await call(`${node}/metrics`)).body);
  // e.g. inkwell_docs_in_memory{node="sync1"} 12
  const line = text.split('\n').find((l) => l.startsWith(`${name} `) || l.startsWith(`${name}{`));
  return line ? Number(line.slice(line.lastIndexOf(' ') + 1)) : 0;
}

/** Opens one socket through the gateway, paced under its new-connection rate so only the open-socket cap is tested. */
async function openWs(docId: string, ticket: string): Promise<{ ok: boolean; status: number; ws?: WebSocket }> {
  await sleep(120);
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws/${docId}?ticket=${ticket}`, { headers: { origin: ORIGIN } });
  return new Promise((resolve) => {
    ws.on('open', () => resolve({ ok: true, status: 101, ws }));
    ws.on('unexpected-response', (_req, res) => resolve({ ok: false, status: res.statusCode ?? 0 }));
    ws.on('error', () => resolve({ ok: false, status: 0 }));
  });
}

async function waitForFreshWindow(label: string) {
  log(`waiting 62s for a fresh sign-in rate-limit window (${label})`);
  await sleep(62_000);
}

/** Sign-in attempts at a pace the gateway allows, each with a random fake X-Forwarded-For. */
async function spoofRun(url: string, max: number) {
  let firstServer429: number | null = null;
  let gateway429 = 0;
  for (let i = 1; i <= max; i++) {
    const fake = `${1 + Math.floor(Math.random() * 222)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${1 + Math.floor(Math.random() * 254)}`;
    const r = await call(`${url}/api/auth/login`, {
      body: { email: `nobody-${randomUUID().slice(0, 8)}@example.com`, password: 'x'.repeat(12) },
      headers: { 'x-forwarded-for': fake },
    });
    if (r.status === 429 && !r.json) gateway429++;
    if (r.status === 429 && r.json) {
      firstServer429 = i;
      break;
    }
    await sleep(250); // 4/s, under the gateway's 5/s
  }
  return { attempts_until_server_429: firstServer429, gateway_429s: gateway429 };
}

async function main() {
  const result: Record<string, unknown> = { at: new Date().toISOString(), base: BASE, nodes: NODES };
  const checks: { name: string; pass: boolean; detail: string }[] = [];

  // ---- setup (straight to one server: one sign-up, documents) --------------
  const email = `gw-${randomUUID().slice(0, 8)}@example.com`;
  const su = await call(`${NODES[0]}/api/auth/signup`, { body: { email, name: 'Gateway check', password: 'correct horse battery' } });
  if (su.status !== 201) throw new Error(`signup failed ${su.status} ${JSON.stringify(su.body)}`);
  const token = (su.body as { token: string }).token;
  const docs: string[] = [];
  for (let i = 0; i < DOCS; i++) docs.push(((await call(`${NODES[0]}/api/docs`, { body: { title: `gw ${i}` }, token })).body as { id: string }).id);

  const before = await Promise.all(NODES.map((n) => metric(n, 'inkwell_docs_in_memory')));
  const connBefore = await Promise.all(NODES.map((n) => metric(n, 'inkwell_ws_connections')));

  // ---- 1. spread and stickiness --------------------------------------------
  const sockets: WebSocket[] = [];
  let api429 = 0;
  const ticket = async (docId: string) => {
    const r = await callPatiently(`${BASE}/api/ws-ticket`, { body: { docId }, token });
    api429 += r.gateway429;
    if (r.status !== 200) throw new Error(`ticket ${r.status}`);
    return (r.body as { ticket: string }).ticket;
  };
  for (const d of docs) {
    const o = await openWs(d, await ticket(d));
    if (!o.ok) throw new Error(`ws open failed ${o.status}`);
    sockets.push(o.ws!);
  }
  // Three more editors on the first document must join its existing server.
  for (let i = 0; i < 3; i++) {
    const o = await openWs(docs[0]!, await ticket(docs[0]!));
    if (!o.ok) throw new Error(`ws open failed ${o.status}`);
    sockets.push(o.ws!);
  }
  await sleep(1500);
  const after = await Promise.all(NODES.map((n) => metric(n, 'inkwell_docs_in_memory')));
  const perNode = after.map((v, i) => v - before[i]!);
  const loaded = perNode.reduce((a, b) => a + b, 0);
  result.spread = { documents: DOCS, docs_loaded_per_node: Object.fromEntries(NODES.map((n, i) => [n, perNode[i]])), total_loaded: loaded, extra_editors_on_one_doc: 3 };
  checks.push({
    name: 'documents spread over every server',
    pass: perNode.every((v) => v > 0),
    detail: `per server: ${perNode.join(' / ')}`,
  });
  checks.push({
    name: 'each document is open on exactly one server (sticky routing)',
    pass: loaded === DOCS,
    detail: `${loaded} documents in memory for ${DOCS} documents and ${DOCS + 3} sockets`,
  });

  // ---- 2. open WebSockets per IP -------------------------------------------
  const extra: { ok: boolean; status: number }[] = [];
  for (let i = sockets.length; i < WS_CAP + 10; i++) {
    const d = docs[i % docs.length]!;
    const o = await openWs(d, await ticket(d));
    extra.push(o);
    if (o.ws) sockets.push(o.ws);
  }
  const rejected = extra.filter((o) => o.status === 429).length;
  result.ws_cap = { cap: WS_CAP, attempted: DOCS + 3 + extra.length, open: sockets.length, rejected_429: rejected, api_429_while_fetching_tickets: api429 };
  checks.push({
    name: `open WebSockets per IP capped at ${WS_CAP}`,
    pass: sockets.length === WS_CAP && rejected === DOCS + 3 + extra.length - WS_CAP,
    detail: `${sockets.length} open, ${rejected} refused with 429`,
  });
  for (const s of sockets) s.close();
  await sleep(500);
  const connAfter = await Promise.all(NODES.map((n) => metric(n, 'inkwell_ws_connections')));
  result.connections_back_to_baseline = connAfter.every((v, i) => v <= connBefore[i]!);

  // ---- 5. internal endpoints ------------------------------------------------
  const m = await call(`${BASE}/metrics`);
  const h = await call(`${BASE}/healthz`);
  const leaked = String(m.body).includes('inkwell_') || (h.json && (h.body as { ok?: boolean }).ok !== undefined);
  checks.push({ name: '/metrics and /healthz not exposed through the gateway', pass: !leaked, detail: leaked ? 'exposed' : 'both return the web app, not server data' });

  // ---- 3. sign-in flood -----------------------------------------------------
  await waitForFreshWindow('flood');
  const flood = await Promise.all(
    Array.from({ length: 40 }, () =>
      call(`${BASE}/api/auth/login`, { body: { email: `nobody-${randomUUID().slice(0, 8)}@example.com`, password: 'x'.repeat(12) } }),
    ),
  );
  const gw429 = flood.filter((r) => r.status === 429 && !r.json).length;
  const reached = flood.length - gw429;
  result.auth_flood = { sent_at_once: flood.length, refused_by_gateway_429: gw429, reached_servers: reached, statuses: flood.map((r) => r.status) };
  checks.push({
    name: 'sign-in flood cut off at the gateway',
    pass: gw429 > 0 && reached <= 12,
    detail: `${gw429} of 40 refused by the gateway, ${reached} reached a server`,
  });

  // ---- 4. fake X-Forwarded-For ---------------------------------------------
  await waitForFreshWindow('spoof through gateway');
  const viaGateway = await spoofRun(BASE, SERVER_AUTH_LIMIT + 10);
  await waitForFreshWindow('spoof straight to a server');
  const direct = await spoofRun(NODES[1]!, SERVER_AUTH_LIMIT + 10);
  result.xff_spoofing = { server_limit_per_minute: SERVER_AUTH_LIMIT, via_gateway: viaGateway, straight_to_server: direct };
  for (const [name, r] of [
    ['through the gateway', viaGateway],
    ['straight to a server port', direct],
  ] as const) {
    checks.push({
      name: `fake X-Forwarded-For does not reset the sign-in limit (${name})`,
      pass: r.attempts_until_server_429 === SERVER_AUTH_LIMIT + 1,
      detail: r.attempts_until_server_429 ? `limited at attempt ${r.attempts_until_server_429}` : `never limited in ${SERVER_AUTH_LIMIT + 10} attempts`,
    });
  }

  result.checks = checks;
  result.passed = checks.every((c) => c.pass);
  for (const c of checks) log(c.pass ? 'PASS' : 'FAIL', c.name, '-', c.detail);
  if (OUT) writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
  process.exit(result.passed ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
