'use client';

import { useEffect, useState, useCallback } from 'react';
import { api, type Job, type Worker, type Metrics, type JobEvent } from '@/lib/api';
import { timeAgo, heartbeatHealth } from '@/lib/format';

const JOB_TYPES = [
  { value: 'sleep', label: 'sleep (timed work)' },
  { value: 'fib', label: 'fib (compute)' },
  { value: 'flaky', label: 'flaky (fails + retries)' },
];

const STATUS_FILTERS = ['ALL', 'PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED'];

export default function Dashboard() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [filter, setFilter] = useState('ALL');
  const [selected, setSelected] = useState<string | null>(null);
  const [connected, setConnected] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const [j, w, m] = await Promise.all([
        api.jobs(),
        api.workers(),
        api.metrics(),
      ]);
      setJobs(j);
      setWorkers(w);
      setMetrics(m);
      setConnected(true);
    } catch {
      setConnected(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [refresh]);

  const shown =
    filter === 'ALL' ? jobs : jobs.filter((j) => j.status === filter);

  return (
    <>
      <div className="topbar">
        <div className="brand">
          <div className="brand-mark">J</div>
          <div>
            <h1>JobExec</h1>
            <div className="sub">distributed execution console</div>
          </div>
        </div>
        <div className="live-pill">
          <span
            className="live-dot"
            style={{ background: connected ? 'var(--accent)' : 'var(--failed)' }}
          />
          {connected ? 'live · polling 2s' : 'disconnected'}
        </div>
      </div>

      <div className="shell">
        {/* Metrics */}
        <div className="metrics">
          <div className="metric">
            <div className="val">{metrics?.jobs.PENDING ?? 0}</div>
            <div className="lbl">Queued</div>
          </div>
          <div className="metric accent">
            <div className="val">{metrics?.jobs.RUNNING ?? 0}</div>
            <div className="lbl">Running</div>
          </div>
          <div className="metric">
            <div className="val" style={{ color: 'var(--succeeded)' }}>
              {metrics?.jobs.SUCCEEDED ?? 0}
            </div>
            <div className="lbl">Succeeded</div>
          </div>
          <div className="metric">
            <div className="val" style={{ color: 'var(--failed)' }}>
              {metrics?.jobs.FAILED ?? 0}
            </div>
            <div className="lbl">Failed (dead-letter)</div>
          </div>
          <div className="metric">
            <div className="val">
              {metrics?.workers.alive ?? 0}
              <span className="faint" style={{ fontSize: 16 }}>
                /{metrics?.workers.total ?? 0}
              </span>
            </div>
            <div className="lbl">Workers alive</div>
          </div>
        </div>

        {/* Submit */}
        <div className="section-label">Submit a job</div>
        <SubmitForm onSubmit={refresh} />

        {/* Workers */}
        <div className="section-label">
          Worker pool · heartbeat health
        </div>
        {workers.length === 0 ? (
          <div className="panel empty">
            No workers registered. Start one with <span className="mono">npm run worker</span>.
          </div>
        ) : (
          <div className="workers">
            {workers.map((w) => (
              <WorkerCard key={w.id} w={w} />
            ))}
          </div>
        )}

        {/* Jobs */}
        <div className="section-label">Execution queue &amp; history</div>
        <div className="toolbar">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f}
              className={`filter-tab ${filter === f ? 'active' : ''}`}
              onClick={() => setFilter(f)}
            >
              {f.toLowerCase()}
              {f !== 'ALL' && metrics ? ` ${metrics.jobs[f] ?? 0}` : ''}
            </button>
          ))}
        </div>

        <div className="panel">
          {shown.length === 0 ? (
            <div className="empty">No jobs to show.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Type</th>
                  <th>Priority</th>
                  <th>Status</th>
                  <th>Progress</th>
                  <th>Attempts</th>
                  <th>Worker</th>
                  <th>Created</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((j) => (
                  <tr key={j.id} onClick={() => setSelected(j.id)} style={{ cursor: 'pointer' }}>
                    <td className="mono dim">{j.id.slice(0, 8)}</td>
                    <td className="mono">{j.type}</td>
                    <td>
                      <span className={`prio-tag ${j.priority >= 10 ? 'high' : ''}`}>
                        {j.priority}
                      </span>
                    </td>
                    <td>
                      <span className={`badge ${j.status}`}>{j.status}</span>
                    </td>
                    <td>
                      {j.status === 'RUNNING' ? (
                        <span className="prog">
                          <span style={{ width: `${j.progress}%` }} />
                        </span>
                      ) : (
                        <span className="faint">—</span>
                      )}
                    </td>
                    <td>
                      <span className={`attempts ${j.attempts > 1 ? 'retried' : ''}`}>
                        {j.attempts}/{j.max_attempts}
                      </span>
                    </td>
                    <td className="mono dim">{j.worker_id ?? '—'}</td>
                    <td className="faint mono">{timeAgo(j.created_at)}</td>
                    <td>
                      {j.status === 'PENDING' && (
                        <button
                          className="btn danger"
                          onClick={(e) => {
                            e.stopPropagation();
                            api.cancel(j.id).then(refresh);
                          }}
                        >
                          cancel
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {selected && (
        <JobDrawer id={selected} onClose={() => setSelected(null)} />
      )}
    </>
  );
}

function SubmitForm({ onSubmit }: { onSubmit: () => void }) {
  const [type, setType] = useState('sleep');
  const [priority, setPriority] = useState(0);
  const [param, setParam] = useState('5');
  const [maxAttempts, setMaxAttempts] = useState(3);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    const payload: Record<string, unknown> =
      type === 'sleep'
        ? { seconds: Number(param) }
        : type === 'fib'
          ? { n: Number(param) }
          : { seconds: Number(param), failRate: 0.6 };
    try {
      await api.submit({ type, payload, priority, max_attempts: maxAttempts });
      onSubmit();
    } finally {
      setBusy(false);
    }
  };

  const paramLabel =
    type === 'fib' ? 'n' : type === 'flaky' ? 'seconds' : 'seconds';

  return (
    <div className="panel" style={{ padding: 18 }}>
      <div className="submit-grid">
        <div className="field">
          <label>Job type</label>
          <select value={type} onChange={(e) => setType(e.target.value)}>
            {JOB_TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>{paramLabel}</label>
          <input
            type="number"
            value={param}
            onChange={(e) => setParam(e.target.value)}
          />
        </div>
        <div className="field">
          <label>priority (higher first)</label>
          <input
            type="number"
            value={priority}
            onChange={(e) => setPriority(Number(e.target.value))}
          />
        </div>
        <div className="field">
          <label>max attempts</label>
          <input
            type="number"
            value={maxAttempts}
            min={1}
            onChange={(e) => setMaxAttempts(Number(e.target.value))}
          />
        </div>
        <button className="btn" onClick={submit} disabled={busy}>
          {busy ? 'submitting…' : 'Submit job'}
        </button>
      </div>
    </div>
  );
}

function WorkerCard({ w }: { w: Worker }) {
  const hb = heartbeatHealth(w.last_heartbeat_at, w.status);
  const dead = w.status === 'DEAD' || hb.age >= 15;
  return (
    <div className={`worker-card ${dead ? 'dead' : ''}`}>
      <div className="worker-head">
        <span className="worker-id">{w.id}</span>
        <span
          className="badge"
          style={{
            color: dead ? 'var(--failed)' : 'var(--succeeded)',
            background: 'transparent',
            padding: 0,
          }}
        >
          {dead ? 'DEAD' : 'ALIVE'}
        </span>
      </div>
      <div className="hb-bar">
        <div
          className="hb-fill"
          style={{ width: hb.width, background: hb.color }}
        />
      </div>
      <div className="worker-meta">
        <span>{w.current_job_id ? `job ${w.current_job_id.slice(0, 8)}` : 'idle'}</span>
        <span>{w.jobs_completed} done · {timeAgo(w.last_heartbeat_at)}</span>
      </div>
    </div>
  );
}

function JobDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const [data, setData] = useState<{ job: Job; events: JobEvent[] } | null>(null);

  useEffect(() => {
    let on = true;
    const load = () => api.job(id).then((d) => on && setData(d)).catch(() => {});
    load();
    const t = setInterval(load, 2000);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, [id]);

  return (
    <>
      <div className="drawer-overlay" onClick={onClose} />
      <div className="drawer">
        {!data ? (
          <div className="empty">Loading…</div>
        ) : (
          <>
            <h3>
              <span className={`badge ${data.job.status}`}>{data.job.status}</span>
            </h3>
            <dl className="kv">
              <dt>id</dt>
              <dd>{data.job.id}</dd>
              <dt>type</dt>
              <dd>{data.job.type}</dd>
              <dt>priority</dt>
              <dd>{data.job.priority}</dd>
              <dt>attempts</dt>
              <dd>
                {data.job.attempts} / {data.job.max_attempts}
              </dd>
              <dt>worker</dt>
              <dd>{data.job.worker_id ?? '—'}</dd>
              <dt>payload</dt>
              <dd>{JSON.stringify(data.job.payload)}</dd>
              {data.job.result && (
                <>
                  <dt>result</dt>
                  <dd>{JSON.stringify(data.job.result)}</dd>
                </>
              )}
              {data.job.last_error && (
                <>
                  <dt>last error</dt>
                  <dd style={{ color: 'var(--failed)' }}>{data.job.last_error}</dd>
                </>
              )}
            </dl>

            <div className="section-label" style={{ marginTop: 8 }}>
              Execution history
            </div>
            <div className="timeline">
              {data.events.map((e) => (
                <div className="tl-item" key={e.id}>
                  <div style={{ flex: 1 }}>
                    <div className="tl-kind" style={{ color: kindColor(e.kind) }}>
                      {e.kind}
                      {e.worker_id ? (
                        <span className="faint"> · {e.worker_id}</span>
                      ) : null}
                    </div>
                    {Object.keys(e.detail).length > 0 && (
                      <div className="tl-detail">{JSON.stringify(e.detail)}</div>
                    )}
                  </div>
                  <div className="tl-time">{timeAgo(e.at)}</div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function kindColor(kind: string): string {
  switch (kind) {
    case 'SUCCEEDED':
      return 'var(--succeeded)';
    case 'FAILED':
      return 'var(--failed)';
    case 'RETRY_SCHEDULED':
    case 'RECLAIMED':
      return 'var(--retrying)';
    case 'CLAIMED':
      return 'var(--running)';
    default:
      return 'var(--text)';
  }
}
