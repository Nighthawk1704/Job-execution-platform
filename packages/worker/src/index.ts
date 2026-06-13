import os from 'node:os';

// ---------------------------------------------------------------------------
// Standalone worker process.
//
// Lifecycle:
//   1. register() with the API
//   2. loop: claim a job -> execute it (sending progress heartbeats) ->
//      report success or failure -> repeat
//   3. send a standalone heartbeat on every idle tick too, so the reaper
//      knows we're alive even when we have no job.
//
// This is a SEPARATE OS process on purpose: you can `kill -9` it mid-job and
// watch the reaper reclaim its in-flight job and another worker finish it.
// ---------------------------------------------------------------------------

const API = process.env.API_URL ?? 'http://localhost:4000';
const WORKER_ID = process.env.WORKER_ID ?? `${os.hostname()}-${process.pid}`;
const POLL_IDLE_MS = Number(process.env.POLL_IDLE_MS ?? 1000);
// Inject failures to demo retry/recovery. e.g. FAILURE_RATE=0.3
const FAILURE_RATE = Number(process.env.FAILURE_RATE ?? 0);

async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok && res.status >= 500) {
    throw new Error(`API ${path} -> ${res.status}`);
  }
  return res.json() as Promise<T>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- Job handlers -----------------------------------------------------------
// Each handler does trivial "work" and periodically reports progress. The
// platform is the interesting part, not the computation, so these stay simple.
type Ctx = {
  jobId: string;
  payload: Record<string, any>;
  progress: (p: number) => Promise<void>;
};

const handlers: Record<string, (ctx: Ctx) => Promise<Record<string, unknown>>> = {
  // Sleep for payload.seconds (default 5), reporting progress as it goes.
  async sleep({ payload, progress }) {
    const total = Number(payload.seconds ?? 5);
    const steps = 10;
    for (let i = 1; i <= steps; i++) {
      await sleep((total * 1000) / steps);
      await progress(Math.round((i / steps) * 100));
    }
    return { sleptSeconds: total };
  },

  // Compute the nth Fibonacci number (payload.n, default 30), with progress.
  async fib({ payload, progress }) {
    const n = Math.min(Number(payload.n ?? 30), 90);
    let a = 0n;
    let b = 1n;
    for (let i = 0; i < n; i++) {
      [a, b] = [b, a + b];
      if (i % Math.max(1, Math.floor(n / 10)) === 0) {
        await progress(Math.round((i / n) * 100));
      }
    }
    await progress(100);
    return { n, value: a.toString() };
  },

  // Like sleep, but fails ~payload.failRate of the time to exercise retries.
  async flaky({ payload, progress }) {
    const total = Number(payload.seconds ?? 3);
    const rate = Number(payload.failRate ?? 0.5);
    const steps = 6;
    for (let i = 1; i <= steps; i++) {
      await sleep((total * 1000) / steps);
      await progress(Math.round((i / steps) * 100));
      if (Math.random() < rate / steps) {
        throw new Error('flaky job hit a transient error');
      }
    }
    return { ok: true };
  },
};

async function executeJob(job: any) {
  console.log(
    `[${WORKER_ID}] claimed ${job.id} (type=${job.type}, attempt=${job.attempts}/${job.max_attempts}, prio=${job.priority})`
  );

  const ctx: Ctx = {
    jobId: job.id,
    payload: job.payload ?? {},
    progress: async (p: number) => {
      await api(`/api/jobs/${job.id}/progress`, { worker_id: WORKER_ID, progress: p });
    },
  };

  try {
    // Optional global failure injection for demos.
    if (FAILURE_RATE > 0 && Math.random() < FAILURE_RATE) {
      throw new Error(`injected failure (FAILURE_RATE=${FAILURE_RATE})`);
    }

    const handler = handlers[job.type];
    if (!handler) throw new Error(`no handler for job type "${job.type}"`);

    const result = await handler(ctx);
    const { ok } = await api<{ ok: boolean }>(`/api/jobs/${job.id}/complete`, {
      worker_id: WORKER_ID,
      result,
    });
    console.log(
      `[${WORKER_ID}] ${ok ? 'completed' : 'lost ownership of'} ${job.id}`
    );
  } catch (err) {
    const msg = (err as Error).message;
    const { result } = await api<{ result: { retried: boolean } | null }>(`/api/jobs/${job.id}/fail`, {
      worker_id: WORKER_ID,
      error: msg,
    });
    if (result?.retried) {
      console.log(`[${WORKER_ID}] failed ${job.id} -> retry scheduled (${msg})`);
    } else if (result) {
      console.log(`[${WORKER_ID}] failed ${job.id} -> dead-letter FAILED (${msg})`);
    } else {
      console.log(`[${WORKER_ID}] failed ${job.id} but no longer owned it`);
    }
  }
}

async function main() {
  await api('/api/workers/register', {
    id: WORKER_ID,
    meta: { hostname: os.hostname(), pid: process.pid, startedAt: new Date().toISOString() },
  });
  console.log(`[${WORKER_ID}] registered, polling ${API}`);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const { job } = await api<{ job: any }>(`/api/workers/${WORKER_ID}/claim`);
      if (job) {
        await executeJob(job);
      } else {
        // Idle: heartbeat so the reaper knows we're alive, then wait.
        await api(`/api/workers/${WORKER_ID}/heartbeat`);
        await sleep(POLL_IDLE_MS);
      }
    } catch (e) {
      console.error(`[${WORKER_ID}] loop error:`, (e as Error).message);
      await sleep(2000);
    }
  }
}

main().catch((e) => {
  console.error(`[${WORKER_ID}] fatal:`, e);
  process.exit(1);
});
