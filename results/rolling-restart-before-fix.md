# Rolling restart, before the gateway fix (recorded by hand from the run)

Same load (60 docs x 8 clients, 2 edits/s each, 50 s), restarting sync1, sync2,
sync3 five seconds apart, with the original Nginx upstreams
(`max_fails=2 fail_timeout=5s`, names resolved once at start-up).

- 17,523 WebSocket upgrades answered 502 "no live upstreams" by Nginx
- worst edit propagation 37,373 ms, delivery ratio 0.298, 496 reconnects
- with the old fixed 3 s settle, all 60 documents were still mid-reconnect
  when the check ran (reported as 60 diverged / 47 different from server)

Cause: each refused connect during a restart counted toward max_fails, Nginx
marked whole servers down for 5 s at a time, and overlapping windows left no
server "up", so every reconnect failed instantly until a window expired.
Fix: `max_fails=0` (a failed connect only moves that request to the next node
on the hash ring), retry a draining node's 503 on the next node, re-resolve
names (`resolve`), and have the server send `Connection: close` while draining.
The load test now also waits for every client to reconnect before checking
convergence, instead of a fixed 3 s.
After the fix: see rolling-restart.json (max 925 ms, 0 diverged, 1 visible 5xx).
