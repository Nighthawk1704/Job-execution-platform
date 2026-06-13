import { Pool } from 'pg';

export const config = {
  databaseUrl:
    process.env.DATABASE_URL ??
    'postgres://jobexec:jobexec@localhost:5432/jobexec',
  // A job whose worker hasn't heartbeat within this window is considered
  // orphaned and gets reclaimed by the reaper.
  heartbeatTimeoutMs: Number(process.env.HEARTBEAT_TIMEOUT_MS ?? 15_000),
  // A worker that hasn't pinged within this window is marked DEAD.
  workerDeadAfterMs: Number(process.env.WORKER_DEAD_AFTER_MS ?? 15_000),
  reaperIntervalMs: Number(process.env.REAPER_INTERVAL_MS ?? 5_000),
  port: Number(process.env.PORT ?? 4000),
};

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.PG_POOL_MAX ?? 10),
});

pool.on('error', (err) => {
  // A pooled client errored while idle; log and let pg recycle it.
  console.error('[pg] idle client error:', err.message);
});
