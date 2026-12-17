# Deploying a public demo (Render + Neon + Upstash, all free, no card)

This is a scaled-down deployment path for a portfolio/placement demo link. It
is **not** the architecture described in the main README and `results/` —
those numbers come from the full 3-server + Nginx + Redis pub/sub + Postgres
stack in `docker-compose.yml` / `deploy/helm`, which stays the authoritative
proof of the distributed-systems design. This path runs **one** sync server,
because that is what fits a free host, and serves the built web app from that
same process (`Dockerfile.render`, `render.yaml`) instead of the Nginx
gateway in `deploy/nginx`.

Three accounts, none of which ask for a card: GitHub (you likely have this),
Neon (Postgres), Upstash (Redis), Render (hosting). Total time: ~10 minutes,
most of it waiting for the first build.

## 1. Push the repo to GitHub

```bash
git init   # if this isn't already a git repo
git add -A
git commit -m "Prepare single-instance deploy (Render/Neon/Upstash)"
```
Create an empty repo on github.com, then:
```bash
git remote add origin https://github.com/<you>/inkwell.git
git push -u origin main
```

## 2. Create the database — Neon (free, permanent, no card)

1. Go to **neon.tech** → sign up (GitHub sign-in is fastest).
2. Create a project (any name/region).
3. On the project dashboard, copy the **connection string** — it looks like
   `postgres://<user>:<password>@<host>/<db>?sslmode=require`.
4. Keep this tab open; you'll paste this into Render in step 4.

Neon's free plan has no time limit and needs no card.

## 3. Create the cache — Upstash (free, no card)

1. Go to **upstash.com** → sign up.
2. Create a Redis database (any name/region — pick one close to Render's,
   e.g. both in `us-east`, to keep latency low).
3. On the database page, copy the connection string. ioredis (which this
   server uses) accepts either:
   - the `rediss://` TLS URL Upstash shows under "Connect" → "ioredis" / "Node", or
   - the plain `redis://` one — Upstash's free tier supports both.
   Use the `rediss://...` one if you see both; it's TLS.

## 4. Deploy on Render (free, no card)

1. Go to **render.com** → sign up with GitHub.
2. Click **New** → **Blueprint**, pick this repo. Render reads `render.yaml`
   at the repo root and proposes one service, `inkwell`, built from
   `Dockerfile.render`.
3. Before the first deploy, open the service's **Environment** tab and set:
   - `DATABASE_URL` → the Neon connection string from step 2
   - `REDIS_URL` → the Upstash connection string from step 3
   - `ADMIN_EMAILS` → the email you'll sign up with (becomes a workspace admin)
   (`JWT_SECRET` is already set to auto-generate; leave it.)
4. Click **Deploy**. The first build takes a few minutes (it builds both the
   server and the web app from source — see `Dockerfile.render`).
5. Once live, Render shows the service's URL, e.g.
   `https://inkwell-xxxx.onrender.com`. Open the **Environment** tab again and
   set `CORS_ORIGIN` to that exact URL (replacing the placeholder in
   `render.yaml`), then save — Render redeploys automatically with the new
   value.
6. Open the URL. Sign up with the email you put in `ADMIN_EMAILS`. You'll be
   asked to confirm that address before you can sign in (see below), then you
   can create a document and have a working, shareable link.

### Optional: real verification and password-reset emails

A new account has to confirm its email before it can sign in, and "forgot
password" sends a reset link the same way. Both work without any extra setup
— with no email provider configured, the link comes back in the page itself
instead of an inbox, so there's nothing to add for a demo. To send real email
instead, add one more environment variable:

   - `RESEND_API_KEY` → an API key from [resend.com](https://resend.com) (free
     plan, no card). Leave `MAIL_FROM` unset to send from its shared test
     address, or set it to a domain you've verified with Resend.

## What's different from the full architecture, and why

| | Full stack (`docker-compose.yml`) | This demo (`render.yaml`) |
|---|---|---|
| Sync servers | 3, behind Nginx | 1 |
| Redis | Fan-out between servers + rate limiting | Only rate limiting, lockout, WS tickets (no fan-out needed with 1 server) |
| Static web app | Served by Nginx | Served by the same Fastify process (`STATIC_DIR`) |
| Postgres | Local container | Neon (managed, free, persists across restarts) |
| Load-tested numbers | Yes, see `results/` | Not re-run here — this is a demo link, not a benchmark environment |

Render's free web service sleeps after 15 minutes without traffic and takes
about a minute to wake on the next request — mention that if a reviewer asks
why the first load is slow. This doesn't affect the project's technical
substance, which is documented in the main README.

## Rolling back to the full stack locally

Nothing above changes `docker-compose.yml`, `deploy/nginx`, or `deploy/helm`.
`docker compose up --build` still runs the complete, load-tested 3-server
architecture exactly as before.
