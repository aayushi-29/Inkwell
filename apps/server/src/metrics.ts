import client from 'prom-client';

export function createMetrics(nodeId: string) {
  const registry = new client.Registry();
  registry.setDefaultLabels({ node: nodeId });
  client.collectDefaultMetrics({ register: registry });

  const m = {
    registry,
    connections: new client.Gauge({ name: 'inkwell_ws_connections', help: 'Open WebSocket connections', registers: [registry] }),
    docsLoaded: new client.Gauge({ name: 'inkwell_docs_in_memory', help: 'Documents held in memory', registers: [registry] }),
    messagesIn: new client.Counter({ name: 'inkwell_ws_messages_in_total', help: 'Messages received from clients', labelNames: ['type'], registers: [registry] }),
    messagesOut: new client.Counter({ name: 'inkwell_ws_messages_out_total', help: 'Messages sent to clients', registers: [registry] }),
    bytesIn: new client.Counter({ name: 'inkwell_ws_bytes_in_total', help: 'Bytes received from clients', registers: [registry] }),
    bytesOut: new client.Counter({ name: 'inkwell_ws_bytes_out_total', help: 'Bytes sent to clients', registers: [registry] }),
    applySeconds: new client.Histogram({ name: 'inkwell_update_apply_seconds', help: 'Time to apply a client sync message', buckets: [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05], registers: [registry] }),
    flushSeconds: new client.Histogram({ name: 'inkwell_flush_seconds', help: 'Time to write one batch to Postgres', buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.5], registers: [registry] }),
    flushBatch: new client.Histogram({ name: 'inkwell_flush_batch_updates', help: 'Updates merged per Postgres write', buckets: [1, 2, 5, 10, 25, 50, 100, 200], registers: [registry] }),
    flushErrors: new client.Counter({ name: 'inkwell_flush_errors_total', help: 'Failed Postgres writes (retried)', registers: [registry] }),
    publishSeconds: new client.Histogram({ name: 'inkwell_redis_publish_seconds', help: 'Time to publish to Redis', buckets: [0.0005, 0.001, 0.005, 0.01, 0.05], registers: [registry] }),
    busIn: new client.Counter({ name: 'inkwell_bus_messages_in_total', help: 'Messages received from other servers', labelNames: ['type'], registers: [registry] }),
    droppedViewerWrites: new client.Counter({ name: 'inkwell_viewer_writes_dropped_total', help: 'Updates from read only connections that were dropped', registers: [registry] }),
    kicks: new client.Counter({ name: 'inkwell_ws_kicks_total', help: 'Connections closed by the server', labelNames: ['reason'], registers: [registry] }),
    compactions: new client.Counter({ name: 'inkwell_compactions_total', help: 'Log compactions', registers: [registry] }),
    rejectedUpgrades: new client.Counter({ name: 'inkwell_ws_rejected_upgrades_total', help: 'WebSocket upgrades refused', labelNames: ['reason'], registers: [registry] }),
    sessionCache: new client.Counter({ name: 'inkwell_session_cache_total', help: 'Session checks by result (hit, miss, shared in-flight query)', labelNames: ['result'], registers: [registry] }),
    authEvents: new client.Counter({ name: 'inkwell_auth_events_total', help: 'Security relevant auth outcomes', labelNames: ['event'], registers: [registry] }),
    docLoadSeconds: new client.Histogram({ name: 'inkwell_doc_load_seconds', help: 'Time to load a document from Postgres', buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1], registers: [registry] }),
  };
  return m;
}
export type Metrics = ReturnType<typeof createMetrics>;
