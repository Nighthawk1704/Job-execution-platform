-- ============================================================================
-- Distributed Job Execution Platform — Schema
-- ============================================================================
-- Design notes:
--   * The "queue" is just the `jobs` table. We don't run a separate broker
--     (Redis/RabbitMQ). Postgres gives us transactional state + atomic claiming
--     via SELECT ... FOR UPDATE SKIP LOCKED, which is enough for this scale and
--     keeps job state and queue state consistent in one store.
--   * Job lifecycle is an explicit state machine. Every transition is appended
--     to job_events, which gives us execution history for free.
-- ============================================================================

-- Job lifecycle states. Edges:
--   PENDING -> RUNNING            (a worker atomically claims it)
--   RUNNING -> SUCCEEDED          (worker reports success)
--   RUNNING -> PENDING            (retryable failure OR reaper reclaim, attempts++)
--   RUNNING -> FAILED             (failure with no attempts left -> dead letter)
--   PENDING -> CANCELED           (user cancels before it runs)
DO $$ BEGIN
  CREATE TYPE job_status AS ENUM (
    'PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELED'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS workers (
  id               TEXT PRIMARY KEY,            -- worker-supplied stable id (e.g. hostname-pid)
  status           TEXT NOT NULL DEFAULT 'ALIVE', -- ALIVE | DEAD (set by reaper)
  registered_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  current_job_id   UUID,                        -- denormalized: what it's working on (nullable)
  jobs_completed   INTEGER NOT NULL DEFAULT 0,
  meta             JSONB NOT NULL DEFAULT '{}'  -- hostname, pid, capacity, etc.
);

CREATE TABLE IF NOT EXISTS jobs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type           TEXT NOT NULL,                 -- which handler runs it (e.g. 'sleep', 'fib')
  payload        JSONB NOT NULL DEFAULT '{}',
  priority       INTEGER NOT NULL DEFAULT 0,    -- higher = scheduled sooner
  status         job_status NOT NULL DEFAULT 'PENDING',

  attempts       INTEGER NOT NULL DEFAULT 0,    -- how many times we've started it
  max_attempts   INTEGER NOT NULL DEFAULT 3,

  -- scheduling: a job is only claimable when now() >= run_after.
  -- Used for retry backoff (push run_after into the future on failure).
  run_after      TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- assignment / liveness
  worker_id      TEXT REFERENCES workers(id) ON DELETE SET NULL,
  locked_at      TIMESTAMPTZ,                   -- when a worker claimed it (RUNNING since)
  heartbeat_at   TIMESTAMPTZ,                   -- last progress heartbeat from the worker on THIS job

  -- progress + results
  progress       INTEGER NOT NULL DEFAULT 0,    -- 0..100
  result         JSONB,
  last_error     TEXT,

  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ
);

-- The claim query orders by priority then age and filters on status+run_after.
-- This partial index keeps that hot path fast as the table grows.
CREATE INDEX IF NOT EXISTS idx_jobs_claimable
  ON jobs (priority DESC, created_at ASC)
  WHERE status = 'PENDING';

-- The reaper scans RUNNING jobs to find ones whose worker went silent.
CREATE INDEX IF NOT EXISTS idx_jobs_running
  ON jobs (status) WHERE status = 'RUNNING';

CREATE INDEX IF NOT EXISTS idx_workers_heartbeat ON workers (last_heartbeat_at);

-- Append-only execution history. One row per state transition / notable event.
CREATE TABLE IF NOT EXISTS job_events (
  id         BIGSERIAL PRIMARY KEY,
  job_id     UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  worker_id  TEXT,
  kind       TEXT NOT NULL,        -- SUBMITTED | CLAIMED | PROGRESS | SUCCEEDED | FAILED | RETRY_SCHEDULED | RECLAIMED | CANCELED
  detail     JSONB NOT NULL DEFAULT '{}',
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_job_events_job ON job_events (job_id, at);
