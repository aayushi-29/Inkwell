# Architecture and system design notes

This document is the design for **Inkwell**, a Google Docs style collaborative
editor. It explains the moving parts, the choices behind them and the failure
modes they guard against. The README has the measured results.

## 1. Requirements

Functional

- Several people edit the same rich text document at the same time and see each
  other's typing within a few hundred milliseconds.
- Live presence: who is in the document, their cursor and selection, in colour.
- Comments anchored to text, and suggestion mode (see section 12).
- Offline editing: a user can lose the network, keep typing, close the tab,
  come back later and have their edits merged without conflicts or lost text.
- Accounts, documents, and per document roles: owner, editor, viewer.
- Sharing by email, changing a role, revoking access, with immediate effect on
  people who are already connected.
- Version history: named snapshots that can be previewed and restored.

Non functional

- No lost writes: once any client has an edit, it eventually reaches the
  database, even if a sync server crashes.
- Convergence: every replica that has seen the same set of edits shows the same
  document, whatever order the edits arrived in.
- Horizontal scaling: any number of stateless sync servers behind a load
  balancer; a document's editors may be spread across servers.
- Edit propagation p99 under 100 ms within one region at a few thousand
  concurrent editors (see README for measured numbers).
- Security: a viewer must not be able to change a document even with a
  modified client; tokens must not leak into logs or URLs for long.

## 2. Why a CRDT, and why Yjs

There are two families of real time merge algorithms.

| | Operational Transformation (Google Docs, early) | CRDT (this project) |
|---|---|---|
| Needs a central server to order ops | Yes, the server transforms every op against concurrent ones | No, any replica can merge with any other |
| Offline for hours | Hard, a long queue of ops must be transformed | Natural, merging is just a set union |
| Server cost | Transform per op, per document lock | Apply and fan out, no transform |
| Metadata overhead | Small | Larger, every character has an id (Yjs compresses runs) |

Offline editing and peer to peer merging are requirements here, so a CRDT is
the right family. Among CRDT libraries:

- **Yjs** (chosen): YATA based sequence CRDT, very compact binary encoding with
  run length compression, mature ProseMirror binding (`y-prosemirror`, used by
  TipTap), standard sync and awareness protocols (`y-protocols`), and the
  fastest of the mainstream libraries in published benchmarks.
- **Automerge**: excellent JSON document model and full history by default, but
  its rich text story and editor bindings are younger, and keeping full history
  costs more memory on the server.

## 3. Components

```
 Browser (React + TipTap)              Browser (offline, IndexedDB)
   |  HTTPS /api (JWT)                    |
   |  WSS /ws/:docId?ticket=...           |
   v                                      v
 +-------------------------- Nginx --------------------------+
 |  /api -> any server (round robin)                          |
 |  /ws/:docId -> consistent hash on docId (sticky per doc)   |
 +-----------+-------------------+-------------------+--------+
             |                   |                   |
        sync-1 (Node)       sync-2 (Node)       sync-3 (Node)
         Y.Doc cache         Y.Doc cache         Y.Doc cache
             \__________ Redis pub/sub (doc:<id>) __________/
             \__________ Postgres (log + snapshots) ________/
```

Each sync server is the same Node 22 process:

- **HTTP API (Fastify)**: sign up, log in, documents, sharing, versions, and a
  `POST /api/ws-ticket` endpoint that swaps a JWT for a 30 second, single use
  WebSocket ticket.
- **Sync engine (`ws`)**: speaks the standard Yjs sync protocol (step 1 state
  vector, step 2 diff, update) and the awareness protocol, plus two custom
  message types: role changes, and "comments changed".
- **Document manager**: keeps one in memory `Y.Doc` per open document, loads it
  from Postgres on first use, unloads it after the last client leaves.
- **Persistence**: an append only update log in Postgres with group commit and
  background compaction into snapshots.
- **Pub/sub bridge**: relays document updates and awareness between servers
  through Redis.

## 4. The write path

1. A browser types. TipTap's Yjs binding turns the keystroke into a binary Yjs
   update (usually 20 to 40 bytes) and the client provider sends it.
2. The server checks the connection's role. Updates from viewers are dropped
   and counted; this is enforced on the server, not in the UI.
3. The server applies the update to its in memory `Y.Doc` and broadcasts it to
   its other local clients of that document.
4. It publishes the update to Redis channel `doc:<id>`, tagged with its node
   id. Other servers holding that document apply it and broadcast to their
   own clients. A server ignores its own messages.
5. It adds the update to the document's flush buffer. Every 100 ms (or every
   200 updates) the buffer is merged with `Y.mergeUpdates` into one row in
   `doc_updates`. This group commit turns hundreds of keystrokes into one
   insert.

**Who writes to Postgres?** Every server that holds the document persists every
update it sees, including ones that arrived from Redis. That is deliberately
simple: no ownership, no leader election, and an update survives as long as
any one server that saw it stays up long enough to flush. The cost is write
amplification equal to the number of servers holding the document. With
consistent hashing that number is almost always 1; in the worst case measured
(every document open on all three servers) Postgres CPU rose to about 75% of
a core on the test machine. Duplicate rows are harmless because applying a Yjs
update twice changes nothing, and compaction folds them away. A designated
writer per document (for example the hash owner, with a lease) would remove the
duplicates at the cost of a failover protocol.

## 5. Why no write is lost when a server crashes

Between steps 3 and 5 an update lives only in memory for up to 100 ms. If the
server dies then, the update is not in Postgres. It is not lost, because every
client keeps its own full copy of the document (in memory and in IndexedDB).
When the client reconnects, to any server, the sync handshake runs both ways:

- the client sends its state vector, the server replies with what the client
  is missing;
- the server sends its state vector, the client replies with what the server
  is missing, which includes the update that was lost in the crash.

So the CRDT handshake doubles as a repair protocol. The failure test in
`apps/server/test/integration/failure.test.ts` kills a server mid edit and checks that the
text written just before the crash ends up in Postgres.

On a graceful stop (SIGTERM, a rolling deploy) the server marks itself not
ready, waits one second for the load balancer to notice, stops accepting
connections, flushes every buffer, then closes sockets with code 1012 so
clients reconnect at once to another server.

## 6. Loading a document and peer catch up

A server that opens a document for the first time:

1. subscribes to `doc:<id>` first and queues messages,
2. loads the snapshot plus every remaining log row from Postgres,
3. applies the queued messages,
4. publishes its state vector and asks peers for anything it lacks; any peer
   with the document open answers with a diff. This covers updates that other
   servers have in their flush buffer and have not written yet.

All of this is safe because Yjs updates are idempotent and commutative:
applying the same update twice, or in any order, gives the same result.

## 7. Compaction, and a subtle race it avoids

The log grows with every flush, so loading would get slower over time. When a
document has more than 100 log rows, a background job:

1. takes `pg_try_advisory_xact_lock` on the document, so only one server
   compacts it,
2. reads the snapshot and the log rows it can see,
3. merges them into one snapshot,
4. writes the snapshot and deletes **exactly the row ids it merged**
   (`DELETE ... WHERE id = ANY($1)`), in the same transaction.

Deleting `WHERE id <= max_id` would be a bug: `bigserial` ids are handed out
before commit, so a row with a smaller id can commit after the compactor read
the table. A range delete would remove that row without it being in the
snapshot. Loading likewise reads the snapshot plus all remaining rows, never
"rows after the snapshot's last id", for the same reason.

## 8. Scaling out

- **Stateless servers**: all durable state is in Postgres; Redis carries only
  transient messages and tickets. Any server can serve any document.
- **Consistent hashing at the load balancer** sends all clients of a document
  to the same server most of the time, so most updates never need Redis and
  each server keeps fewer documents in memory. When servers are added or
  removed, only about 1/N of documents move.
- **Redis pub/sub is still required for correctness** because hashing is not a
  guarantee: during a deploy, after a crash, or with a misbehaving proxy, the
  editors of one document can be on different servers.
- **Limits per connection**: 1 MB maximum message, token bucket of 200
  messages per second, and slow consumers (send buffer over 4 MB) are
  disconnected rather than allowed to grow memory without bound.
- **Memory**: a document is unloaded 30 seconds after its last client leaves,
  once its buffer is flushed.

- **The gateway must fail over per request, not per server.** The first
  rolling restart test stalled editors for up to 37 seconds: each refused
  connection during a restart counted toward Nginx's `max_fails`, Nginx marked
  whole servers down for 5 seconds, and overlapping windows left none "up", so
  every reconnect got an instant 502. The fix: `max_fails=0` (a failed connect
  moves just that request to the next node on the hash ring), retry a draining
  node's 503 on the next node, re-resolve DNS names, and send
  `Connection: close` while draining. Afterwards the worst pause during a
  rolling restart was under one second. See `results/`.

Where this design stops scaling, and what would come next:

- One very hot document (thousands of editors) is bound by one CPU core per
  server that holds it. The next step is to make servers relays that do not
  hold a `Y.Doc` at all and keep state only in the database, like `y-redis`,
  or to shard by document region.
- Redis pub/sub is fire and forget. Lost messages are repaired by the next
  sync handshake, but a stream (Redis Streams or Kafka) would give replay.

## 9. Security

### Authentication and sessions

- Passwords hashed with scrypt (Node's built in, memory hard), constant time
  comparison.
- JWT access tokens (HS256, 1 hour) for the HTTP API. Each token carries the
  user's **token version** (`tv`). Every request checks it against
  `users.token_version` and the suspended flag. "Sign out everywhere", an
  admin's "sign out", suspension and any workspace role change bump the
  version, so every older token stops working at once, on every server,
  without a token blacklist. Each server caches the answer per user for
  `SESSION_CACHE_MS` (5 s), which took most lookups off Postgres during
  reconnect storms (about 93% hits in a rolling restart). The cache does not
  delay revocation: the `user` control message below also clears that user's
  entry on every server, and a lookup that was already in flight when the
  clear arrived is not stored (a per-user generation counter).
- The same action publishes a `user` control message on Redis, and every
  server closes that user's open WebSockets (4401). The reconnect then fails
  at the ticket step, so the editor stops for good.
- Browsers cannot set headers on a WebSocket, and putting a long lived JWT in
  a URL leaks it into proxy logs. So the client exchanges its JWT for a
  **single use ticket** that lives 30 seconds in Redis, and the WebSocket URL
  carries only that ticket. Each reconnect fetches a new ticket. The upgrade
  re-checks suspension and the document role, since either may have changed
  since the ticket was issued.
- **Origin check** on the upgrade, before the ticket is redeemed, so a page on
  another site cannot open a socket with a ticket it tricked out of the user,
  and a refused attempt does not burn the ticket.
- **Account lockout**: 5 failed sign-ins lock the account for 15 minutes
  (Redis, keyed by a hash of the email, shared by all servers). The correct
  password is refused while locked. Unknown emails are counted the same way,
  so the response never reveals whether an account exists. An admin can
  unlock. Separately, a per-IP limit (20 per minute) covers spraying many
  accounts from one address.

### Authorization (RBAC)

Two layers, both in `packages/protocol/src/rbac.ts`, deny by default:

- Workspace roles: **admin** (manage people and roles, audit log, take down
  documents), **member** (create documents), **guest** (only documents shared
  with them). Stored in `users.system_role`; first admins come from
  `ADMIN_EMAILS`.
- Document roles: **owner** (everything, including share, delete, transfer,
  delete anyone's comment), **editor** (read, write, rename, versions,
  suggest, comment, resolve), **commenter** (read, comment, resolve and delete
  their own threads; the server drops their sync writes exactly like a
  viewer's), **viewer** (read).
- The server checks a named permission (`doc.share`, `admin.users.manage`, ...)
  rather than a role, so adding a role means changing one table.
- Non-members get 404, not 403, so document ids cannot be probed. Admins are
  not members of everything: they get 404 too, and can only take a document
  down.
- The last active admin cannot be demoted or suspended. The check runs in a
  transaction under an advisory lock, so two admins demoting each other at the
  same moment cannot leave the workspace with none.
- Roles are checked on every HTTP request and on every incoming sync message.
  Changing or revoking a document role is published on Redis; every server
  updates the live connections of that user at once: a downgraded editor
  becomes read only, a removed member is disconnected with close code 4403.
  Ownership transfer promotes the new owner live and leaves the old owner as
  editor.

### At the gateway

- Per-IP rate limits (sign-in 5/s, API 30/s, new WebSockets 10/s) and a cap
  of 50 open WebSockets per IP, answered with 429 before reaching a server.
- The gateway **replaces** `X-Forwarded-For` with the address it saw, and the
  servers trust forwarded addresses only from the gateway's fixed IP
  (`TRUST_PROXY`). Otherwise a client could put a new fake address in every
  request and never hit a per-IP limit. In Kubernetes the same is achieved by
  ingress-nginx (which ignores client forwarded headers by default) plus a
  NetworkPolicy that lets only the ingress reach the servers.
- Header and body timeouts against slow clients; `/metrics` and `/healthz`
  are not routed; the gateway assigns the request id, logs it, and passes it
  to the server, which logs and returns it.

### Other

- Input validation with zod, 1 MB body limit, per-connection message rate
  and size limits, slow consumers disconnected.
- Security headers (CSP, nosniff, no-referrer, permissions policy), CORS
  limited to the configured origin.
- Audit log: sign-ups, sign-ins, failures and lockouts with IP, sharing, role
  changes, transfers, restores, and every admin action; admins can read it.

## 10. Data model (Postgres)

| Table | Purpose |
|---|---|
| `users` | id, email, name, scrypt hash, workspace role, token version, suspended at, last sign-in |
| `documents` | id, title, owner, timestamps, soft delete |
| `document_members` | (doc, user) to role |
| `doc_updates` | append only log of merged Yjs updates |
| `doc_snapshots` | one compacted state per document |
| `doc_versions` | named snapshots for history |
| `comment_threads` | doc, author, anchor start and end (Yjs relative positions), quoted text, resolved at and by |
| `comment_replies` | thread, author, body, created and edited at; the first reply is the comment itself |
| `audit_log` | sign-ins and failures, sharing, role changes, comments, restores, admin actions |

## 11. Version history

A version is a full encoded state saved with a name. Because a CRDT only moves
forward, **restoring** an old version does not rewind the log. It creates a
normal new edit that replaces the document's content with a copy of the old
content. Everyone connected sees the restore as a live change, offline clients
merge it like any other edit, and the restore itself can be undone by
restoring the version saved just before it (the server saves one
automatically).

## 12. Comments and suggestions

**Comments** live in Postgres (`comment_threads`, `comment_replies`), not in
the Yjs document, because they need permissions of their own (a commenter can
comment but not edit), deletion and an audit trail. A thread stores the quoted
text and two Yjs relative positions, encoded as bytes. A relative position
refers to a character by its id (client id and clock), not by offset, so it
stays attached to that character on every replica through concurrent
inserts and deletes. If all the quoted text is deleted, the two anchors meet,
the highlight disappears and the thread is shown as "text deleted" with its
quote, rather than vanishing. Every
comment route publishes a `comments` control message on Redis; each server
sends a one-byte "comments changed" message to the open editors of that
document, which fetch the list again over HTTP. Sending a signal instead of
the data keeps permission checks in one place (the HTTP routes) and the
socket protocol tiny. A thread id is always looked up together with its
document id, so a guessed id from another document gives 404.

**Suggestions** are two ProseMirror marks, `suggestionInsert` and
`suggestionDelete`, each carrying an id, the author and a time. In
Suggesting mode a small editor plugin intercepts typing, Backspace, Delete and
paste: typed text goes in with an insert mark, and "deleted" text keeps its
place with a delete mark. Deleting your own pending insertion really removes
it. Accept removes an insert mark or really deletes delete-marked text;
reject does the reverse. Since the marks are ordinary Yjs content, suggestions
merge, travel through Redis and work offline with no new protocol.

Limits: paragraph breaks, formatting and drag-and-drop are blocked while
suggesting, and paste is plain text. Commenters cannot suggest, because the
server receives opaque Yjs updates and cannot verify that an update only adds
suggestion marks; allowing it would let a modified client edit the text. A
separate Yjs type for suggestions, validated on the server, would lift both
limits.

## 13. Presence after a reconnect

Going offline takes your cursor down for others. Two things bring it back:
the client provider keeps the presence state it removed and restores it when
it reconnects, and the server lets a user's new socket take over a cursor id
still held by that same user's old socket (which may not have closed yet if
the network dropped), but only with a newer clock, and never another user's
cursor. If the server already removed the cursor, it raises the incoming
clock above the one it used for the removal and tells the client, so the
cursor is not ignored as stale. Both cases have integration tests; the
browser tests found the bug.

## 14. Observability

- Prometheus metrics: open connections, documents in memory, messages and
  bytes in and out, update apply time, flush time and batch size, Redis
  publish time, dropped viewer writes, slow consumer kicks, compactions,
  session cache hits and misses.
- Grafana dashboard provisioned from `deploy/grafana`.
- Structured JSON logs with pino; tickets and tokens are redacted.
- `/healthz` (process up) and `/readyz` (Postgres and Redis reachable) for the
  load balancer and Kubernetes.
