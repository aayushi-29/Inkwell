import pg from 'pg';

export function createPool(url: string, max = 20): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000 });
  return pool;
}
export type Pool = pg.Pool;
