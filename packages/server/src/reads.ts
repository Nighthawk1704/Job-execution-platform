import { pool } from './db.js';
import type { Job, Worker, JobEvent } from '../../shared/src/index.js';

export async function listJobs(opts: {
  status?: string;
  limit?: number;
}): Promise<Job[]> {
  const limit = Math.min(opts.limit ?? 100, 500);
  if (opts.status) {
    const { rows } = await pool.query<Job>(
      `SELECT * FROM jobs WHERE status = $1 ORDER BY created_at DESC LIMIT $2`,
      [opts.status, limit]
    );
    return rows;
  }
  const { rows } = await pool.query<Job>(
    `SELECT * FROM jobs ORDER BY created_at DESC LIMIT $1`,
    [limit]
  );
  return rows;
}

export async function getJob(
  id: string
): Promise<{ job: Job; events: JobEvent[] } | null> {
  const { rows } = await pool.query<Job>(`SELECT * FROM jobs WHERE id = $1`, [id]);
  if (!rows[0]) return null;
  const events = await pool.query<JobEvent>(
    `SELECT * FROM job_events WHERE job_id = $1 ORDER BY at ASC, id ASC`,
    [id]
  );
  return { job: rows[0], events: events.rows };
}

export async function listWorkers(): Promise<Worker[]> {
  const { rows } = await pool.query<Worker>(
    `SELECT * FROM workers ORDER BY registered_at ASC`
  );
  return rows;
}

export async function getMetrics() {
  const byStatus = await pool.query<{ status: string; count: string }>(
    `SELECT status, count(*)::text FROM jobs GROUP BY status`
  );
  const workers = await pool.query<{ alive: string; total: string }>(
    `SELECT
       count(*) FILTER (WHERE status = 'ALIVE')::text AS alive,
       count(*)::text AS total
     FROM workers`
  );
  const throughput = await pool.query<{ count: string }>(
    `SELECT count(*)::text FROM jobs
     WHERE status = 'SUCCEEDED' AND finished_at > now() - interval '1 minute'`
  );
  const avgWait = await pool.query<{ avg: string | null }>(
    `SELECT avg(extract(epoch from (locked_at - created_at)))::text AS avg
     FROM jobs WHERE locked_at IS NOT NULL`
  );

  const counts: Record<string, number> = {
    PENDING: 0,
    RUNNING: 0,
    SUCCEEDED: 0,
    FAILED: 0,
    CANCELED: 0,
  };
  for (const r of byStatus.rows) counts[r.status] = Number(r.count);

  return {
    jobs: counts,
    workers: {
      alive: Number(workers.rows[0]?.alive ?? 0),
      total: Number(workers.rows[0]?.total ?? 0),
    },
    completedLastMinute: Number(throughput.rows[0]?.count ?? 0),
    avgWaitSeconds: avgWait.rows[0]?.avg ? Number(avgWait.rows[0].avg) : null,
  };
}
