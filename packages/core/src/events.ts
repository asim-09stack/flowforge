import type { JsonValue, RunState, RunStatus, TaskFailure, TaskState } from './types.js';
import type { TaskGraph } from './dag.js';

/**
 * Run state is derived, never stored directly: the event log is the single
 * source of truth. Recovering a run after a crash therefore means replaying
 * its events, which makes the engine's state transitions auditable and lets
 * the dashboard stream the same events it would replay.
 */
export type RunEventPayload =
  | { type: 'run.created'; input: JsonValue; workflowName: string; workflowVersion: number }
  | { type: 'run.started' }
  | { type: 'run.completed'; status: Extract<RunStatus, 'succeeded' | 'failed'>; error?: string }
  | { type: 'run.cancelled'; reason?: string }
  | { type: 'task.ready'; taskId: string }
  | {
      type: 'task.started';
      taskId: string;
      attempt: number;
      workerId: string;
      leaseExpiresAt: number;
    }
  | { type: 'task.lease.renewed'; taskId: string; workerId: string; leaseExpiresAt: number }
  | { type: 'task.succeeded'; taskId: string; attempt: number; output: JsonValue }
  | { type: 'task.failed'; taskId: string; attempt: number; error: TaskFailure }
  | { type: 'task.retry.scheduled'; taskId: string; attempt: number; availableAt: number }
  | { type: 'task.lease.expired'; taskId: string; attempt: number; workerId: string }
  | { type: 'task.skipped'; taskId: string; reason: string }
  | { type: 'task.cancelled'; taskId: string };

export type RunEventType = RunEventPayload['type'];

export interface RunEvent {
  /** Monotonically increasing, gap-free within a run, starting at 1. */
  seq: number;
  runId: string;
  at: number;
  payload: RunEventPayload;
}

export type RunEventInput = Omit<RunEvent, 'seq'>;

/**
 * Build the initial state for a run. The `run.created` event supplies the
 * identity fields; task slots come from the graph so that a task is visible as
 * `pending` before it is ever scheduled.
 */
export function initialState(
  runId: string,
  graph: TaskGraph,
  createdAt: number,
  input: JsonValue,
): RunState {
  const tasks: Record<string, TaskState> = {};
  for (const task of graph.tasks) {
    tasks[task.id] = {
      id: task.id,
      status: 'pending',
      attempt: 0,
      maxAttempts: task.retry.maxAttempts,
    };
  }
  return {
    runId,
    workflowName: graph.workflow.name,
    workflowVersion: graph.workflow.version,
    status: 'queued',
    input,
    tasks,
    createdAt,
    lastSeq: 0,
  };
}

/**
 * Fold a single event into run state.
 *
 * Pure and total: unknown task ids are ignored rather than throwing, so a
 * definition change cannot make an old run unreadable.
 */
export function applyEvent(state: RunState, event: RunEvent): RunState {
  const next: RunState = { ...state, tasks: { ...state.tasks }, lastSeq: event.seq };
  const payload = event.payload;

  const patchTask = (taskId: string, patch: Partial<TaskState>): void => {
    const current = next.tasks[taskId];
    if (!current) return;
    next.tasks[taskId] = { ...current, ...patch };
  };

  switch (payload.type) {
    case 'run.created':
      next.status = 'queued';
      next.input = payload.input;
      next.workflowName = payload.workflowName;
      next.workflowVersion = payload.workflowVersion;
      next.createdAt = event.at;
      break;

    case 'run.started':
      next.status = 'running';
      next.startedAt = event.at;
      break;

    case 'run.completed':
      next.status = payload.status;
      next.finishedAt = event.at;
      if (payload.error !== undefined) next.error = payload.error;
      break;

    case 'run.cancelled':
      next.status = 'cancelled';
      next.finishedAt = event.at;
      if (payload.reason !== undefined) next.error = payload.reason;
      break;

    case 'task.ready':
      patchTask(payload.taskId, { status: 'ready', availableAt: event.at });
      break;

    case 'task.started':
      patchTask(payload.taskId, {
        status: 'running',
        attempt: payload.attempt,
        workerId: payload.workerId,
        leaseExpiresAt: payload.leaseExpiresAt,
        startedAt: next.tasks[payload.taskId]?.startedAt ?? event.at,
        error: undefined,
      });
      break;

    case 'task.lease.renewed':
      patchTask(payload.taskId, { leaseExpiresAt: payload.leaseExpiresAt });
      break;

    case 'task.succeeded':
      patchTask(payload.taskId, {
        status: 'succeeded',
        output: payload.output,
        finishedAt: event.at,
        workerId: undefined,
        leaseExpiresAt: undefined,
        error: undefined,
      });
      break;

    case 'task.failed':
      patchTask(payload.taskId, {
        status: 'failed',
        attempt: payload.attempt,
        error: payload.error,
        finishedAt: event.at,
        workerId: undefined,
        leaseExpiresAt: undefined,
      });
      break;

    case 'task.retry.scheduled':
      patchTask(payload.taskId, {
        status: 'ready',
        availableAt: payload.availableAt,
        finishedAt: undefined,
        workerId: undefined,
        leaseExpiresAt: undefined,
      });
      break;

    case 'task.lease.expired':
      patchTask(payload.taskId, {
        status: 'ready',
        workerId: undefined,
        leaseExpiresAt: undefined,
        error: {
          message: `Lease held by worker "${payload.workerId}" expired before completion`,
          code: 'LEASE_EXPIRED',
          retryable: true,
        },
      });
      break;

    case 'task.skipped':
      patchTask(payload.taskId, {
        status: 'skipped',
        skippedReason: payload.reason,
        finishedAt: event.at,
      });
      break;

    case 'task.cancelled':
      patchTask(payload.taskId, { status: 'cancelled', finishedAt: event.at });
      break;
  }

  return next;
}

/** Replay an entire event log. Events must be ordered by `seq`. */
export function replay(state: RunState, events: readonly RunEvent[]): RunState {
  return events.reduce<RunState>(applyEvent, state);
}

/** Aggregate task counts, used by the API and dashboard summaries. */
export function summarise(state: RunState): Record<TaskState['status'], number> {
  const counts = {
    pending: 0,
    ready: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
  };
  for (const task of Object.values(state.tasks)) {
    counts[task.status] += 1;
  }
  return counts;
}
