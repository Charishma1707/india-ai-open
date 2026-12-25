import pg from 'pg';
import { readFileSync } from 'node:fs';
import { config } from '../config.ts';

// numeric -> JS number (totals are small, 2dp)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.PG_POOL_MAX ?? 20),
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
});

export type Tx = pg.PoolClient;

export async function query<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = []): Promise<T[]> {
  const r = await pool.query<T>(text, params);
  return r.rows;
}

/** Run fn in a transaction. Retries on serialization failures / deadlocks. */
export async function tx<T>(fn: (c: Tx) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if ((err?.code === '40P01' || err?.code === '40001') && attempt < retries) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

export async function migrate(): Promise<void> {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(424242)');
    await c.query(sql);
  } finally {
    await c.query('SELECT pg_advisory_unlock(424242)').catch(() => {});
    c.release();
  }
}
