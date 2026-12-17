# Inkwell: a real-time collaborative editor

Several people edit the same rich-text document at once, see each other's
cursors, keep typing while offline, and everything merges without conflicts
when they reconnect. Built in TypeScript end to end: a React + TipTap editor,
Node sync servers speaking the Yjs CRDT protocol over WebSockets, Redis to fan
updates out between servers, and Postgres as the durable log.

The interesting part is not the editor, it is the distributed system behind it:
how edits survive a server crash, how several stateless servers share one
document, and how you prove that every replica ends up identical.

- Design notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Interview prep: [docs/INTERVIEW.md](docs/INTERVIEW.md)
- Raw load test output: [results/](results/)

## What it does

- Rich-text editing (headings, lists, bold, code, quotes) with live cursors and
  names of everyone in the document.
- Offline editing: changes are kept in IndexedDB and merge when you reconnect,
  even if other people edited the same paragraph meanwhile.
- Comments and suggestion mode, as in Google Docs: comment on a piece of
  text (the comment follows the text as people edit around it), reply,
  resolve; or switch to Suggesting and your typing shows as proposed
  insertions and deletions that the owner accepts or rejects.
- Roles at two levels (RBAC): workspace roles admin, member, guest, and
  per-document roles owner, editor, commenter, viewer, checked against one
  permission matrix. Viewers really are read-only: the server drops their writes even
  from a modified client. An admin page manages people, roles, suspensions,
  sessions and the audit log.
- Security: revocable sessions (sign out everywhere, suspend, role change all
  take effect at once, including on open editors on every server), account
  lockout, per-IP rate limits, WebSocket origin check, single-use connection
  tickets, audit log.
- Version history: save a named version, preview it, restore it live for
  everyone (the state before the restore is saved automatically).
- Horizontal scaling: any number of sync servers behind an Nginx load
  balancer that keeps each document on one server (consistent hashing) and
  enforces per-IP limits; a server can crash or restart under load without
  losing edits.

## Architecture in one picture

```
 browser (TipTap + Yjs + IndexedDB)            browser            browser
        |  WebSocket /ws/<doc>?ticket=...         |                  |
        v                                          v                  v
 +-------- Nginx gateway: hash(doc id) consistent + per-IP limits ---------+
        |                       |                       |
   sync server 1           sync server 2           sync server 3      (Node, Fastify, ws)
   in-memory Y.Doc         in-memory Y.Doc         in-memory Y.Doc
        \______________ Redis pub/sub  doc:<id> ______________/        (fan-out between servers)
        \______________ Postgres: doc_updates log + snapshots _/       (group commit every 100 ms)
```

1. A keystroke becomes a 20 to 40 byte Yjs update.
2. The server checks the sender's role, applies the update, sends it to the
   other editors it holds, and publishes it on Redis for editors on other
   servers.
3. Updates are batched for 100 ms and written to Postgres as one merged row
   (group commit). A background job compacts the log into a snapshot.

## Key decisions (and why)

| Decision | Why | Trade-off |
|---|---|---|
| CRDT (Yjs), not operational transform | Merges are correct without a central server ordering every op, which is what makes offline editing and multiple servers possible | Documents carry some metadata (tombstones); fine for text documents |
| Yjs, not Automerge | Mature ProseMirror/TipTap binding, compact binary updates, built-in awareness (cursors) protocol, fast | Automerge has a nicer history model; Yjs history is done with snapshots here |
| Append-only update log + compaction | Writes are cheap inserts; no read-modify-write of a big blob on every keystroke | Needs compaction, which hides a real race (see below) |
| Group commit every 100 ms | One insert per document per 100 ms instead of one per keystroke | Up to 100 ms of edits live only in memory; recovered by the sync handshake |
| Consistent hashing on document id | Most documents live on one server, so most updates never touch Redis | Not a guarantee, so Redis fan-out is still needed for correctness |
| Every server that holds a document persists what it sees | No leader election or ownership protocol; an edit survives if any server that saw it stays up | Duplicate rows when a document is open on several servers (harmless, compacted away) |
| Single-use 30 s WebSocket tickets | The JWT never appears in a URL or proxy log; a ticket is bound to one user and one document | One extra HTTP call per connect |
| Token version per user, checked on every request | "Sign out everywhere", suspend and role changes take effect at once instead of when the one-hour JWT expires | Each server caches the check for 5 s; the Redis message that closes a user's editors also clears that cache on every server, so a change still applies at once |
| Comments in Postgres, anchored with Yjs relative positions | Comments need their own permissions (a commenter may comment but not edit) and an audit trail; a relative position points at a character, not an offset, so the anchor moves with the text through any concurrent edit | Two stores to keep in step: a comment whose text is deleted shows as "text deleted" rather than vanishing |
| Suggestions as marks inside the Yjs document | They merge, go offline and replay exactly like normal edits, with no extra protocol | The server cannot tell a suggestion from a normal edit, so only editors may suggest (see below) |
| One permission matrix in the shared protocol package | Server, web UI and tests read the same table; deny by default, an unknown role gets nothing | Roles are fixed in code, not editable per workspace |
| Gateway overwrites X-Forwarded-For; servers trust only the gateway's address | A client cannot fake its IP to dodge per-IP limits, through the gateway or by hitting a server port | The servers must never be reachable except through the gateway (NetworkPolicy in Kubernetes) |

## Roles and permissions (RBAC)

Two layers, both deny by default, defined once in
`packages/protocol/src/rbac.ts` and used by the server, the UI and the tests.

Workspace roles (who you are in the workspace):

| Permission | admin | member | guest |
|---|---|---|---|
| Create documents | yes | yes | no |
| List people, change roles, suspend, sign people out, unlock accounts | yes | no | no |
| Read the workspace audit log | yes | no | no |
| Take down any document | yes | no | no |

Document roles (what you can do in one document):

| Permission | owner | editor | commenter | viewer |
|---|---|---|---|---|
| Read, see cursors and comments | yes | yes | yes | yes |
| Comment and reply | yes | yes | yes | no |
| Resolve or reopen any thread | yes | yes | own threads | no |
| Delete anyone's comment | yes | no | own only | no |
| Edit, rename, suggest, accept or reject suggestions | yes | yes | no | no |
| Save and restore versions | yes | yes | no | no |
| Share, change and remove members, see activity | yes | no | no | no |
| Delete, transfer ownership | yes | no | no | no |

- A guest can still edit a document shared with them as editor; they just
  cannot create their own. Useful for outside collaborators.
- Admins do not get to read everyone's documents. An admin who is not a member
  gets the same 404 as anyone else, but can take a document down.
- The first admin comes from `ADMIN_EMAILS`. The last active admin cannot be
  demoted or suspended (checked under a lock, so two admins demoting each
  other at once cannot both succeed).
- Every permission change reaches open editors immediately through Redis: a
  downgraded editor becomes read-only mid-sentence, a removed member or a
  suspended account is disconnected on every server.

## Comments and suggestions

- **Comments.** Select text, press Comment, write. The thread is stored in
  Postgres with two Yjs relative positions (start and end of the quoted text),
  so the highlight follows the words through anyone's edits, on any server,
  online or offline. Replies, resolve and reopen, delete, and "Show resolved".
  Every change sends a small "comments changed" message through Redis to the
  open editors on every server, which fetch the list again, so new comments
  appear live. Each route checks the permission table above, and a thread id
  only works with its own document (no reading another document's comments
  by guessing ids).
- **Suggestion mode.** Switch Mode to Suggesting. Typing is wrapped in an
  "insert" mark and deleting wraps text in a "delete" mark instead of removing
  it, each tagged with who suggested it. The comments panel lists every
  suggestion; Accept keeps an insertion (or really deletes the struck text),
  Reject does the opposite. Because the marks are ordinary Yjs content,
  suggestions typed offline merge like any other edit.
- **Limits, on purpose for now.** Suggestions cover text only: Enter,
  formatting and drag-and-drop are blocked while suggesting, and paste goes in
  as plain text. Commenters cannot suggest: the server applies binary Yjs
  updates and cannot check that an update only adds suggestion marks, so
  letting commenters send edits would let a modified client change the text.
  Doing that safely needs suggestions as a separate Yjs type the server can
  validate (see Next steps).

## Security

| Threat | What stops it |
|---|---|
| Password guessing on one account | Lockout after 5 failures for 15 minutes, shared across servers in Redis; the right password is refused while locked; unknown emails are locked the same way so responses don't reveal who has an account |
| Password spraying from one IP | Per-IP limit at the gateway (5/s) and on the servers (20/min, in Redis) |
| Faking your IP to dodge those limits | Gateway replaces X-Forwarded-For; servers trust it only from the gateway's address |
| Stolen or stale session | Token version per user: sign out everywhere, suspension and role changes invalidate every token at once and close open editors |
| Another site opening a WebSocket as the user | Origin check on the upgrade, before the ticket is used |
| Tokens leaking through URLs and logs | WebSockets use a single-use 30 s ticket, not the JWT; the gateway logs the path without the query |
| Flooding with connections | Per-IP caps at the gateway: 50 open WebSockets, 10 new per second; per-connection message rate limit and size cap on the servers |
| Slow clients holding connections | Header and body timeouts at the gateway; slow consumers disconnected by the server |
| Finding out which documents exist | Non-members get 404, not 403 |
| Internal endpoints | `/metrics` and `/healthz` are not routed by the gateway |
| Accountability | Audit log of sign-ins, failures, lockouts, sharing, role changes, admin actions; request ids follow a request from the gateway log to the server log |

Also: scrypt password hashing, HS256 JWTs with a 32+ character secret,
security headers (CSP, nosniff, no-referrer, permissions policy), 1 MB body
limit, Zod validation on every input, containers run as non-root with a
read-only root filesystem in Kubernetes.

## The load balancer (gateway)

`deploy/nginx/nginx.conf.template`, in front of the three servers:

- **WebSockets**: consistent hash on the document id, so every editor of a
  document reaches the same server and most edits never touch Redis. When a
  server is restarting, the connection moves to the next server on the ring
  instead of failing.
- **API**: least connections, with retries on another server for errors and
  for a draining server's 503.
- **Per-IP limits**, configurable through environment variables:
  sign-in 5/s, API 30/s, 10 new WebSockets/s, 50 open WebSockets.
- In Kubernetes the same job is done by ingress-nginx annotations in the Helm
  chart, plus a NetworkPolicy so only the ingress can reach the servers.

`tools/loadtest/src/gateway-check.ts` checks it against the running stack
(results in `results/gateway-check.json`), all passing:

| Check | Result |
|---|---|
| 30 documents spread over the 3 servers | 8 / 11 / 11 |
| Each document open on exactly one server (33 sockets, 30 documents) | 30 in memory |
| 60 WebSockets from one IP | 50 open, 10 refused with 429 |
| 40 sign-ins at once from one IP | 29 refused by the gateway, 11 reached a server |
| 30 sign-ins, each with a fake X-Forwarded-For, through the gateway | limited at attempt 21 |
| The same, straight to a server port | limited at attempt 21 |
| `/metrics`, `/healthz` through the gateway | not exposed |

## Things that went wrong and how they were fixed

These are the best interview stories in the project.

- **Compaction could silently delete an edit.** The obvious compaction is
  "merge rows up to id N into a snapshot, then `DELETE WHERE id <= N`". But
  Postgres `bigserial` ids are handed out before commit, so a row with a
  smaller id can commit after the compactor read the table, and the range
  delete removes it without it being in the snapshot. The fix deletes exactly
  the ids that were merged. A test (`persistence.test.ts`) reproduces the lost
  row with the naive version and proves the fixed version loses nothing with
  8 concurrent writers.
- **A rolling restart froze editors for 37 seconds.** Under load, restarting
  the three servers one at a time made Nginx answer 17,523 reconnects with
  "no live upstreams". Each refused connection counted toward `max_fails`, so
  Nginx marked whole servers down for 5 s, and the overlapping windows left
  none "up". Fix: let a failed connect move just that request to the next node
  on the hash ring (`max_fails=0`), retry a draining server's 503 elsewhere,
  re-resolve DNS, and have the server mark itself not ready and send
  `Connection: close` while it drains. After the fix the worst pause was
  0.9 s (later runs, with a session check on every request, measured 1.3 to
  2.5 s; see Measured results). Before and after numbers are in `results/`.
- **The gateway passed on fake client IPs, and the config looked right.**
  The gateway set `X-Forwarded-For` to the real client address at server
  level. The first run of the gateway check showed a client sending a fake
  `X-Forwarded-For` was never rate limited: 30 sign-in attempts, no 429.
  Nginx only inherits `proxy_set_header` from the server block if a location
  sets none of its own, and every location sets `Connection`, so the line was
  silently ignored and the client's header went straight through. Fix: set
  the headers in every location, and have the servers trust forwarded
  addresses only from the gateway's fixed IP. Both paths now hit the limit
  at attempt 21. The failing run is kept in `results/gateway-check-before-fix.json`.
- **The browser tests found three bugs that every other test missed.**
  (1) The editor sometimes said "Connecting…" forever while edits were
  actually flowing: the provider connected before the page subscribed to its
  status events, so the page never heard "synced". Fixed by reading the
  current status right after subscribing. (2) After a browser came back
  online, the other people no longer saw its cursor: going offline cleared
  the user's own presence, and the code that restored it used
  `setLocalStateField`, which does nothing when the state is empty. The
  provider now keeps the presence it took down and puts it back on
  reconnect, and the server lets a user's new socket take over their own
  cursor from a stale one that has not closed yet (never someone else's).
  (3) A suspended user's page could get stuck on a stale document list,
  because the redirect to sign in did nothing when the address was already
  the sign-in page. Integration tests now cover (2) at the protocol level.
- **`npm test` had been failing in CI.** Two packages had no test files, and
  Vitest exits with an error when it finds none; I had been running each
  package's tests separately, which hid it. Both packages now have tests and
  the root `npm test` passes.
- **The load test itself was wrong at first.** It checked convergence after a
  fixed 3 s, so clients still in reconnect backoff looked "diverged". It now
  waits until every client has reconnected and synced, and reports how long
  that took.
- **Server crash between receiving and saving an edit.** Up to 100 ms of edits
  are only in memory. They are not lost because the client still has them:
  on reconnect, the Yjs sync handshake runs both ways, so the server asks the
  client for anything it is missing. `failure.test.ts` kills a server mid-edit
  and checks the text reaches Postgres.

## Measured results

All on one 4-core, 16 GB cloud VM running everything at once: 3 sync servers,
Nginx, Postgres, Redis, Prometheus, Grafana, and the load generator (one Node
process simulating every editor with a real Yjs document each). The load
generator sat at 100% of a core in the big runs, so these are lower bounds
dominated by CPU contention, not the servers' ceiling.

Latency is end to end: one editor's change appearing in another editor's copy
of the document, through the server(s).

| Scenario | Editors | Edits/s | Deliveries/s | p50 | p95 | p99 | max | Replicas identical to server |
|---|---|---|---|---|---|---|---|---|
| Light: 50 docs x 10 editors, via Nginx (first version, not re-run) | 500 | 492 | 4,432 | 1 ms | 8 ms | 38 ms | 67 ms | 50 / 50 |
| Heavy: 100 docs x 10 editors, via the gateway | 1,000 | 1,900 | 17,099 | 31 ms | 136 ms | 248 ms | 637 ms | 100 / 100 |
| Worst case: same, editors spread over all 3 servers so every edit crosses Redis | 1,000 | 1,841 | 16,571 | 54 ms | 188 ms | 309 ms | 915 ms | 100 / 100 |
| One server `kill -9` mid-run, restarted 20 s later | 480 | 955 | 5,298 | 1 ms | 15 ms | 120 ms | 841 ms | 60 / 60 |
| Rolling restart of all 3 servers under load (3 runs) | 480 | 950 | 6,498 | 2 ms | 41 ms | 195 ms | 1.3 to 2.2 s | 60 / 60 |
| Rolling restart, before the session cache | 480 | 948 | 6,455 | 3 ms | 71 ms | 354 ms | 2.5 s | 60 / 60 |
| Rolling restart, before the gateway fix | 480 | | | | | | 37 s | not reconverged in 3 s |

These were re-run after adding comments, suggestions and the session cache,
with `loadtest.env` raising the per-IP limits (every simulated editor comes
from one IP). The first heavy run straight after starting the stack was a bit
slower (p99 342 ms, max 822 ms, in `results/nginx-1000conn-cold.json`); the
table shows the second run.

Other numbers from the same runs:

- Group commit wrote about 3 keystrokes per Postgres insert in the light run;
  Postgres flush p99 was about 0.45 s under the heaviest load on this shared
  VM, which is why the 100 ms batch matters.
- In the `kill -9` run, 184 editors reconnected and every document was
  identical on every client and in Postgres 1.7 s after the run ended. No
  edits were lost even though the killed server had unflushed buffers.
- Rolling restart and the session cache. The goal was a worst pause under
  1 s; it was not reached. The cache works (about 93% of session checks were
  answered from it during the restarts, see `inkwell_session_cache_total`),
  and p99 fell from 354 ms to 195 to 307 ms, but the single worst delivery in
  three runs was 2.2 s, 1.6 s and 1.3 s against 2.5 s before. In the last run
  13 of 324,914 deliveries took over 1 s and 395 over 0.5 s, so it is a short
  tail during each hand-over, not a general slowdown. What is left is the move
  itself: the old server drains, about 160 editors reconnect with jitter, and
  the next server loads 20 documents from Postgres at once. Getting under 1 s
  would mean handing documents over without a reconnect (next steps). There
  were no 5xx responses to clients and every document converged.
- The worst-case spread run raised Postgres CPU to about 75% of a core,
  because every server held every document and persisted it (see the
  trade-off above). With consistent hashing that cost mostly disappears.

"Deliveries" counts timestamp probes; during an outage several probes from one
editor coalesce into one, so the delivery ratio drops below 1 in the failure
runs even though no edit is lost. The convergence check is the real proof.

## Tests

`npm test` (unit), `npm run test:integration` (needs Postgres and Redis) and
`npm run test:e2e` (real browsers against the running stack). 73 unit and
integration tests and 10 browser tests, all passing:

- **Browser tests** (Playwright, Chromium, through the gateway): sign in
  through the form and create a document; two windows typing into the same
  document with live cursors and "1 others here"; one window going offline,
  both sides writing, then merging on return with presence restored; a viewer
  who sees edits live but cannot type; the admin page suspending someone (their
  open editor closes within seconds, the audit log records it, reactivation
  lets them back), demoting someone to guest, and taking a document down while
  two people have it open; a commenter commenting on text that then moves, the
  owner replying and resolving, live in both windows; suggesting a
  replacement and a deletion and accepting one and rejecting the other;
  suggestions typed offline merging. All 10 passed three runs in a row
  (`results/e2e.json`).
- **Comments** (`comments.test.ts`, two servers): commenters' edits are
  dropped but their comments go through; anchors follow the text; the live
  "comments changed" message crosses servers; the permission matrix for
  resolve and delete; a thread id from another document gives 404; a
  commenter downgraded to viewer can no longer comment.
- **Session cache**: answers from memory until it expires, a burst of
  checks becomes one query, clearing it sends the next check to Postgres, a
  lookup that a revocation overtook is not cached, and 0 turns it off.
- **Client provider**: reports offline at once even when the socket can't
  finish closing; refused tickets stop retrying; presence is restored on
  reconnect.

- **Property-based CRDT tests** (fast-check, 300 random cases each): replicas
  converge under reordering, duplication and network partitions; the state
  vector handshake alone is enough to converge; merging updates in any
  grouping gives the same document (so group commit is safe).
- **Multi-server integration tests**, real Postgres and Redis, real WebSockets:
  convergence on one and across servers, presence across servers, offline
  edits merging with online edits, two long offline sessions on different
  servers, crash recovery, peer catch-up, graceful stop, compaction races,
  single compactor, viewer writes dropped, live role changes on every server,
  delete disconnects everyone, ticket reuse refused.
- **API tests**: validation, sign-in rate limiting, security headers,
  non-members get 404 (no existence leak), owner-only sharing, version
  save/preview/restore.
- **Roles and security** (`security.test.ts`, two servers): first admin from
  config, members get 403 on every admin route, guests can't create but can
  edit when shared, admins can't read others' documents but can take them
  down (open editors closed), last-admin guard, suspension closes editors on
  both servers and blocks sign-in, sign out everywhere, role change ends old
  tokens, lockout shared across servers and admin unlock, unknown emails
  locked the same way, cross-site WebSocket refused before the ticket is used,
  ownership transfer reaching the open editor live, request ids.
- **Permission matrix** (`rbac.test.ts`): the table above, roles strictly
  ordered, unknown roles get nothing.
- **Guards**: spoofed names and client ids in presence, oversized payloads,
  token bucket, slow consumer disconnect, password hashing, JWT tampering;
  a user's new socket can take over their own cursor but not someone else's.

## Run it

Requirements: Docker, Node 22.

```bash
docker compose up --build
# App:      http://localhost:8080   (sign up two users, share a doc, open two windows)
# Grafana:  http://localhost:3000   (dashboard "Inkwell sync servers")
# Servers:  http://localhost:4001 .. 4003 directly, for load tests
# Admin:    sign up as admin@example.com (set ADMIN_EMAILS to change it)
```

Development without Docker for the app itself:

```bash
npm ci
docker run -d -p 5432:5432 -e POSTGRES_USER=inkwell -e POSTGRES_PASSWORD=inkwell -e POSTGRES_DB=inkwell postgres:16-alpine
docker run -d -p 6379:6379 redis:7-alpine
npm run build -w @inkwell/protocol -w @inkwell/client
npm run dev -w @inkwell/server     # :4000
npm run dev -w @inkwell/web        # :5173, proxies /api and /ws to :4000
npm test && npm run test:integration
```

Gateway check (with the default limits):

```bash
docker compose up -d
npx tsx tools/loadtest/src/gateway-check.ts --out results/gateway-check.json
```

Load test. Every simulated editor comes from one IP, so start the stack with
the per-IP limits raised (never use these values for real):

```bash
docker compose --env-file loadtest.env up -d
npx tsx tools/loadtest/src/loadtest.ts --base http://localhost:8080 --docs 100 --clients 10 --rate 2 --duration 60
# worst case: force every edit through Redis
npx tsx tools/loadtest/src/loadtest.ts --base http://localhost:8080 \
  --targets ws://localhost:4001/ws,ws://localhost:4002/ws,ws://localhost:4003/ws --docs 100 --clients 10
```

Browser tests. They start from a running stack and need Chromium:

```bash
docker compose --env-file e2e.env up -d --build --wait postgres redis sync1 sync2 sync3 web
npx playwright install --with-deps chromium
npm run test:e2e
# or without installing a browser, in Playwright's own image:
docker run --rm --network host --ipc=host -v $PWD:/work -w /work \
  mcr.microsoft.com/playwright:v1.66.0-noble npx playwright test
```

Kubernetes: `deploy/helm/inkwell` (server Deployment with HPA, PDB, preStop
drain and probes; static web; three ingresses: WebSockets with consistent
hashing on the path, sign-in with a tight per-IP limit, and the rest; a
NetworkPolicy so only the ingress and Prometheus reach the servers). Postgres and Redis are expected to be managed services.

```bash
helm install inkwell deploy/helm/inkwell --set host=inkwell.example.com \
  --set secrets.databaseUrl=... --set secrets.redisUrl=... --set secrets.jwtSecret=...
```

## Project layout

```
apps/server        Fastify API + WebSocket sync server, Postgres and Redis code, tests
apps/web           React + TipTap editor, offline storage, sharing and history UI
packages/protocol  wire format shared by server and clients (message types, roles, close codes)
packages/client    reconnecting WebSocket provider used by the web app and the load test
tools/loadtest     load generator that checks every replica converged, and the gateway check
e2e/               Playwright browser tests
deploy/            Nginx gateway, Prometheus, Grafana dashboard, Helm chart
.github/workflows  CI: lint, typecheck, unit + integration tests, browser tests, load smoke test, image builds
docs/              architecture and interview notes
results/           raw load test output
```

## What was verified, and what was not

Verified by running it on the build machine:

- All 73 unit and integration tests pass against real Postgres 16 and Redis 7,
  and the root `npm test` exits cleanly; lint and typecheck are clean across
  the workspace; `npm audit` reports no vulnerabilities.
- All 10 browser tests pass in Chromium against the full Compose stack,
  three runs in a row.
- The gateway check: all 7 checks pass against the running stack.
- Both Docker images build; the full Compose stack starts, all three servers
  report ready, Prometheus scrapes all three, Grafana loads the dashboard, and
  every dashboard metric exists.
- Every load test and failure scenario in the table above.
- `helm lint` passes and `helm template` renders all 12 manifests (YAML parsed).

Not verified:

- **Only Chromium**, in Playwright's headless browser. Firefox, Safari and
  phones have not been tried, and nobody has used it by hand for long.
- **Helm chart not installed on a cluster**, and the rendered manifests were
  not checked against the Kubernetes API schemas. The ingress-nginx rate
  limit annotations and the NetworkPolicy are written from the docs, not
  tested.
- No TLS in the Compose stack; in Kubernetes TLS ends at the ingress.
- **The CI workflow has not run on GitHub**; its steps were run by hand (the
  browser tests ran in Playwright's Docker image, not with
  `playwright install`, which this machine could not download).
- Load numbers come from one shared VM, not separate machines.

## Next steps

- Hand documents to the next server without a reconnect (the draining server
  tells clients where to go and keeps serving until the new one has loaded),
  to bring the rolling restart's worst pause under 1 s.
- Suggestions as their own Yjs type that the server can validate, so
  commenters can suggest too, and so paragraph breaks and formatting can be
  suggested.
- Browser tests in Firefox and WebKit.
- Two-factor sign-in and single sign-on (OIDC) for workspaces.
- One designated writer per document (the hash owner, with a lease) to remove
  duplicate writes.
- Redis Streams instead of pub/sub, so a server that blips can replay rather
  than wait for the next handshake.
- Mentions and email notifications for comments.
