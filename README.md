# JobExec - Distributed Job Execution Platform

Submit computational jobs that execute asynchronously across a pool of workers.
The platform schedules jobs by priority, assigns them to workers via atomic
claiming, tracks execution progress, retries failures with backoff, and
recovers jobs from crashed workers automatically.

```
  user ──submit──▶  API (Fastify)  ──▶  Postgres (jobs = the queue)
                         ▲                     ▲
                         │ claim / heartbeat   │ FOR UPDATE SKIP LOCKED
                         │ progress / result   │
                    ┌────┴─────┐          ┌─────┴─────┐
                    │ worker 1 │  ...     │  reaper   │  (reclaims orphaned jobs
                    └──────────┘          └───────────┘   from dead workers)
```

## Tech stack

- **Backend:** Node.js + TypeScript, Fastify, raw SQL via `pg`
- **Database:** PostgreSQL (the queue lives in the DB — no separate broker)
- **Workers:** standalone Node/TypeScript processes (kill one to see recovery)
- **Frontend:** Next.js (App Router) + React, polling the API every 2s
- **Orchestration:** Docker Compose

See `ARCHITECTURE.md` for the design reasoning and trade-offs.

---

## Run it (Docker — recommended)

Requires Docker + Docker Compose.

```bash
docker compose up --build
```

This starts Postgres, runs the migration, starts the API + embedded reaper,
starts **3 workers**, and serves the dashboard.

- Dashboard: http://localhost:3000
- API: http://localhost:4000

Scale workers up or down:

```bash
docker compose up --scale worker=5
```

---

## Run it (local, without Docker)

Requires Node.js 20+ and a running PostgreSQL.

```bash
# 1. install
npm install

# 2. point at your Postgres (or use the default in .env.example)
cp .env.example .env
export DATABASE_URL=postgres://USER:PASS@localhost:5432/jobexec

# 3. create the schema
npm run migrate

# 4. in separate terminals:
npm run server          # API + embedded reaper on :4000
npm run worker          # a worker (run this command again for more workers)
npm run dev:web         # dashboard on :3000
```

To run the reaper as its own process instead of embedded in the API:

```bash
npm run reaper
```

To run a worker that randomly fails (to demo retries/recovery):

```bash
FAILURE_RATE=0.3 WORKER_ID=flaky-worker npm run worker
```

---

## Try it

1. Open http://localhost:3000.
2. Submit a few jobs with different priorities. Higher priority is claimed first.
3. Submit a `flaky` job — watch it fail and retry with backoff in the job drawer.
4. Submit a long `sleep` job (e.g. 20s). While it's `RUNNING`, kill the worker
   that owns it:

   ```bash
   # Docker:
   docker compose ps                  # find the worker container
   docker kill <worker-container-id>
   # Local: Ctrl-C or `kill -9 <pid>` the worker process
   ```

   Within ~15s the reaper marks that worker `DEAD`, the job's heartbeat goes
   stale, and the job is reclaimed and finished by another worker. Open the job
   to see the `CLAIMED → RECLAIMED → CLAIMED → SUCCEEDED` timeline.

---

## Tests

An end-to-end script exercises the full lifecycle (submit, concurrent
processing, priority, retry-with-backoff, and a `kill -9` crash + reclaim)
against a real Postgres:

```bash
# requires DATABASE_URL pointing at a test Postgres
bash e2e.sh
```

It prints metrics before/after, the reclaimed job's event history, and the
flaky job's retry history.

---

## Job types (the work itself is intentionally trivial)

The platform is the interesting part; the jobs are simple so failures and
progress are easy to demo.

- `sleep` — sleeps `payload.seconds`, reporting progress in steps.
- `fib` — computes the `payload.n`-th Fibonacci number.
- `flaky` — like sleep but fails ~`payload.failRate` of the time, to exercise retries.

---

## Assumptions

- **At-least-once execution.** A worker can crash after finishing work but
  before reporting success, so a job may run more than once. Jobs should be
  idempotent. This is a deliberate trade-off (see ARCHITECTURE.md).
- **Cooperative cancellation only.** Jobs can be canceled while `PENDING`.
  Canceling a `RUNNING` job would need the handler to check a flag; out of scope.
- **Trusted workers.** No auth between workers and the API; assumed to run in a
  trusted network. Production would add a shared secret / mTLS.
- **Single Postgres.** Scales vertically and to many workers comfortably for
  this scope. Horizontal DB scaling / sharding is discussed but not implemented.
- **Heartbeat windows are short for demoability** (15s). Production would tune
  these higher to tolerate GC pauses and network blips.
