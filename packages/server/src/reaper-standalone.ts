import { config, pool } from './db.js';
import { runReaperOnce } from './queue.js';

// Run the reaper as its own process. This is the production-style deployment:
// it survives API restarts and can be scaled/monitored independently.
console.log(
  `[reaper] standalone start, interval=${config.reaperIntervalMs}ms, ` +
    `heartbeatTimeout=${config.heartbeatTimeoutMs}ms`
);

const timer = setInterval(async () => {
  try {
    const r = await runReaperOnce();
    if (r.jobsReclaimed || r.workersKilled) {
      console.log(
        `[reaper] reclaimed ${r.jobsReclaimed} job(s), marked ${r.workersKilled} worker(s) dead`
      );
    }
  } catch (e) {
    console.error('[reaper] error:', (e as Error).message);
  }
}, config.reaperIntervalMs);

const shutdown = async () => {
  clearInterval(timer);
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
