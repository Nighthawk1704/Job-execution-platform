export interface Job {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  priority: number;
  status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';
  attempts: number;
  max_attempts: number;
  worker_id: string | null;
  progress: number;
  result: Record<string, unknown> | null;
  last_error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface Worker {
  id: string;
  status: 'ALIVE' | 'DEAD';
  last_heartbeat_at: string;
  current_job_id: string | null;
  jobs_completed: number;
  meta: Record<string, unknown>;
}

export interface Metrics {
  jobs: Record<string, number>;
  workers: { alive: number; total: number };
  completedLastMinute: number;
  avgWaitSeconds: number | null;
}

export interface JobEvent {
  id: number;
  kind: string;
  detail: Record<string, unknown>;
  worker_id: string | null;
  at: string;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  return res.json();
}

export const api = {
  jobs: (status?: string) =>
    get<Job[]>(`/api/jobs${status ? `?status=${status}` : ''}`),
  job: (id: string) => get<{ job: Job; events: JobEvent[] }>(`/api/jobs/${id}`),
  workers: () => get<Worker[]>('/api/workers'),
  metrics: () => get<Metrics>('/api/metrics'),
  submit: (body: {
    type: string;
    payload?: Record<string, unknown>;
    priority?: number;
    max_attempts?: number;
  }) =>
    fetch('/api/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.json()),
  cancel: (id: string) =>
    fetch(`/api/jobs/${id}/cancel`, { method: 'POST' }).then((r) => r.json()),
};
