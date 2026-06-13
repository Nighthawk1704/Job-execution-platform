# Agent / AI Usage

AI tooling was used during development. This document records how, and — more
importantly — where my own judgment shaped or overrode what the AI produced,
since that's what reflects actual understanding of the system.

## Tools

- An LLM coding assistant for scaffolding, boilerplate, and rubber-ducking
  design trade-offs.
- Used iteratively: design first, then generate, then test against a real
  Postgres, then fix what the tests exposed.

## Development approach

I worked design-first rather than feature-first. Before generating code I
settled the architecture: the database is the queue, claiming is done with
`FOR UPDATE SKIP LOCKED`, workers pull rather than get pushed to, and heartbeat
+ reaper is the recovery mechanism. Once those decisions were fixed, the code
mostly fell out of them, and most "features" in the brief collapsed into a few
shared mechanisms (e.g. scheduling + assignment + prioritization are one SQL
query; heartbeats + recovery are one reaper loop).

The loop for each piece was: generate → run end-to-end against real Postgres →
read the failure → fix. I did not trust code I hadn't run.

## Representative prompts / directions I gave

- "Design the job claim as a single atomic statement using `SKIP LOCKED`,
  ordered by priority then age, that flips the row to RUNNING and stamps the
  worker in the same transaction."
- "The reaper should mark silent workers dead and requeue their in-flight jobs;
  use `SKIP LOCKED` on the orphan scan so it doesn't fight a live worker."
- "Make the workers separate processes so I can `kill -9` one mid-job for the
  demo, not threads inside the API."
- "Style the dashboard like an internal ops/control-room tool, not a generic
  template — meaningful status colors, monospace for data."

## Where I corrected or overrode the AI

These are the decisions I made against the grain of the first draft, and the
reasoning behind each:

1. **Increment `attempts` at claim time, not at failure time.** The naive
   version counted a retry only when a worker *reported* failure. But a crashed
   worker never reports anything, so a job that kills its worker would loop
   forever and never reach the dead-letter state. Counting the attempt when the
   job is claimed fixes this. This bug only shows up under crash conditions,
   which is exactly what I tested for.

2. **Empty-body POSTs.** The worker's `claim` and `heartbeat` calls send no body
   but set `content-type: application/json`. Fastify rejected those with a 400
   until I added a content-type parser that treats an empty body as `{}`. Found
   by running it, not by reading it.

3. **Ownership guards on complete/fail.** I added `WHERE worker_id = $current
   AND status = 'RUNNING'` to the success and failure updates so a worker that
   was already reaped can't mark a job another worker now owns. The first draft
   updated by job id alone, which is a correctness hole under reclaim races.

4. **No external broker.** The common AI default for "job queue" is Redis/BullMQ.
   I deliberately kept the queue in Postgres because consistency between job
   state and queue state matters more here than push-based delivery, and I can
   defend that trade-off.

5. **Heartbeat as part of progress, plus a separate idle heartbeat.** Rather than
   a separate heartbeat channel only, the per-job heartbeat piggybacks on
   progress reports (so liveness and progress are the same signal during work),
   with a distinct idle heartbeat when a worker has no job.

## What I verified myself

I ran the full system end-to-end against a real Postgres and confirmed:
priority ordering, concurrent processing by multiple workers, retry with
exponential backoff (observed a real `RETRY_SCHEDULED` with a ~1s delay then
success), and crash recovery — I `kill -9`'d a worker mid-job and watched the
event log show `CLAIMED → RECLAIMED → CLAIMED (by a different worker) →
SUCCEEDED`. The crash-recovery path is the part I was most careful to prove,
because it's the system's core guarantee.
