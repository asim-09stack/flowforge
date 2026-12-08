import { randomUUID } from 'node:crypto';

import { systemClock, type Clock } from './clock.js';
import { TaskGraph } from './dag.js';
import {
  ExpressionError,
  RunNotFoundError,
  WorkflowValidationError,
  type FlowForgeError,
} from './errors.js';
import {
  initialState,
  replay,
  type RunEvent,
  type RunEventInput,
  type RunEventPayload,
} from './events.js';
import { referencedTaskIds, resolveExpressions, type ExpressionScope } from './expr.js';
import { silentLogger, type Logger } from './logger.js';
import { backoffDelay, defaultRandom, shouldRetry, type Random } from './retry.js';
import { planAdvance } from './scheduler.js';
import type { LeasedTask, QueuedTask, RunStore } from './store/types.js';
import {
  TERMINAL_RUN_STATUSES,
  type JsonValue,
  type RunRecord,
  type RunState,
  type TaskFailure,
  type WorkflowDefinition,
} from './types.js';

export interface EngineConfig {
  store: RunStore;
  clock?: Clock;
  random?: Random;
  logger?: Logger;
  generateRunId?: () => string;
  /** Default lease duration handed to workers when claiming tasks. */
  leaseMs?: number;
}

export interface SubmitOptions {
  /** A registered workflow name, or an inline definition to validate and run. */
  workflow: string | WorkflowDefinition;
  input?: JsonValue;
  /** Repeated submissions with the same key return the original run. */
  idempotencyKey?: string;
}

export interface ClaimRequest {
  workerId: string;
  limit?: number;
  handlers?: string[];
  leaseMs?: number;
}

export interface TaskReport {
  runId: string;
  taskId: string;
  attempt: number;
  workerId?: string;
}

export type EngineListener = (event: RunEvent) => void;

/** Why a task report was ignored, surfaced to workers and tests. */
export type ReportOutcome = 'accepted' | 'stale';

/**
 * The orchestrator.
 *
 * The engine is the only component that writes events, which keeps every state
 * transition in one place and makes run history a faithful audit log. It owns
 * no timers and no threads: callers (an HTTP server, a worker pool, a test)
 * drive it, so the same code path runs in production and under a manual clock.
 */
export class WorkflowEngine {
  private readonly store: RunStore;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly logger: Logger;
  private readonly generateRunId: () => string;
  private readonly leaseMs: number;

  private readonly workflows = new Map<string, TaskGraph>();
  private readonly graphCache = new Map<string, TaskGraph>();
  private readonly listeners = new Set<EngineListener>();

  constructor(config: EngineConfig) {
    this.store = config.store;
    this.clock = config.clock ?? systemClock;
    this.random = config.random ?? defaultRandom;
    this.logger = config.logger ?? silentLogger;
    this.generateRunId = config.generateRunId ?? defaultRunId;
    this.leaseMs = config.leaseMs ?? 30_000;
  }

  // ---------------------------------------------------------------- registry

  /** Validate and register a workflow definition under its name. */
  register(definition: WorkflowDefinition): TaskGraph {
    const graph = TaskGraph.from(definition);
    this.validateExpressionReferences(graph);
    this.workflows.set(graph.workflow.name, graph);
    this.logger.info('workflow registered', {
      workflow: graph.workflow.name,
      version: graph.workflow.version,
      tasks: graph.taskIds.length,
    });
    return graph;
  }

  workflow(name: string): TaskGraph | undefined {
    return this.workflows.get(name);
  }

  listWorkflows(): TaskGraph[] {
    return [...this.workflows.values()];
  }

  // ------------------------------------------------------------------ events

  on(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ------------------------------------------------------------------- runs

  async submit(options: SubmitOptions): Promise<RunRecord> {
    const graph = this.resolveGraph(options.workflow);
    const input = options.input ?? null;

    if (options.idempotencyKey) {
      const existing = await this.store.findRunByIdempotencyKey(options.idempotencyKey);
      if (existing) {
        this.logger.debug('idempotent submit returned existing run', {
          runId: existing.runId,
          idempotencyKey: options.idempotencyKey,
        });
        return existing;
      }
    }

    const now = this.clock.now();
    const runId = this.generateRunId();
    const record: RunRecord = {
      runId,
      workflowName: graph.workflow.name,
      workflowVersion: graph.workflow.version,
      status: 'queued',
      definition: graph.workflow,
      input,
      createdAt: now,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    };

    await this.store.createRun({ ...record, concurrency: graph.workflow.concurrency });
    this.graphCache.set(runId, graph);
    await this.append(runId, [
      {
        type: 'run.created',
        input,
        workflowName: graph.workflow.name,
        workflowVersion: graph.workflow.version,
      },
    ]);

    this.logger.info('run submitted', { runId, workflow: graph.workflow.name });
    await this.advance(runId);
    return (await this.store.getRun(runId)) ?? record;
  }

  /** Fold a run's event log into its current state. */
  async getState(runId: string): Promise<RunState> {
    const record = await this.requireRun(runId);
    const graph = await this.graphFor(record);
    const events = await this.store.readEvents(runId);
    const base = initialState(runId, graph, record.createdAt, record.input);
    return replay(base, events);
  }

  async getRun(runId: string): Promise<RunRecord> {
    return this.requireRun(runId);
  }

  async listRuns(options?: Parameters<RunStore['listRuns']>[0]): Promise<RunRecord[]> {
    return this.store.listRuns(options);
  }

  async countRuns(options?: Parameters<RunStore['countRuns']>[0]): Promise<number> {
    return this.store.countRuns(options);
  }

  async readEvents(runId: string, afterSeq = 0): Promise<RunEvent[]> {
    await this.requireRun(runId);
    return this.store.readEvents(runId, afterSeq);
  }

  async cancel(runId: string, reason = 'cancelled by operator'): Promise<RunState> {
    const state = await this.getState(runId);
    if (TERMINAL_RUN_STATUSES.includes(state.status)) return state;

    const payloads: RunEventPayload[] = Object.values(state.tasks)
      .filter((task) => !['succeeded', 'failed', 'skipped', 'cancelled'].includes(task.status))
      .map((task) => ({ type: 'task.cancelled', taskId: task.id }) as RunEventPayload);
    payloads.push({ type: 'run.cancelled', reason });

    await this.store.purgeRunQueue(runId);
    const events = await this.append(runId, payloads);
    this.logger.info('run cancelled', { runId, reason });
    return replay(state, events);
  }

  // ------------------------------------------------------------ task dispatch

  /**
   * Lease due tasks for a worker. Emits `task.started` for each leased task so
   * that the event log reflects dispatch, not just completion.
   */
  async claim(request: ClaimRequest): Promise<LeasedTask[]> {
    const now = this.clock.now();
    const leaseMs = request.leaseMs ?? this.leaseMs;
    const claimed = await this.store.claimTasks({
      workerId: request.workerId,
      limit: request.limit ?? 1,
      leaseMs,
      now,
      ...(request.handlers ? { handlers: request.handlers } : {}),
    });

    for (const task of claimed) {
      await this.append(task.runId, [
        {
          type: 'task.started',
          taskId: task.taskId,
          attempt: task.attempt,
          workerId: task.workerId,
          leaseExpiresAt: task.leaseExpiresAt,
        },
      ]);
    }
    return claimed;
  }

  async heartbeat(report: TaskReport & { workerId: string; leaseMs?: number }): Promise<boolean> {
    const expiresAt = this.clock.now() + (report.leaseMs ?? this.leaseMs);
    const renewed = await this.store.renewLease(
      report.runId,
      report.taskId,
      report.workerId,
      expiresAt,
    );
    if (renewed) {
      await this.append(report.runId, [
        {
          type: 'task.lease.renewed',
          taskId: report.taskId,
          workerId: report.workerId,
          leaseExpiresAt: expiresAt,
        },
      ]);
    }
    return renewed;
  }

  async reportSuccess(report: TaskReport & { output?: JsonValue }): Promise<ReportOutcome> {
    const state = await this.getState(report.runId);
    if (!this.isCurrentAttempt(state, report)) {
      this.logger.warn('ignored stale success report', { ...report });
      return 'stale';
    }

    await this.store.dequeueTask(report.runId, report.taskId);
    await this.append(report.runId, [
      {
        type: 'task.succeeded',
        taskId: report.taskId,
        attempt: report.attempt,
        output: report.output ?? null,
      },
    ]);
    await this.advance(report.runId);
    return 'accepted';
  }

  async reportFailure(report: TaskReport & { error: TaskFailure }): Promise<ReportOutcome> {
    const state = await this.getState(report.runId);
    if (!this.isCurrentAttempt(state, report)) {
      this.logger.warn('ignored stale failure report', { ...report, error: report.error.message });
      return 'stale';
    }

    const graph = await this.graphFor(await this.requireRun(report.runId));
    const policy = graph.task(report.taskId)!.retry;

    if (shouldRetry(policy, report.attempt, report.error)) {
      const delay = backoffDelay(policy, report.attempt + 1, this.random);
      const availableAt = this.clock.now() + delay;
      await this.store.rescheduleTask(report.runId, report.taskId, report.attempt + 1, availableAt);
      await this.append(report.runId, [
        {
          type: 'task.failed',
          taskId: report.taskId,
          attempt: report.attempt,
          error: report.error,
        },
        {
          type: 'task.retry.scheduled',
          taskId: report.taskId,
          attempt: report.attempt + 1,
          availableAt,
        },
      ]);
      this.logger.info('task retry scheduled', {
        runId: report.runId,
        taskId: report.taskId,
        attempt: report.attempt + 1,
        delayMs: delay,
      });
      return 'accepted';
    }

    await this.store.dequeueTask(report.runId, report.taskId);
    await this.append(report.runId, [
      { type: 'task.failed', taskId: report.taskId, attempt: report.attempt, error: report.error },
    ]);
    await this.advance(report.runId);
    return 'accepted';
  }

  /**
   * Return tasks whose worker stopped heartbeating to the queue.
   *
   * This is what makes worker crashes recoverable: the lease, not the worker,
   * owns the task, so any surviving node can pick the work back up.
   *
   * @returns the number of tasks reclaimed.
   */
  async reclaimExpiredLeases(limit = 100): Promise<number> {
    const now = this.clock.now();
    const expired = await this.store.findExpiredLeases(now, limit);

    for (const task of expired) {
      const graph = await this.graphFor(await this.requireRun(task.runId));
      const policy = graph.task(task.taskId)?.retry;
      if (!policy) continue;

      await this.append(task.runId, [
        {
          type: 'task.lease.expired',
          taskId: task.taskId,
          attempt: task.attempt,
          workerId: task.workerId,
        },
      ]);

      const failure: TaskFailure = {
        message: `Lease held by worker "${task.workerId}" expired before completion`,
        code: 'LEASE_EXPIRED',
        retryable: true,
      };

      if (shouldRetry(policy, task.attempt, failure)) {
        const delay = backoffDelay(policy, task.attempt + 1, this.random);
        await this.store.rescheduleTask(task.runId, task.taskId, task.attempt + 1, now + delay);
      } else {
        await this.store.dequeueTask(task.runId, task.taskId);
        await this.append(task.runId, [
          { type: 'task.failed', taskId: task.taskId, attempt: task.attempt, error: failure },
        ]);
        await this.advance(task.runId);
      }
    }

    if (expired.length > 0) {
      this.logger.warn('reclaimed expired leases', { count: expired.length });
    }
    return expired.length;
  }

  // ---------------------------------------------------------------- internals

  /**
   * Push a run as far forward as its current state allows: mark newly-ready
   * tasks, enqueue them with resolved inputs, cascade skips, and finalise.
   */
  async advance(runId: string): Promise<RunState> {
    const record = await this.requireRun(runId);
    const graph = await this.graphFor(record);
    let state = await this.getState(runId);

    // Each pass can unblock the next level; input-resolution failures also
    // require another pass to cascade their skips.
    for (let pass = 0; pass <= graph.taskIds.length; pass += 1) {
      const plan = planAdvance({ graph, state });
      if (plan.events.length === 0) return state;

      const queued: QueuedTask[] = [];
      const failures: RunEventPayload[] = [];

      for (const taskId of plan.newlyReady) {
        const task = graph.task(taskId)!;
        try {
          const input = resolveExpressions(task.input, this.scopeFor(state));
          queued.push({
            runId,
            taskId,
            attempt: 1,
            availableAt: this.clock.now(),
            handler: task.handler,
            input,
            ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
          });
        } catch (error) {
          const expressionError = error as ExpressionError;
          failures.push({
            type: 'task.failed',
            taskId,
            attempt: 1,
            error: {
              message: expressionError.message,
              code: expressionError.code ?? 'EXPRESSION_ERROR',
              retryable: false,
            },
          });
        }
      }

      const events = await this.append(runId, [...plan.events, ...failures]);
      if (queued.length > 0) {
        await this.store.enqueueTasks(queued);
      }
      state = replay(state, events);

      if (failures.length === 0) return state;
    }

    return state;
  }

  private scopeFor(state: RunState): ExpressionScope {
    const tasks: ExpressionScope['tasks'] = {};
    for (const task of Object.values(state.tasks)) {
      if (task.status === 'succeeded') {
        tasks[task.id] = { output: task.output ?? null };
      }
    }
    return { run: { input: state.input }, tasks };
  }

  /**
   * Append events, mirror run-level status onto the run row, and fan out to
   * listeners. Listener errors are logged, never propagated.
   */
  private async append(runId: string, payloads: RunEventPayload[]): Promise<RunEvent[]> {
    if (payloads.length === 0) return [];
    const at = this.clock.now();
    const inputs: RunEventInput[] = payloads.map((payload) => ({ runId, at, payload }));
    const events = await this.store.appendEvents(runId, inputs);

    for (const event of events) {
      const payload = event.payload;
      if (payload.type === 'run.started') {
        await this.store.updateRunStatus(runId, 'running', { startedAt: event.at });
      } else if (payload.type === 'run.completed') {
        await this.store.updateRunStatus(runId, payload.status, { finishedAt: event.at });
      } else if (payload.type === 'run.cancelled') {
        await this.store.updateRunStatus(runId, 'cancelled', { finishedAt: event.at });
      }
    }

    for (const event of events) {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (error) {
          this.logger.error('engine listener threw', {
            runId,
            seq: event.seq,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    return events;
  }

  /** A report is current only for the running attempt held by the same worker. */
  private isCurrentAttempt(state: RunState, report: TaskReport): boolean {
    const task = state.tasks[report.taskId];
    if (!task) return false;
    if (task.status !== 'running') return false;
    if (task.attempt !== report.attempt) return false;
    if (report.workerId && task.workerId && task.workerId !== report.workerId) return false;
    return true;
  }

  private resolveGraph(workflow: string | WorkflowDefinition): TaskGraph {
    if (typeof workflow === 'string') {
      const registered = this.workflows.get(workflow);
      if (!registered) {
        throw new WorkflowValidationError(`Workflow "${workflow}" is not registered`, [
          `unknown workflow "${workflow}"`,
        ]);
      }
      return registered;
    }
    const graph = TaskGraph.from(workflow);
    this.validateExpressionReferences(graph);
    return graph;
  }

  private async graphFor(record: RunRecord): Promise<TaskGraph> {
    const cached = this.graphCache.get(record.runId);
    if (cached) return cached;
    const graph = TaskGraph.from(record.definition);
    this.graphCache.set(record.runId, graph);
    return graph;
  }

  private async requireRun(runId: string): Promise<RunRecord> {
    const record = await this.store.getRun(runId);
    if (!record) throw new RunNotFoundError(runId);
    return record;
  }

  /**
   * Reject definitions whose `${{ tasks.x }}` references point at tasks that
   * are not declared upstream — otherwise the error would only surface at
   * dispatch time, halfway through a run.
   */
  private validateExpressionReferences(graph: TaskGraph): void {
    const issues: string[] = [];
    for (const task of graph.tasks) {
      const referenced = referencedTaskIdsSafe(task.input, issues, task.id);
      for (const ref of referenced) {
        if (!graph.task(ref)) {
          issues.push(`task "${task.id}" references output of unknown task "${ref}"`);
        } else if (!graph.dependenciesOf(task.id).includes(ref)) {
          issues.push(
            `task "${task.id}" references output of "${ref}" but does not declare it in dependsOn`,
          );
        }
      }
    }
    if (issues.length > 0) {
      throw new WorkflowValidationError('Workflow definition is invalid', issues);
    }
  }
}

/** Collect expression references, downgrading malformed paths to issues. */
function referencedTaskIdsSafe(
  input: JsonValue | undefined,
  issues: string[],
  taskId: string,
): string[] {
  try {
    return referencedTaskIds(input);
  } catch (error) {
    issues.push(
      `task "${taskId}" has a malformed expression: ${(error as FlowForgeError).message}`,
    );
    return [];
  }
}

function defaultRunId(): string {
  return `run_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}
