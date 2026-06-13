export type JobStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELED';

export interface Job {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  priority: number;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  run_after: string;
  worker_id: string | null;
  locked_at: string | null;
  heartbeat_at: string | null;
  progress: number;
  result: Record<string, unknown> | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface Worker {
  id: string;
  status: 'ALIVE' | 'DEAD';
  registered_at: string;
  last_heartbeat_at: string;
  current_job_id: string | null;
  jobs_completed: number;
  meta: Record<string, unknown>;
}

export interface JobEvent {
  id: number;
  job_id: string;
  worker_id: string | null;
  kind: string;
  detail: Record<string, unknown>;
  at: string;
}

export interface SubmitJobInput {
  type: string;
  payload?: Record<string, unknown>;
  priority?: number;
  max_attempts?: number;
}

export const JOB_TYPES = ['sleep', 'fib', 'flaky'] as const;
export type JobType = (typeof JOB_TYPES)[number];
