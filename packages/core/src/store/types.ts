import type { RunEvent, RunEventInput } from '../events.js';
import type { JsonValue, RunRecord, RunStatus } from '../types.js';

/** A task attempt waiting to be picked up by a worker. */
export interface QueuedTask {
  runId: string;
  taskId: string;
  /** 1-based attempt number that a worker would start next. */
  attempt: number;
  availableAt: number;
  handler: string;
  /** Input with `${{ ... }}` expressions already resolved. */
  input: JsonValue;
  timeoutMs?: number;
}

/** A queued task whose lease is currently held by a worker. */
export interface LeasedTask extends QueuedTask {
  workerId: string;
  leaseExpiresAt: number;
}

export interface ListRunsOptions {
  status?: RunStatus;
  workflowName?: string;
  limit?: number;
  offset?: number;
}

export interface ClaimOptions {
  workerId: string;
  /** Maximum number of tasks to lease in this call. */
  limit: number;
  /** Lease duration; the worker must heartbeat before it elapses. */
  leaseMs: number;
  now: number;
  /** Restrict the claim to handlers this worker can actually execute. */
  handlers?: string[];
}

/**
 * Durable storage for runs, their event logs, and the dispatch queue.
 *
 * Implementations must make `appendEvents` and `claimTasks` atomic: the former
 * assigns gap-free sequence numbers, the latter must never hand the same task
 * attempt to two workers. Everything else is ordinary reads and writes.
 */
export interface RunStore {
  createRun(record: RunRecord & { concurrency: number }): Promise<void>;
  getRun(runId: string): Promise<RunRecord | null>;
  findRunByIdempotencyKey(key: string): Promise<RunRecord | null>;
  listRuns(options?: ListRunsOptions): Promise<RunRecord[]>;
  countRuns(options?: Pick<ListRunsOptions, 'status' | 'workflowName'>): Promise<number>;
  updateRunStatus(
    runId: string,
    status: RunStatus,
    timestamps?: { startedAt?: number; finishedAt?: number },
  ): Promise<void>;

  /** Append events, assigning sequence numbers atomically. */
  appendEvents(runId: string, events: RunEventInput[]): Promise<RunEvent[]>;
  readEvents(runId: string, afterSeq?: number): Promise<RunEvent[]>;

  enqueueTasks(tasks: QueuedTask[]): Promise<void>;
  /** Atomically lease up to `limit` due tasks, honouring per-run concurrency. */
  claimTasks(options: ClaimOptions): Promise<LeasedTask[]>;
  /** Extend a lease. Returns false when the lease was already lost. */
  renewLease(
    runId: string,
    taskId: string,
    workerId: string,
    leaseExpiresAt: number,
  ): Promise<boolean>;
  /** Remove a task from the queue once it reaches a terminal state. */
  dequeueTask(runId: string, taskId: string): Promise<void>;
  /** Put a task back on the queue for a later attempt. */
  rescheduleTask(
    runId: string,
    taskId: string,
    attempt: number,
    availableAt: number,
  ): Promise<void>;
  /** Leases that elapsed without a heartbeat; candidates for reclamation. */
  findExpiredLeases(now: number, limit?: number): Promise<LeasedTask[]>;
  /** Clear every queued task for a run (used on cancellation). */
  purgeRunQueue(runId: string): Promise<void>;
  /** Number of leased, not-yet-completed tasks for a run. */
  countLeased(runId: string, now: number): Promise<number>;

  close(): Promise<void>;
}
