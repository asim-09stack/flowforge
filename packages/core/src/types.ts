/**
 * Domain model for workflow definitions and run state.
 *
 * A workflow is a directed acyclic graph of tasks. Each task names a handler
 * that a worker knows how to execute, declares its upstream dependencies, and
 * carries its own retry / timeout policy. Nothing in this module performs I/O.
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Lifecycle of a single task within a run. */
export type TaskStatus =
  'pending' | 'ready' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';

/** Lifecycle of a whole run. */
export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = [
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
];

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

export type JitterStrategy = 'none' | 'full' | 'equal';

/**
 * Exponential backoff configuration. `maxAttempts` counts the first try, so
 * `maxAttempts: 1` disables retries entirely.
 */
export interface RetryPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
  jitter: JitterStrategy;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  multiplier: 2,
  jitter: 'full',
};

export interface TaskDefinition {
  /** Unique within the workflow. Used as the node key in the DAG. */
  id: string;
  /** Name of a handler registered with the worker that will run this task. */
  handler: string;
  /** Ids of tasks that must succeed before this one becomes ready. */
  dependsOn?: string[];
  /**
   * Static input payload. May contain `${{ ... }}` expressions that are
   * resolved against run input and upstream task outputs at dispatch time.
   */
  input?: JsonValue;
  retry?: Partial<RetryPolicy>;
  /** Wall-clock budget for a single attempt. */
  timeoutMs?: number;
  /**
   * When true, a terminal failure of this task does not fail the run; its
   * direct and transitive dependents are skipped instead.
   */
  continueOnFailure?: boolean;
}

export interface WorkflowDefinition {
  name: string;
  version?: number;
  description?: string;
  /** Maximum number of tasks of this workflow dispatched concurrently. */
  concurrency?: number;
  tasks: TaskDefinition[];
}

/** A task definition with every optional policy field resolved. */
export interface ResolvedTask extends TaskDefinition {
  dependsOn: string[];
  retry: RetryPolicy;
  continueOnFailure: boolean;
}

export interface ResolvedWorkflow extends WorkflowDefinition {
  version: number;
  concurrency: number;
  tasks: ResolvedTask[];
}

export interface TaskFailure {
  message: string;
  /** Handler-supplied error code, useful for retry decisions and dashboards. */
  code?: string;
  stack?: string;
  /** False when the handler threw a `NonRetryableError`. */
  retryable: boolean;
}

export interface TaskState {
  id: string;
  status: TaskStatus;
  /** Number of attempts started so far. */
  attempt: number;
  maxAttempts: number;
  output?: JsonValue;
  error?: TaskFailure;
  /** Earliest time the task may be dispatched (set by retry backoff). */
  availableAt?: number;
  startedAt?: number;
  finishedAt?: number;
  /** Worker holding the lease while the task is running. */
  workerId?: string;
  leaseExpiresAt?: number;
  skippedReason?: string;
}

export interface RunState {
  runId: string;
  workflowName: string;
  workflowVersion: number;
  status: RunStatus;
  input: JsonValue;
  tasks: Record<string, TaskState>;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Sequence number of the last event folded into this state. */
  lastSeq: number;
  error?: string;
}

export interface RunRecord {
  runId: string;
  workflowName: string;
  workflowVersion: number;
  status: RunStatus;
  definition: ResolvedWorkflow;
  input: JsonValue;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  idempotencyKey?: string;
}
