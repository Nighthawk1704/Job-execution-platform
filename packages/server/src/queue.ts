import { pool, config } from './db.js';
import type { PoolClient } from 'pg';
import type { Job, SubmitJobInput } from '../../shared/src/index.js';

// ---------------------------------------------------------------------------
// Small helper: record an event in the append-only history table.
// ---------------------------------------------------------------------------
async function logEvent(
  client: PoolClient | typeof pool,
  jobId: string,
  kind: string,
  detail: Record<string, unknown> = {},
  workerId: string | null = null
) {
  await client.query(
    `INSERT INTO job_events (job_id, worker_id, kind, detail) VALUES ($1, $2, $3, $4)`,
    [jobId, workerId, kind, detail]
  );
}

// ---------------------------------------------------------------------------
// Submit a job. PENDING + run_after=now() means immediately claimable.
// ---------------------------------------------------------------------------
export async function submitJob(input: SubmitJobInput): Promise<Job> {
  const { type, payload = {}, priority = 0, max_attempts = 3 } = input;
  const { rows } = await pool.query<Job>(
    `INSERT INTO jobs (type, payload, priority, max_attempts)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [type, payload, priority, max_attempts]
  );
  const job = rows[0];
  await logEvent(pool, job.id, 'SUBMITTED', { type, priority });
  return job;
}

// ---------------------------------------------------------------------------
// THE CLAIM. This is the heart of the scheduler.
//
// A worker calls this to atomically grab the single best eligible job:
//   * status = PENDING and run_after <= now()  (eligible)
//   * ORDER BY priority DESC, created_at ASC    (priority, then FIFO/fairness)
//   * FOR UPDATE SKIP LOCKED                    (two workers never grab the same
//                                                row; contenders skip locked rows
//                                                instead of blocking)
// The UPDATE flips it to RUNNING and stamps the worker + lock time in the SAME
// transaction, so the claim is atomic. No external lock, no broker needed.
// ---------------------------------------------------------------------------
export async function claimJob(workerId: string): Promise<Job | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query<Job>(
      `WITH next AS (
         SELECT id FROM jobs
         WHERE status = 'PENDING' AND run_after <= now()
         ORDER BY priority DESC, created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE jobs j
       SET status = 'RUNNING',
           worker_id = $1,
           locked_at = now(),
           heartbeat_at = now(),
           attempts = j.attempts + 1,
           progress = 0,
           updated_at = now()
       FROM next
       WHERE j.id = next.id
       RETURNING j.*`,
      [workerId]
    );

    const job = rows[0] ?? null;

    if (job) {
      await client.query(
        `UPDATE workers SET current_job_id = $1, last_heartbeat_at = now() WHERE id = $2`,
        [job.id, workerId]
      );
      await logEvent(client, job.id, 'CLAIMED', { attempt: job.attempts }, workerId);
    }

    await client.query('COMMIT');
    return job;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Worker reports progress. Doubles as a per-job heartbeat: refreshing
// heartbeat_at is what keeps the reaper from reclaiming this job.
// ---------------------------------------------------------------------------
export async function reportProgress(
  jobId: string,
  workerId: string,
  progress: number
): Promise<void> {
  const { rowCount } = await pool.query(
    `UPDATE jobs
     SET progress = $1, heartbeat_at = now(), updated_at = now()
     WHERE id = $2 AND worker_id = $3 AND status = 'RUNNING'`,
    [Math.max(0, Math.min(100, progress)), jobId, workerId]
  );
  // If rowCount is 0 the job was reclaimed out from under this worker (it died
  // and came back, or the reaper moved it). The worker should stop; we don't
  // error here, the worker checks ownership on completion.
  if (rowCount) {
    await pool.query(`UPDATE workers SET last_heartbeat_at = now() WHERE id = $1`, [
      workerId,
    ]);
  }
}

// ---------------------------------------------------------------------------
// Success. Guarded by worker_id so a worker that lost ownership (was reaped)
// can't mark a job it no longer owns as done.
// ---------------------------------------------------------------------------
export async function completeJob(
  jobId: string,
  workerId: string,
  result: Record<string, unknown>
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<Job>(
      `UPDATE jobs
       SET status = 'SUCCEEDED', result = $1, progress = 100,
           finished_at = now(), updated_at = now(), last_error = NULL
       WHERE id = $2 AND worker_id = $3 AND status = 'RUNNING'
       RETURNING *`,
      [result, jobId, workerId]
    );
    const job = rows[0];
    if (job) {
      await client.query(
        `UPDATE workers
         SET current_job_id = NULL, jobs_completed = jobs_completed + 1,
             last_heartbeat_at = now()
         WHERE id = $1`,
        [workerId]
      );
      await logEvent(client, jobId, 'SUCCEEDED', { result }, workerId);
    }
    await client.query('COMMIT');
    return Boolean(job);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Failure. Either schedule a retry with exponential backoff, or send to the
// dead-letter terminal FAILED state once attempts are exhausted.
// ---------------------------------------------------------------------------
function backoffMs(attempts: number): number {
  // 1s, 2s, 4s, 8s ... capped at 30s, with light jitter.
  const base = Math.min(30_000, 1000 * 2 ** (attempts - 1));
  return base + Math.floor(Math.random() * 500);
}

export async function failJob(
  jobId: string,
  workerId: string,
  errorMsg: string
): Promise<{ retried: boolean } | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Re-read with a lock so the attempts/max_attempts decision is consistent.
    const { rows } = await client.query<Job>(
      `SELECT * FROM jobs WHERE id = $1 AND worker_id = $2 AND status = 'RUNNING' FOR UPDATE`,
      [jobId, workerId]
    );
    const job = rows[0];
    if (!job) {
      await client.query('ROLLBACK');
      return null; // lost ownership; reaper already handled it
    }

    const canRetry = job.attempts < job.max_attempts;
    if (canRetry) {
      const delay = backoffMs(job.attempts);
      await client.query(
        `UPDATE jobs
         SET status = 'PENDING', worker_id = NULL, locked_at = NULL,
             heartbeat_at = NULL, progress = 0, last_error = $1,
             run_after = now() + ($2::int * interval '1 millisecond'),
             updated_at = now()
         WHERE id = $3`,
        [errorMsg, delay, jobId]
      );
      await logEvent(
        client,
        jobId,
        'RETRY_SCHEDULED',
        { attempt: job.attempts, max: job.max_attempts, delay_ms: delay, error: errorMsg },
        workerId
      );
    } else {
      await client.query(
        `UPDATE jobs
         SET status = 'FAILED', last_error = $1, finished_at = now(), updated_at = now()
         WHERE id = $2`,
        [errorMsg, jobId]
      );
      await logEvent(
        client,
        jobId,
        'FAILED',
        { attempts: job.attempts, error: errorMsg },
        workerId
      );
    }

    await client.query(
      `UPDATE workers SET current_job_id = NULL, last_heartbeat_at = now() WHERE id = $1`,
      [workerId]
    );
    await client.query('COMMIT');
    return { retried: canRetry };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// THE REAPER. Failure recovery for crashed workers.
//
// Two responsibilities, run on an interval:
//   1. Mark workers DEAD if they haven't pinged within workerDeadAfterMs.
//   2. Find RUNNING jobs whose per-job heartbeat is stale (worker crashed
//      mid-execution) and push them back to PENDING so another worker claims
//      them. attempts was already incremented at claim time, so a job that
//      keeps crashing workers will eventually hit max_attempts -> FAILED and
//      not loop forever.
// ---------------------------------------------------------------------------
export async function runReaperOnce(): Promise<{
  workersKilled: number;
  jobsReclaimed: number;
}> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const killed = await client.query(
      `UPDATE workers
       SET status = 'DEAD'
       WHERE status = 'ALIVE'
         AND last_heartbeat_at < now() - ($1::int * interval '1 millisecond')
       RETURNING id`,
      [config.workerDeadAfterMs]
    );

    // Reclaim orphaned RUNNING jobs. We lock the rows we touch with SKIP LOCKED
    // so the reaper never fights a live worker that's mid-update.
    const reclaimed = await client.query<Job>(
      `WITH orphaned AS (
         SELECT id FROM jobs
         WHERE status = 'RUNNING'
           AND heartbeat_at < now() - ($1::int * interval '1 millisecond')
         FOR UPDATE SKIP LOCKED
       )
       UPDATE jobs j
       SET status = CASE WHEN j.attempts >= j.max_attempts THEN 'FAILED'::job_status
                         ELSE 'PENDING'::job_status END,
           worker_id = NULL,
           locked_at = NULL,
           heartbeat_at = NULL,
           progress = 0,
           last_error = 'worker timed out (no heartbeat); reclaimed',
           finished_at = CASE WHEN j.attempts >= j.max_attempts THEN now() ELSE NULL END,
           run_after = now(),
           updated_at = now()
       FROM orphaned
       WHERE j.id = orphaned.id
       RETURNING j.id, j.status, j.attempts, j.max_attempts`,
      [config.heartbeatTimeoutMs]
    );

    for (const row of reclaimed.rows as any[]) {
      await logEvent(client, row.id, 'RECLAIMED', {
        new_status: row.status,
        attempts: row.attempts,
        max_attempts: row.max_attempts,
      });
    }

    await client.query('COMMIT');
    return {
      workersKilled: killed.rowCount ?? 0,
      jobsReclaimed: reclaimed.rowCount ?? 0,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Worker registration + standalone heartbeat (separate from per-job heartbeat).
// ---------------------------------------------------------------------------
export async function registerWorker(
  id: string,
  meta: Record<string, unknown>
): Promise<void> {
  await pool.query(
    `INSERT INTO workers (id, meta, status, last_heartbeat_at, registered_at)
     VALUES ($1, $2, 'ALIVE', now(), now())
     ON CONFLICT (id) DO UPDATE
       SET status = 'ALIVE', last_heartbeat_at = now(), meta = EXCLUDED.meta`,
    [id, meta]
  );
}

export async function heartbeatWorker(id: string): Promise<void> {
  await pool.query(
    `UPDATE workers SET last_heartbeat_at = now(),
        status = CASE WHEN status = 'DEAD' THEN 'ALIVE' ELSE status END
     WHERE id = $1`,
    [id]
  );
}

export async function cancelJob(jobId: string): Promise<boolean> {
  // Only cancellable while still queued. Running jobs would need cooperative
  // cancellation; out of scope, and we say so honestly in the docs.
  const { rowCount } = await pool.query(
    `UPDATE jobs SET status = 'CANCELED', finished_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'PENDING'`,
    [jobId]
  );
  if (rowCount) await logEvent(pool, jobId, 'CANCELED', {});
  return Boolean(rowCount);
}
