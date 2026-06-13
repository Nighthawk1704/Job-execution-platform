import Fastify from 'fastify';
import cors from '@fastify/cors';
import { config, pool } from './db.js';
import {
  submitJob,
  claimJob,
  reportProgress,
  completeJob,
  failJob,
  registerWorker,
  heartbeatWorker,
  cancelJob,
  runReaperOnce,
} from './queue.js';
import { listJobs, getJob, listWorkers, getMetrics } from './reads.js';

const app = Fastify({ logger: { level: 'warn' } });
await app.register(cors, { origin: true });

// Workers POST to /claim and /heartbeat with no body. Treat an empty body as
// {} instead of rejecting it, so those endpoints don't need a dummy payload.
app.addContentTypeParser(
  'application/json',
  { parseAs: 'string' },
  (_req, body, done) => {
    const s = (body as string).trim();
    if (!s) return done(null, {});
    try {
      done(null, JSON.parse(s));
    } catch (err) {
      done(err as Error, undefined);
    }
  }
);

// --- Health -----------------------------------------------------------------
app.get('/health', async () => ({ ok: true }));

// --- Job submission (users) -------------------------------------------------
app.post('/api/jobs', async (req, reply) => {
  const body = req.body as any;
  if (!body?.type) return reply.code(400).send({ error: 'type is required' });
  const job = await submitJob({
    type: body.type,
    payload: body.payload ?? {},
    priority: Number(body.priority ?? 0),
    max_attempts: Number(body.max_attempts ?? 3),
  });
  return reply.code(201).send(job);
});

app.get('/api/jobs', async (req) => {
  const q = req.query as any;
  return listJobs({ status: q.status, limit: q.limit ? Number(q.limit) : undefined });
});

app.get('/api/jobs/:id', async (req, reply) => {
  const { id } = req.params as any;
  const out = await getJob(id);
  if (!out) return reply.code(404).send({ error: 'not found' });
  return out;
});

app.post('/api/jobs/:id/cancel', async (req, reply) => {
  const { id } = req.params as any;
  const ok = await cancelJob(id);
  if (!ok) return reply.code(409).send({ error: 'job is not cancelable (already running or finished)' });
  return { ok: true };
});

// --- Worker protocol --------------------------------------------------------
app.post('/api/workers/register', async (req) => {
  const body = req.body as any;
  await registerWorker(body.id, body.meta ?? {});
  return { ok: true };
});

app.post('/api/workers/:id/heartbeat', async (req) => {
  const { id } = req.params as any;
  await heartbeatWorker(id);
  return { ok: true };
});

app.post('/api/workers/:id/claim', async (req) => {
  const { id } = req.params as any;
  const job = await claimJob(id);
  return { job };
});

app.post('/api/jobs/:id/progress', async (req) => {
  const { id } = req.params as any;
  const body = req.body as any;
  await reportProgress(id, body.worker_id, Number(body.progress));
  return { ok: true };
});

app.post('/api/jobs/:id/complete', async (req) => {
  const { id } = req.params as any;
  const body = req.body as any;
  const ok = await completeJob(id, body.worker_id, body.result ?? {});
  return { ok };
});

app.post('/api/jobs/:id/fail', async (req) => {
  const { id } = req.params as any;
  const body = req.body as any;
  const res = await failJob(id, body.worker_id, String(body.error ?? 'unknown error'));
  return { result: res };
});

// --- Dashboard reads --------------------------------------------------------
app.get('/api/workers', async () => listWorkers());
app.get('/api/metrics', async () => getMetrics());

// --- Embedded reaper --------------------------------------------------------
// Runs in-process for easy local dev. In production you'd run it as its own
// process (see reaper-standalone.ts) so it survives an API restart.
let reaperTimer: NodeJS.Timeout | undefined;
function startReaper() {
  reaperTimer = setInterval(async () => {
    try {
      const r = await runReaperOnce();
      if (r.jobsReclaimed || r.workersKilled) {
        app.log.warn(
          `[reaper] reclaimed=${r.jobsReclaimed} workersKilled=${r.workersKilled}`
        );
        console.log(
          `[reaper] reclaimed ${r.jobsReclaimed} job(s), marked ${r.workersKilled} worker(s) dead`
        );
      }
    } catch (e) {
      console.error('[reaper] error:', (e as Error).message);
    }
  }, config.reaperIntervalMs);
}

const start = async () => {
  await app.listen({ port: config.port, host: '0.0.0.0' });
  startReaper();
  console.log(`API listening on :${config.port}`);
  console.log(
    `[reaper] embedded, interval=${config.reaperIntervalMs}ms, ` +
      `heartbeatTimeout=${config.heartbeatTimeoutMs}ms`
  );
};

const shutdown = async () => {
  if (reaperTimer) clearInterval(reaperTimer);
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start().catch((e) => {
  console.error(e);
  process.exit(1);
});
