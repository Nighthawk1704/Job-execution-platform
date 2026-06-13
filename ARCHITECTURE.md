# Architecture

## The one hard problem

Every feature in this system serves a single hard problem: **execute work
reliably when workers can die at any moment.** Scheduling, heartbeats, retries,
recovery, and history all exist to make that one guarantee hold. The design is
organized around assuming workers crash constantly, so the "happy path" and the
"crash path" are the same code path.

## Components

| Component | Responsibility |
|-----------|----------------|
| **API server** (Fastify) | Accepts job submissions, serves the worker protocol (claim / heartbeat / progress / complete / fail), serves dashboard reads. |
| **Postgres** | Single source of truth. Holds job state **and** acts as the queue. |
| **Workers** (standalone processes) | Poll → claim a job → execute → report progress/result. Independent OS processes so a crash is real and observable. |
| **Reaper** | Periodically marks silent workers `DEAD` and returns their orphaned jobs to the queue. |
| **Web dashboard** (Next.js) | Submits jobs and visualizes the queue, workers, and per-job execution history. Polls every 2s. |

## Key decision 1 — The database *is* the queue

I did **not** add Redis, RabbitMQ, or BullMQ. The `jobs` table is the queue.

Why: a separate broker means two systems that can disagree — the broker says a
job is queued while the DB says it's done, or vice versa. Keeping queue state
and job state in one transactional store makes every state transition atomic and
consistent. For this scale (one Postgres, many workers) it's simpler, fully
consistent, and easier to reason about. The cost is that I'm polling the DB
rather than getting pushed events; I accept that, and note below how I'd scale
past it.

## Key decision 2 — Atomic claiming with `FOR UPDATE SKIP LOCKED`

This is the heart of the scheduler. When a worker asks for work, it runs:

```sql
WITH next AS (
  SELECT id FROM jobs
  WHERE status = 'PENDING' AND run_after <= now()
  ORDER BY priority DESC, created_at ASC
  FOR UPDATE SKIP LOCKED
  LIMIT 1
)
UPDATE jobs j
SET status = 'RUNNING', worker_id = $1, locked_at = now(),
    heartbeat_at = now(), attempts = j.attempts + 1
FROM next WHERE j.id = next.id
RETURNING j.*;
```

Three things happen in one atomic statement:

- **`ORDER BY priority DESC, created_at ASC`** — this single clause *is* the
  scheduler, the assignment logic, and the prioritization feature. Highest
  priority first; ties broken by age (FIFO fairness).
- **`FOR UPDATE SKIP LOCKED`** — two workers claiming simultaneously never grab
  the same row. A contender skips a locked row and takes the next one instead of
  blocking. This is what makes the pull model self-balancing and contention-free.
- **The `UPDATE ... RETURNING`** flips the row to `RUNNING` and stamps ownership
  in the same transaction, so claiming is atomic — there is no window where a job
  is "claimed but not yet marked."

This is why I chose Postgres specifically: `SKIP LOCKED` gives a correct
distributed queue with no external coordinator.

## Key decision 3 — Pull, not push

Workers **pull** jobs when free, rather than a scheduler **pushing** jobs to
workers. Pull is self-balancing (a free worker just takes the next job) and
crash-resilient (a dead worker simply stops pulling — there's nothing to
reroute). A push model would force the scheduler to track who's alive and
re-route on failure, which is exactly the complexity the reaper + pull model
avoids.

## The lifecycle (explicit state machine)

```
          submit
            │
            ▼
        ┌────────┐   claim (SKIP LOCKED)   ┌─────────┐
        │PENDING │ ──────────────────────▶ │ RUNNING │
        └────────┘                          └─────────┘
          ▲   │                              │  │   │
   retry  │   │ cancel                success│  │   │ fail
 (backoff)│   ▼                              ▼  │   ▼
          │ ┌──────────┐              ┌──────────┐│ attempts<max → PENDING (backoff)
          └─┤ (PENDING)│              │SUCCEEDED ││ attempts≥max → FAILED (dead-letter)
            └──────────┘              └──────────┘│
                         reaper reclaim ──────────┘
                         (stale heartbeat → PENDING, attempts already ++)
```

Every transition is appended to `job_events`. That append-only log gives the
**execution history** feature for free, and the dashboard renders it as a
timeline.

## Failure handling

**Heartbeats and crash recovery are the same mechanism.** A running worker
refreshes `jobs.heartbeat_at` on every progress report and `workers.last_heartbeat_at`
while idle. The reaper runs on an interval and does two things in one transaction:

1. Marks any worker silent beyond `WORKER_DEAD_AFTER_MS` as `DEAD`.
2. Finds `RUNNING` jobs whose `heartbeat_at` is older than `HEARTBEAT_TIMEOUT_MS`
   (their worker crashed mid-execution) and returns them to `PENDING` so another
   worker claims them — or to `FAILED` if attempts are exhausted.

The reaper uses `FOR UPDATE SKIP LOCKED` on the orphan scan too, so it never
fights a live worker mid-update.

**Retries** use exponential backoff with jitter (1s, 2s, 4s … capped at 30s),
implemented by setting `run_after` into the future; the claim query's
`run_after <= now()` filter naturally holds the job back until then. After
`max_attempts`, the job lands in a terminal `FAILED` state — a dead-letter queue.

**Why `attempts` is incremented at claim time, not failure time:** a worker that
crashes never gets to report failure. By counting the attempt when the job is
*claimed*, a job that repeatedly kills its worker still converges to `FAILED`
instead of looping forever.

**Ownership guards.** `complete` and `fail` are guarded by `worker_id = $current
AND status = 'RUNNING'`. If the reaper already reclaimed a job out from under a
slow worker, that worker's late "success" is rejected — the row no longer
matches. This prevents a zombie worker from corrupting a job another worker now
owns.

## Honest trade-offs (things I did not solve)

- **At-least-once, not exactly-once.** A worker can finish the work, then crash
  before the `complete` call. The reaper will re-run the job. True exactly-once
  needs idempotency keys or transactional side-effects, which the simple demo
  handlers don't have. I chose at-least-once because exactly-once across a
  process boundary is impossible without cooperation from the job's side effects.
- **Polling latency.** Idle workers poll every ~1s, so there's up to ~1s of
  pickup latency and steady DB read load. `LISTEN/NOTIFY` would make claiming
  push-driven; I'd add it before scaling worker count high.
- **Priority starvation.** A flood of high-priority jobs can starve low-priority
  ones. The fix is priority aging (bump effective priority by wait time); I left
  it out for scope but the `created_at` tiebreaker already gives fairness within
  a priority level.
- **Single Postgres is the scaling ceiling.** The claim query is a hot row-lock
  path. It scales to a lot of workers, but past that you'd partition the queue
  (shard by a queue key) or move the hot queue to Redis while keeping Postgres as
  the system of record.

## Scalability path

- **More workers:** just start more processes (`--scale worker=N`). `SKIP LOCKED`
  keeps them contention-free. This is the main scaling lever and it's horizontal.
- **More throughput:** add `LISTEN/NOTIFY` to replace polling; add a partial-index
  per queue if multiple job classes diverge.
- **HA:** run the reaper as its own process (already supported via
  `npm run reaper`) so it survives API restarts; run multiple API instances
  behind a load balancer (they're stateless).
- **Bigger scale:** shard the queue by key, or front Postgres with Redis Streams
  for the hot path while Postgres remains the durable record.

## Why this shape, in one sentence

A pull-based, database-backed queue with `SKIP LOCKED` claiming and a
heartbeat-driven reaper gives correct scheduling, prioritization, retries, and
crash recovery with one moving datastore and no external broker — the minimum
machinery that still holds the "reliable execution despite crashes" guarantee.
