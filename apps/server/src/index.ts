import { createServer } from './server.js';

const server = await createServer();
await server.start();

let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.log.info({ sig }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 15_000);
    server
      .stop()
      .then(() => {
        clearTimeout(force);
        process.exit(0);
      })
      .catch((e: unknown) => {
        server.log.error({ err: e }, 'shutdown failed');
        process.exit(1);
      });
  });
}
