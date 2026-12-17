# Interview notes for Inkwell

## The 30 second pitch

"I built a Google Docs style collaborative editor in TypeScript. Several people
edit the same document live, see each other's cursors, and can keep typing
offline; everything merges without conflicts because the document is a CRDT
(Yjs). Behind it are stateless Node sync servers behind a consistent-hashing
load balancer, Redis to fan out edits between servers, and Postgres as an
append-only log with group commit. It has two-level role-based access control
(workspace admin/member/guest and document owner/editor/viewer), revocable
sessions, account lockout and per-IP limits at the load balancer. I load tested it with 1,000 simulated
editors, killed servers mid-run, and checked every replica ended identical to
the database. The most interesting bugs were a compaction race that could
silently delete an edit and a load balancer setting that froze editors for 37
seconds during a rolling restart."

## Numbers to remember

- 73 unit and integration tests, including property-based convergence tests
  (300 random histories each) and multi-server integration tests on real
  Postgres and Redis, plus 10 Playwright browser tests.
- 1,000 concurrent editors on 3 servers: about 1,900 edits/s in and 17,000
  deliveries/s out, p50 31 ms, p99 248 ms, on one shared 4-core VM.
- Gateway: 50 open WebSockets per IP (the 51st gets 429); a 40-request
  sign-in burst lets 11 through; a faked client IP is still limited at the
  21st attempt.
- `kill -9` of a server under load: 0 lost edits, every document converged
  1.7 s after the run.
- Rolling restart: worst pause 37 s before the gateway fix, 0.9 s after; 2.5 s
  after adding the per-request session check; 1.3 to 2.2 s with a 5 s session
  cache (93% hit rate). Target was under 1 s, not met: 13 of 325,000
  deliveries took over 1 s, all during the hand-over.
- Browser tests found 3 bugs that 73 other tests missed.
- A keystroke is a 20 to 40 byte update; group commit batches 100 ms of them
  into one insert.

## Questions you are likely to get

**Why a CRDT instead of operational transform?**
OT needs one server to put every operation in a single order and transform
concurrent ones against each other. That makes offline editing and multiple
servers hard. A CRDT's merge is commutative, associative and idempotent: apply
updates in any order, any number of times, and every replica reaches the same
state. That is exactly what lets me run several servers, replay updates after
a crash, and merge long offline sessions.

**Why Yjs and not Automerge?**
Mature TipTap/ProseMirror binding, compact binary encoding, a built-in
awareness protocol for cursors, and speed. Automerge's full history is nicer;
I covered history with saved snapshots instead.

**How does a CRDT text merge work, roughly?**
Each inserted character gets a unique id (client id + counter) and remembers
which character it was inserted after. Concurrent inserts at the same spot are
ordered by a deterministic rule, so everyone picks the same order. Deletes
mark items as deleted (tombstones) instead of removing them, so a late insert
that refers to a deleted character still knows where to go.

**What happens if a server crashes before it writes to Postgres?**
Those edits are still on the clients. On reconnect the Yjs sync handshake runs
both ways: the client sends its state vector and the server replies with what
the client lacks, then the server sends its state vector and the client
replies with what the server lacks, which includes the edits lost in the
crash. The handshake doubles as a repair protocol. There is a test for it.

**What if the author closes their laptop right after the crash?**
Another editor of the same document, or another server that received the edit
through Redis, still has it. Every server that holds a document persists what
it sees. Test: "another server that saw the edit persists it even if the
author never returns".

**Why do you need Redis if you have consistent hashing?**
Hashing makes it likely, not certain, that all editors of a document are on
one server. During deploys, after crashes or when servers are added, editors
of one document are split across servers. Redis keeps them in sync; the
handshake repairs anything Redis drops.

**Tell me about the compaction race.**
Compaction merges the log into a snapshot. The naive delete is
`WHERE id <= max_merged_id`. But bigserial ids are assigned at insert, not at
commit, so a transaction holding id 41 can commit after the compactor read up
to id 45. The range delete then removes row 41 without it being in the
snapshot. I delete exactly the ids I merged, inside the same transaction as
the snapshot write, and use an advisory lock so only one server compacts a
document. A test shows the naive version losing a row and the fixed version
surviving 8 concurrent writers.

**Tell me about the rolling restart problem.**
Under load, restarting servers one by one made Nginx return "no live
upstreams" to 17,523 reconnects and froze editors for up to 37 seconds. Every
refused connection counted toward `max_fails`, Nginx marked whole servers down
for 5 s, and those windows overlapped until no server was "up". I changed it
so a failed connect only moves that one request to the next server on the
ring, a draining server's 503 is retried elsewhere, names are re-resolved,
and the server marks itself not ready and closes keep-alive connections
before it drains. Worst pause afterwards: 0.9 s. Lesson: health checking has
to match the traffic shape; reconnect storms after a restart are exactly when
passive health checks misfire.

**How do you enforce permissions when the client is just sending binary updates?**
Auth happens before the WebSocket upgrade with a single-use ticket bound to
user and document. The server knows each connection's role and drops update
messages from viewers, whatever the UI does. Presence messages are rewritten
with the authenticated name, and a connection cannot speak for another
connection's client id. Role changes and deletes are broadcast to every
server over Redis and applied to live connections.

**What stops one bad client from hurting everyone?**
1 MB message limit, a token bucket of 200 messages/s per connection, a 16 KB
presence limit, and slow consumers (more than 4 MB buffered) are disconnected
rather than allowed to grow server memory.

**Where does this design stop scaling?**
One very hot document is bound to one CPU core on the server that holds it.
Next steps would be servers that relay without holding a document in memory
(state only in the store, like y-redis), and Redis Streams instead of pub/sub
for replay. The persist-everything policy also costs duplicate writes when a
document is open on several servers; a lease-based single writer would fix
that.

**Explain your RBAC design.**
Two layers. Workspace roles say what you can do in the workspace (admin,
member, guest); document roles say what you can do in one document (owner,
editor, viewer). The code checks named permissions like `doc.share`, not role
names, and the matrix lives in one shared file, so the server, the UI and the
tests read the same table. It is deny by default: an unknown role gets
nothing, and a test checks that. Admins deliberately can't read other
people's documents; they can only take one down. Two edge cases I handled:
the last admin can't be demoted (checked under a lock so two admins can't
demote each other at once), and role changes reach people who already have
the document open, through Redis, in the middle of a session.

**JWTs are stateless. How do you revoke one?**
Each user has a token version, and the token carries the version it was
issued with. Every request compares the two. Sign out everywhere, suspension
and role changes bump the version, so every older token dies at once on
every server. Open WebSockets are closed through a Redis message. The cost is
one indexed lookup per request; the next step is a short per-server cache
cleared by that same Redis message.

**Tell me about the X-Forwarded-For bug.**
The servers rate limit sign-ins per IP, and behind a load balancer they read
the IP from `X-Forwarded-For`. I set the gateway to overwrite that header,
and wrote a check that sends sign-ins with a fake header. It was never
limited. Nginx only inherits `proxy_set_header` from the server block if the
location sets none of its own, and my locations all set `Connection`, so the
client's fake header went straight through. Fixed by setting it in every
location, and by making the servers trust forwarded headers only from the
gateway's own address, so even a request sent straight to a server port
can't fake its IP. The lesson: I only found it because I tested the security
property from the outside instead of reading the config.

**How does account lockout avoid leaking which emails exist?**
Failures are counted per email whether or not the account exists, and the
messages are identical. A suspended account only says so after the right
password, so a guesser learns nothing.

**What does the load balancer do besides spreading load?**
It keeps every editor of a document on the same server (consistent hashing on
the document id), moves a connection to the next server if one is
restarting, and enforces per-IP limits: sign-in rate, API rate, new and open
WebSockets. It is also the trust boundary for client IPs.

**How do comments stay attached to the right text?**
A comment stores two Yjs relative positions, not offsets. A relative position
names a character by its id (client id + clock), so it stays on that
character whatever is inserted or deleted before it, on any replica. The
comment itself lives in Postgres because it needs its own permissions and an
audit trail; when it changes, a small message goes through Redis to every
server and the open editors fetch the list again.

**How does suggestion mode work, and why can't commenters suggest?**
In Suggesting mode the editor intercepts typing and deleting: inserted text
gets an "insertion" mark, deleted text gets a "deletion" mark instead of being
removed. Those marks are ordinary Yjs content, so suggestions merge and work
offline for free. Accept removes the mark (or really deletes the text). The
catch: the server only sees binary Yjs updates and cannot cheaply prove an
update only adds suggestion marks, so a commenter sending updates could
change the text with a modified client. So only editors may suggest; the fix
is a separate Yjs type for suggestions that the server can validate.

**Why a session cache, and isn't it a security hole?**
Every request checked the user's token version in Postgres, so a rolling
restart (hundreds of reconnects at once) hit Postgres hard. Each server now
keeps the answer for 5 s. It is not a hole because revocation does not wait
for the 5 s: the same Redis message that closes a suspended user's editors
also clears their cache entry on every server. A lookup already in flight
when the clear arrives is not cached (a generation counter), which a unit
test checks.

**What did the browser tests find?**
Three real bugs: the status could say "Connecting" forever (the page
subscribed to events after the provider had already connected); cursors did
not come back after a browser went offline (restoring presence used a call
that does nothing on an empty state, and the server refused the new socket's
cursor while the stale socket still "owned" it); and a signed-out user could
be stuck on a stale page. Lesson: protocol-level tests can't see the glue
between the library and the UI.

**What would you test next?**
Firefox and WebKit, and a long manual session. Then documents handed over
between servers without a reconnect, to get the rolling restart under 1 s.

## Be ready to be honest about

- Load numbers are from one VM shared by servers, databases and the load
  generator, so they show behaviour, not capacity.
- The Helm chart was linted and rendered, not installed on a cluster; the
  ingress rate-limit annotations and NetworkPolicy are untested.
- Browser tests run only in headless Chromium.
- The session cache helped the rolling restart but did not reach the 1 s
  target; the remaining pause is the reconnect and document load itself.
- Suggestions are text only, and commenters cannot suggest (explained above).
- The CI file was not run on GitHub.
