/**
 * Shapes returned by the FlowForge API.
 *
 * Declared locally rather than imported from `@flowforge/core` so the browser
 * bundle stays free of server-side dependencies; the API tests are what keep
 * the two in step.
 */

export type TaskStatus =
  'pending' | 'ready' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface TaskState {
  id: string;
  status: TaskStatus;
  attempt: number;
  maxAttempts: number;
  output?: unknown;
  error?: { message: string; code?: string; retryable: boolean };
  availableAt?: number;
  startedAt?: number;
  finishedAt?: number;
  workerId?: string;
  skippedReason?: string;
}

export interface RunState {
  runId: string;
  workflowName: string;
  workflowVersion: number;
  status: RunStatus;
  input: unknown;
  tasks: Record<string, TaskState>;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  lastSeq: number;
  error?: string;
}

export interface RunRecord {
  runId: string;
  workflowName: string;
  workflowVersion: number;
  status: RunStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  idempotencyKey?: string;
}

export interface WorkflowSummary {
  name: string;
  version: number;
  description: string | null;
  concurrency: number;
  taskCount: number;
  criticalPathLength: number;
}

export interface RunDetail {
  run: RunRecord;
  state: RunState;
  summary: Record<TaskStatus, number>;
  topology: { levels: string[][] };
}

export interface RunEvent {
  seq: number;
  runId: string;
  at: number;
  payload: { type: string; taskId?: string } & Record<string, unknown>;
}

export interface Stats {
  workflows: number;
  runs: { total: number; byStatus: Record<RunStatus, number> };
}

/**
 * Every event name the engine emits.
 *
 * The SSE stream labels frames with `event: <type>`, which lets a client
 * subscribe selectively — but it also means `EventSource.onmessage` is never
 * called, so listeners must be registered per name.
 */
export const RUN_EVENT_TYPES = [
  'run.created',
  'run.started',
  'run.completed',
  'run.cancelled',
  'task.ready',
  'task.started',
  'task.lease.renewed',
  'task.succeeded',
  'task.failed',
  'task.retry.scheduled',
  'task.lease.expired',
  'task.skipped',
  'task.cancelled',
] as const;
