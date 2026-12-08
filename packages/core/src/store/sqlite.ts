import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

import { ConcurrencyError } from '../errors.js';
import type { RunEvent, RunEventInput, RunEventPayload } from '../events.js';
import type { JsonValue, ResolvedWorkflow, RunRecord, RunStatus } from '../types.js';
import type { ClaimOptions, LeasedTask, ListRunsOptions, QueuedTask, RunStore } from './types.js';

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  run_id           TEXT PRIMARY KEY,
  workflow_name    TEXT NOT NULL,
  workflow_version INTEGER NOT NULL,
  status           TEXT NOT NULL,
  definition       TEXT NOT NULL,
  input            TEXT NOT NULL,
  concurrency      INTEGER NOT NULL,
  created_at       INTEGER NOT NULL,
  started_at       INTEGER,
  finished_at      INTEGER,
  idempotency_key  TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_workflow_created ON runs (workflow_name, created_at DESC);

CREATE TABLE IF NOT EXISTS run_events (
  run_id  TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
  seq     INTEGER NOT NULL,
  at      INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS task_queue (
  run_id           TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
  task_id          TEXT NOT NULL,
  attempt          INTEGER NOT NULL,
  available_at     INTEGER NOT NULL,
  handler          TEXT NOT NULL,
  input            TEXT NOT NULL,
  timeout_ms       INTEGER,
  worker_id        TEXT,
  lease_expires_at INTEGER,
  PRIMARY KEY (run_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_queue_available ON task_queue (available_at);
CREATE INDEX IF NOT EXISTS idx_queue_lease ON task_queue (lease_expires_at) WHERE worker_id IS NOT NULL;
`;

interface RunRow {
  run_id: string;
  workflow_name: string;
  workflow_version: number;
  status: string;
  definition: string;
  input: string;
  concurrency: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  idempotency_key: string | null;
}

interface QueueRow {
  run_id: string;
  task_id: string;
  attempt: number;
  available_at: number;
  handler: string;
  input: string;
  timeout_ms: number | null;
  worker_id: string | null;
  lease_expires_at: number | null;
}

/**
 * SQLite-backed store. WAL mode plus `busy_timeout` lets several worker
 * processes on one host share a database file; the same SQL shape ports to
 * Postgres when runs outgrow a single node.
 */
export class SqliteRunStore implements RunStore {
  private readonly db: Database.Database;

  constructor(filename = ':memory:') {
    if (filename !== ':memory:') {
      mkdirSync(dirname(filename), { recursive: true });
    }
    this.db = new Database(filename);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }

  get schemaVersion(): number {
    const [row] = this.db.pragma('user_version') as Array<{ user_version: number }>;
    return row?.user_version ?? 0;
  }

  async createRun(record: RunRecord & { concurrency: number }): Promise<void> {
    try {
      this.db
        .prepare(
          `INSERT INTO runs (run_id, workflow_name, workflow_version, status, definition, input,
                             concurrency, created_at, started_at, finished_at, idempotency_key)
           VALUES (@run_id, @workflow_name, @workflow_version, @status, @definition, @input,
                   @concurrency, @created_at, @started_at, @finished_at, @idempotency_key)`,
        )
        .run({
          run_id: record.runId,
          workflow_name: record.workflowName,
          workflow_version: record.workflowVersion,
          status: record.status,
          definition: JSON.stringify(record.definition),
          input: JSON.stringify(record.input ?? null),
          concurrency: record.concurrency,
          created_at: record.createdAt,
          started_at: record.startedAt ?? null,
          finished_at: record.finishedAt ?? null,
          idempotency_key: record.idempotencyKey ?? null,
        });
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
        throw new ConcurrencyError(`Run "${record.runId}" or its idempotency key already exists`);
      }
      throw error;
    }
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const row = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) as
      RunRow | undefined;
    return row ? toRunRecord(row) : null;
  }

  async findRunByIdempotencyKey(key: string): Promise<RunRecord | null> {
    const row = this.db.prepare('SELECT * FROM runs WHERE idempotency_key = ?').get(key) as
      RunRow | undefined;
    return row ? toRunRecord(row) : null;
  }

  async listRuns(options: ListRunsOptions = {}): Promise<RunRecord[]> {
    const { clause, params } = runFilter(options);
    const rows = this.db
      .prepare(
        `SELECT * FROM runs ${clause} ORDER BY created_at DESC, run_id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, options.limit ?? 50, options.offset ?? 0) as RunRow[];
    return rows.map(toRunRecord);
  }

  async countRuns(options: Pick<ListRunsOptions, 'status' | 'workflowName'> = {}): Promise<number> {
    const { clause, params } = runFilter(options);
    const row = this.db.prepare(`SELECT COUNT(*) AS total FROM runs ${clause}`).get(...params) as {
      total: number;
    };
    return row.total;
  }

  async updateRunStatus(
    runId: string,
    status: RunStatus,
    timestamps: { startedAt?: number; finishedAt?: number } = {},
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE runs
            SET status = @status,
                started_at = COALESCE(@started_at, started_at),
                finished_at = COALESCE(@finished_at, finished_at)
          WHERE run_id = @run_id`,
      )
      .run({
        run_id: runId,
        status,
        started_at: timestamps.startedAt ?? null,
        finished_at: timestamps.finishedAt ?? null,
      });
  }

  async appendEvents(runId: string, inputs: RunEventInput[]): Promise<RunEvent[]> {
    if (inputs.length === 0) return [];
    const insert = this.db.prepare(
      'INSERT INTO run_events (run_id, seq, at, payload) VALUES (?, ?, ?, ?)',
    );
    const maxSeq = this.db.prepare(
      'SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?',
    );
    const exists = this.db.prepare('SELECT 1 FROM runs WHERE run_id = ?');

    const tx = this.db.transaction((events: RunEventInput[]): RunEvent[] => {
      if (!exists.get(runId)) {
        throw new ConcurrencyError(`Cannot append events to unknown run "${runId}"`);
      }
      const base = (maxSeq.get(runId) as { seq: number }).seq;
      return events.map((event, index) => {
        const seq = base + index + 1;
        insert.run(runId, seq, event.at, JSON.stringify(event.payload));
        return { ...event, seq };
      });
    });

    return tx(inputs);
  }

  async readEvents(runId: string, afterSeq = 0): Promise<RunEvent[]> {
    const rows = this.db
      .prepare(
        'SELECT run_id, seq, at, payload FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC',
      )
      .all(runId, afterSeq) as Array<{ run_id: string; seq: number; at: number; payload: string }>;
    return rows.map((row) => ({
      runId: row.run_id,
      seq: row.seq,
      at: row.at,
      payload: JSON.parse(row.payload) as RunEventPayload,
    }));
  }

  async enqueueTasks(tasks: QueuedTask[]): Promise<void> {
    if (tasks.length === 0) return;
    const insert = this.db.prepare(
      `INSERT INTO task_queue (run_id, task_id, attempt, available_at, handler, input, timeout_ms, worker_id, lease_expires_at)
       VALUES (@run_id, @task_id, @attempt, @available_at, @handler, @input, @timeout_ms, NULL, NULL)
       ON CONFLICT (run_id, task_id) DO UPDATE SET
         attempt = excluded.attempt,
         available_at = excluded.available_at,
         handler = excluded.handler,
         input = excluded.input,
         timeout_ms = excluded.timeout_ms,
         worker_id = NULL,
         lease_expires_at = NULL`,
    );
    const tx = this.db.transaction((rows: QueuedTask[]) => {
      for (const task of rows) {
        insert.run({
          run_id: task.runId,
          task_id: task.taskId,
          attempt: task.attempt,
          available_at: task.availableAt,
          handler: task.handler,
          input: JSON.stringify(task.input ?? null),
          timeout_ms: task.timeoutMs ?? null,
        });
      }
    });
    tx(tasks);
  }

  async claimTasks(options: ClaimOptions): Promise<LeasedTask[]> {
    const { workerId, limit, leaseMs, now, handlers } = options;
    if (limit <= 0) return [];

    const handlerClause =
      handlers && handlers.length > 0
        ? ` AND q.handler IN (${handlers.map(() => '?').join(',')})`
        : '';

    const candidates = this.db.prepare(
      `SELECT q.*, r.concurrency AS concurrency
         FROM task_queue q
         JOIN runs r ON r.run_id = q.run_id
        WHERE q.available_at <= ?
          AND (q.worker_id IS NULL OR q.lease_expires_at <= ?)
          AND r.status IN ('queued', 'running')
          ${handlerClause}
        ORDER BY q.available_at ASC, q.run_id ASC, q.task_id ASC
        LIMIT ?`,
    );
    const inFlight = this.db.prepare(
      `SELECT run_id, COUNT(*) AS leased
         FROM task_queue
        WHERE worker_id IS NOT NULL AND lease_expires_at > ?
        GROUP BY run_id`,
    );
    const lease = this.db.prepare(
      `UPDATE task_queue
          SET worker_id = ?, lease_expires_at = ?
        WHERE run_id = ? AND task_id = ?
          AND (worker_id IS NULL OR lease_expires_at <= ?)`,
    );

    // Over-fetch: candidates may be filtered out by their run's concurrency cap.
    const fetchLimit = Math.min(limit * 8, 512);

    const tx = this.db.transaction((): LeasedTask[] => {
      const counts = new Map<string, number>(
        (inFlight.all(now) as Array<{ run_id: string; leased: number }>).map((row) => [
          row.run_id,
          row.leased,
        ]),
      );
      const rows = candidates.all(
        now,
        now,
        ...(handlers && handlers.length > 0 ? handlers : []),
        fetchLimit,
      ) as Array<QueueRow & { concurrency: number }>;

      const claimed: LeasedTask[] = [];
      for (const row of rows) {
        if (claimed.length >= limit) break;
        const used = counts.get(row.run_id) ?? 0;
        if (used >= row.concurrency) continue;
        const result = lease.run(workerId, now + leaseMs, row.run_id, row.task_id, now);
        if (result.changes === 0) continue;
        counts.set(row.run_id, used + 1);
        claimed.push({ ...toQueuedTask(row), workerId, leaseExpiresAt: now + leaseMs });
      }
      return claimed;
    });

    return tx();
  }

  async renewLease(
    runId: string,
    taskId: string,
    workerId: string,
    leaseExpiresAt: number,
  ): Promise<boolean> {
    const result = this.db
      .prepare(
        'UPDATE task_queue SET lease_expires_at = ? WHERE run_id = ? AND task_id = ? AND worker_id = ?',
      )
      .run(leaseExpiresAt, runId, taskId, workerId);
    return result.changes > 0;
  }

  async dequeueTask(runId: string, taskId: string): Promise<void> {
    this.db.prepare('DELETE FROM task_queue WHERE run_id = ? AND task_id = ?').run(runId, taskId);
  }

  async rescheduleTask(
    runId: string,
    taskId: string,
    attempt: number,
    availableAt: number,
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE task_queue
            SET attempt = ?, available_at = ?, worker_id = NULL, lease_expires_at = NULL
          WHERE run_id = ? AND task_id = ?`,
      )
      .run(attempt, availableAt, runId, taskId);
  }

  async findExpiredLeases(now: number, limit = 100): Promise<LeasedTask[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_queue
          WHERE worker_id IS NOT NULL AND lease_expires_at <= ?
          ORDER BY lease_expires_at ASC
          LIMIT ?`,
      )
      .all(now, limit) as QueueRow[];
    return rows.map((row) => ({
      ...toQueuedTask(row),
      workerId: row.worker_id!,
      leaseExpiresAt: row.lease_expires_at!,
    }));
  }

  async purgeRunQueue(runId: string): Promise<void> {
    this.db.prepare('DELETE FROM task_queue WHERE run_id = ?').run(runId);
  }

  async countLeased(runId: string, now: number): Promise<number> {
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS leased FROM task_queue WHERE run_id = ? AND worker_id IS NOT NULL AND lease_expires_at > ?',
      )
      .get(runId, now) as { leased: number };
    return row.leased;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

function runFilter(options: Pick<ListRunsOptions, 'status' | 'workflowName'>): {
  clause: string;
  params: unknown[];
} {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.status) {
    conditions.push('status = ?');
    params.push(options.status);
  }
  if (options.workflowName) {
    conditions.push('workflow_name = ?');
    params.push(options.workflowName);
  }
  return { clause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

function toRunRecord(row: RunRow): RunRecord {
  const record: RunRecord = {
    runId: row.run_id,
    workflowName: row.workflow_name,
    workflowVersion: row.workflow_version,
    status: row.status as RunStatus,
    definition: JSON.parse(row.definition) as ResolvedWorkflow,
    input: JSON.parse(row.input) as JsonValue,
    createdAt: row.created_at,
  };
  if (row.started_at !== null) record.startedAt = row.started_at;
  if (row.finished_at !== null) record.finishedAt = row.finished_at;
  if (row.idempotency_key !== null) record.idempotencyKey = row.idempotency_key;
  return record;
}

function toQueuedTask(row: QueueRow): QueuedTask {
  const task: QueuedTask = {
    runId: row.run_id,
    taskId: row.task_id,
    attempt: row.attempt,
    availableAt: row.available_at,
    handler: row.handler,
    input: JSON.parse(row.input) as JsonValue,
  };
  if (row.timeout_ms !== null) task.timeoutMs = row.timeout_ms;
  return task;
}
