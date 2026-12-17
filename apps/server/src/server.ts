import { listOf, loadConfig, type Config } from './config.js';
import { createLogger } from './logger.js';
import { createMetrics } from './metrics.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { createRedis } from './redis.js';
import { Repo } from './repo.js';
import { TokenService } from './auth/jwt.js';
import { TicketStore } from './auth/tickets.js';
import { SessionCache } from './auth/session-cache.js';
import { LoginLockout } from './auth/lockout.js';
import { Bus } from './sync/bus.js';
import { Persistence } from './sync/persistence.js';
import { DocManager } from './sync/docs.js';
import { SyncServer } from './sync/conn.js';
import { buildApp } from './app.js';
import { createMailer } from './mailer.js';
import { CloseCode } from '@inkwell/protocol';

/**
 * Wires one sync server. Kept separate from index.ts so tests can start
 * several servers in one process and kill them at will.
 */
export async function createServer(overrides: Partial<Config> = {}) {
  const cfg = loadConfig(process.env, overrides);
  const log = createLogger(cfg.LOG_LEVEL, cfg.NODE_ID);
  const metrics = createMetrics(cfg.NODE_ID);
  const pool = createPool(cfg.DATABASE_URL);
  const redis = createRedis(cfg.REDIS_URL, `${cfg.NODE_ID}-cmd`);
  const pub = createRedis(cfg.REDIS_URL, `${cfg.NODE_ID}-pub`);
  const sub = createRedis(cfg.REDIS_URL, `${cfg.NODE_ID}-sub`);

  const repo = new Repo(pool);
  const tokens = new TokenService(cfg.JWT_SECRET);
  const tickets = new TicketStore(redis);
  const sessions = new SessionCache(repo, cfg.SESSION_CACHE_MS, metrics);
  const lockout = new LoginLockout(redis, cfg.LOGIN_MAX_FAILS, cfg.LOGIN_LOCK_SECONDS);
  const bus = new Bus(pub, sub, cfg.NODE_ID, log, metrics);
  const persistence = new Persistence(pool, cfg.NODE_ID);
  const touched = new Map<string, number>();
  const docs = new DocManager(bus, persistence, log, metrics, {
    flushIntervalMs: cfg.FLUSH_INTERVAL_MS,
    flushMaxUpdates: cfg.FLUSH_MAX_UPDATES,
    compactThreshold: cfg.COMPACT_THRESHOLD,
    unloadAfterMs: cfg.UNLOAD_AFTER_MS,
    // Bump documents.updated_at at most every 30 s per document.
    onFlushed: (docId) => {
      const now = Date.now();
      if ((touched.get(docId) ?? 0) + 30_000 > now) return;
      touched.set(docId, now);
      repo.touchDoc(docId).catch(() => {});
    },
  });
  const sync = new SyncServer({ docs, tickets, repo, sessions, log, metrics, pingIntervalMs: cfg.PING_INTERVAL_MS,
    allowedOrigins: listOf(cfg.WS_ALLOWED_ORIGINS ?? cfg.CORS_ORIGIN),
  });

  const ready = async () => {
    try {
      await Promise.all([pool.query('SELECT 1'), redis.ping()]);
      return !sync.draining;
    } catch {
      return false;
    }
  };

  const mailer = createMailer(cfg, log);

  const app = await buildApp({ cfg, repo, sessions, tokens, tickets, lockout, redis, bus, docs, metrics, log, ready, mailer });

  // While draining, ask the proxy to drop its keep-alive connection to this
  // node so the next request opens a fresh connection to a healthy one.
  app.addHook('onSend', async (_req, reply) => {
    if (sync.draining) reply.header('connection', 'close');
  });

  app.server.on('upgrade', (req, socket, head) => {
    sync.handleUpgrade(req, socket, head).catch((e: unknown) => {
      log.error({ err: e }, 'upgrade failed');
      socket.destroy();
    });
  });

  let stopped = false;
  return {
    cfg,
    app,
    docs,
    sync,
    pool,
    redis,
    log,
    async start(): Promise<{ port: number }> {
      await migrate(pool);
      await bus.start((e) => {
        if (e.kind === 'user') {
          sessions.forget(e.userId);
          sync.closeUser(e.userId);
        }
        else docs.onControl(e);
      });
      await app.listen({ port: cfg.PORT, host: cfg.HOST });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : cfg.PORT;
      log.info({ port }, 'sync server listening');
      return { port };
    },
    /** Graceful: flush, send clients elsewhere, flush again, close. */
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      sync.draining = true;
      // readyz now fails; give load balancers a moment to stop sending new work.
      await new Promise((r) => setTimeout(r, cfg.NODE_ENV === 'test' ? 0 : 1000));
      await docs.flushAll();
      sync.closeAll(CloseCode.ServiceRestart, 'server restarting');
      await new Promise((r) => setTimeout(r, 200));
      await docs.flushAll();
      docs.shutdown();
      sync.stop();
      await app.close();
      await Promise.allSettled([pool.end(), redis.quit(), pub.quit(), sub.quit()]);
    },
    /** Simulate a crash: drop everything without flushing. For tests only. */
    async crash(): Promise<void> {
      stopped = true;
      docs.shutdown(); // buffers are lost, exactly like a real crash
      for (const c of sync.conns) c.ws.terminate();
      sync.stop();
      app.server.closeAllConnections?.();
      await new Promise<void>((r) => app.server.close(() => r()));
      redis.disconnect();
      pub.disconnect();
      sub.disconnect();
      await pool.end().catch(() => {});
    },
  };
}

export type ServerHandle = Awaited<ReturnType<typeof createServer>>;
