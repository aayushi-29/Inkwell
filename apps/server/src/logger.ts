import pino from 'pino';

export function createLogger(level: string, nodeId: string) {
  return pino({
    level,
    base: { node: nodeId },
    // Tickets and tokens must never reach the logs.
    redact: {
      paths: ['req.headers.authorization', 'ticket', 'token', 'password', '*.password', 'req.query.ticket'],
      censor: '[redacted]',
    },
    serializers: {
      req: (req: { method?: string; url?: string }) => ({
        method: req.method,
        url: req.url?.replace(/ticket=[^&]+/, 'ticket=[redacted]'),
      }),
    },
  });
}
export type Logger = ReturnType<typeof createLogger>;
