import { ConcurrencyError } from '../errors.js';
import type { RunEvent, RunEventInput } from '../events.js';
import type { RunRecord, RunStatus } from '../types.js';
import type { ClaimOptions, LeasedTask, ListRunsOptions, QueuedTask, RunStore } from './types.js';

interface QueueRow extends QueuedTask {
  workerId?: string;
  leaseExpiresAt?: number;
}

/**
 * In-memory store used by tests, the demo CLI and single-process embeddings.
 *
 * JavaScript's single-threaded execution gives the atomicity the interface
 * requires: no `await` appears between reading and writing shared state.
 */
export class MemoryRunStore implements RunStore {
  private runs = new Map<string, RunRecord & { concurrency: number }>();
  private byIdempotencyKey = new Map<string, string>();
  private events = new Map<string, RunEvent[]>();
  private queue: QueueRow[] = [];

  async createRun(record: RunRecord & { concurrency: number }): Promise<void> {
    if (this.runs.has(record.runId)) {
      throw new ConcurrencyError(`Run "${record.runId}" already exists`);
    }
    if (record.idempotencyKey) {
      const existing = this.byIdempotencyKey.get(record.idempotencyKey);
      if (existing) {
        throw new ConcurrencyError(
          `Idempotency key "${record.idempotencyKey}" is already bound to run ${existing}`,
        );
      }
      this.byIdempotencyKey.set(record.idempotencyKey, record.runId);
    }
    this.runs.set(record.runId, structuredClone(record));
    this.events.set(record.runId, []);
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const record = this.runs.get(runId);
    return record ? structuredClone(record) : null;
  }

  async findRunByIdempotencyKey(key: string): Promise<RunRecord | null> {
    const runId = this.byIdempotencyKey.get(key);
    return runId ? this.getRun(runId) : null;
  }

  async listRuns(options: ListRunsOptions = {}): Promise<RunRecord[]> {
    const { limit = 50, offset = 0 } = options;
    return this.filtered(options)
      .sort((a, b) => b.createdAt - a.createdAt || b.runId.localeCompare(a.runId))
      .slice(offset, offset + limit)
      .map((record) => structuredClone(record));
  }

  async countRuns(options: Pick<ListRunsOptions, 'status' | 'workflowName'> = {}): Promise<number> {
    return this.filtered(options).length;
  }

  private filtered(
    options: Pick<ListRunsOptions, 'status' | 'workflowName'>,
  ): Array<RunRecord & { concurrency: number }> {
    return [...this.runs.values()].filter((record) => {
      if (options.status && record.status !== options.status) return false;
      if (options.workflowName && record.workflowName !== options.workflowName) return false;
      return true;
    });
  }

  async updateRunStatus(
    runId: string,
    status: RunStatus,
    timestamps: { startedAt?: number; finishedAt?: number } = {},
  ): Promise<void> {
    const record = this.runs.get(runId);
    if (!record) return;
    record.status = status;
    if (timestamps.startedAt !== undefined) record.startedAt = timestamps.startedAt;
    if (timestamps.finishedAt !== undefined) record.finishedAt = timestamps.finishedAt;
  }

  async appendEvents(runId: string, inputs: RunEventInput[]): Promise<RunEvent[]> {
    const log = this.events.get(runId);
    if (!log) throw new ConcurrencyError(`Cannot append events to unknown run "${runId}"`);
    const appended = inputs.map((input, index) => ({
      ...structuredClone(input),
      seq: log.length + index + 1,
    }));
    log.push(...appended);
    return structuredClone(appended);
  }

  async readEvents(runId: string, afterSeq = 0): Promise<RunEvent[]> {
    const log = this.events.get(runId) ?? [];
    return structuredClone(log.filter((event) => event.seq > afterSeq));
  }

  async enqueueTasks(tasks: QueuedTask[]): Promise<void> {
    for (const task of tasks) {
      const index = this.queue.findIndex(
        (row) => row.runId === task.runId && row.taskId === task.taskId,
      );
      const row: QueueRow = { ...structuredClone(task) };
      if (index >= 0) this.queue[index] = row;
      else this.queue.push(row);
    }
  }

  async claimTasks(options: ClaimOptions): Promise<LeasedTask[]> {
    const { workerId, limit, leaseMs, now, handlers } = options;
    const leasedPerRun = new Map<string, number>();
    for (const row of this.queue) {
      if (row.workerId && (row.leaseExpiresAt ?? 0) > now) {
        leasedPerRun.set(row.runId, (leasedPerRun.get(row.runId) ?? 0) + 1);
      }
    }

    const candidates = this.queue
      .filter((row) => !row.workerId || (row.leaseExpiresAt ?? 0) <= now)
      .filter((row) => row.availableAt <= now)
      .filter((row) => !handlers || handlers.includes(row.handler))
      // A terminal run must never hand out more work, even if rows linger.
      .filter((row) => {
        const status = this.runs.get(row.runId)?.status;
        return status === 'queued' || status === 'running';
      })
      .sort((a, b) => a.availableAt - b.availableAt || a.taskId.localeCompare(b.taskId));

    const claimed: LeasedTask[] = [];
    for (const row of candidates) {
      if (claimed.length >= limit) break;
      const concurrency = this.runs.get(row.runId)?.concurrency ?? 1;
      const inFlight = leasedPerRun.get(row.runId) ?? 0;
      if (inFlight >= concurrency) continue;

      row.workerId = workerId;
      row.leaseExpiresAt = now + leaseMs;
      leasedPerRun.set(row.runId, inFlight + 1);
      claimed.push(structuredClone(row) as LeasedTask);
    }
    return claimed;
  }

  async renewLease(
    runId: string,
    taskId: string,
    workerId: string,
    leaseExpiresAt: number,
  ): Promise<boolean> {
    const row = this.queue.find((item) => item.runId === runId && item.taskId === taskId);
    if (!row || row.workerId !== workerId) return false;
    row.leaseExpiresAt = leaseExpiresAt;
    return true;
  }

  async dequeueTask(runId: string, taskId: string): Promise<void> {
    this.queue = this.queue.filter((row) => !(row.runId === runId && row.taskId === taskId));
  }

  async rescheduleTask(
    runId: string,
    taskId: string,
    attempt: number,
    availableAt: number,
  ): Promise<void> {
    const row = this.queue.find((item) => item.runId === runId && item.taskId === taskId);
    if (!row) return;
    row.attempt = attempt;
    row.availableAt = availableAt;
    delete row.workerId;
    delete row.leaseExpiresAt;
  }

  async findExpiredLeases(now: number, limit = 100): Promise<LeasedTask[]> {
    return this.queue
      .filter((row) => row.workerId !== undefined && (row.leaseExpiresAt ?? 0) <= now)
      .slice(0, limit)
      .map((row) => structuredClone(row) as LeasedTask);
  }

  async purgeRunQueue(runId: string): Promise<void> {
    this.queue = this.queue.filter((row) => row.runId !== runId);
  }

  async countLeased(runId: string, now: number): Promise<number> {
    return this.queue.filter(
      (row) => row.runId === runId && row.workerId !== undefined && (row.leaseExpiresAt ?? 0) > now,
    ).length;
  }

  async close(): Promise<void> {
    this.runs.clear();
    this.events.clear();
    this.byIdempotencyKey.clear();
    this.queue = [];
  }
}
