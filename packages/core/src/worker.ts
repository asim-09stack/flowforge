import { systemClock, type Clock } from './clock.js';
import type { WorkflowEngine } from './engine.js';
import { HandlerNotFoundError, NonRetryableError, TaskTimeoutError } from './errors.js';
import { silentLogger, type Logger } from './logger.js';
import type { LeasedTask } from './store/types.js';
import type { JsonValue, TaskFailure } from './types.js';

/** Everything a handler is given about the attempt it is executing. */
export interface TaskContext {
  runId: string;
  taskId: string;
  /** 1-based attempt number; handlers can use it to adapt behaviour on retry. */
  attempt: number;
  input: JsonValue;
  /** Aborted when the attempt exceeds its timeout or the worker shuts down. */
  signal: AbortSignal;
  logger: Logger;
  /** Extend the lease from inside a long-running handler. */
  heartbeat(): Promise<boolean>;
}

export type TaskHandler = (context: TaskContext) => Promise<JsonValue | void> | JsonValue | void;

/** Name-to-function map of everything this worker process can execute. */
export class HandlerRegistry {
  private readonly handlers = new Map<string, TaskHandler>();

  register(name: string, handler: TaskHandler): this {
    if (this.handlers.has(name)) {
      throw new Error(`Handler "${name}" is already registered`);
    }
    this.handlers.set(name, handler);
    return this;
  }

  /** Register many at once; handy for wiring a module of handlers. */
  registerAll(handlers: Record<string, TaskHandler>): this {
    for (const [name, handler] of Object.entries(handlers)) this.register(name, handler);
    return this;
  }

  get(name: string): TaskHandler | undefined {
    return this.handlers.get(name);
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  names(): string[] {
    return [...this.handlers.keys()].sort();
  }
}

export interface WorkerConfig {
  engine: WorkflowEngine;
  registry: HandlerRegistry;
  /** Identifies the lease holder; defaults to `worker-<pid>-<random>`. */
  workerId?: string;
  /** Tasks executed in parallel per poll. */
  concurrency?: number;
  /** Idle delay between polls that returned nothing. */
  pollIntervalMs?: number;
  leaseMs?: number;
  /** Lease renewal cadence; set to 0 to disable automatic heartbeats. */
  heartbeatIntervalMs?: number;
  /** Also reclaim leases abandoned by other workers. */
  reclaimExpiredLeases?: boolean;
  clock?: Clock;
  logger?: Logger;
}

/**
 * Pull-based worker.
 *
 * Workers are stateless and interchangeable: they lease work, execute it, and
 * report the outcome. All scheduling decisions stay in the engine, so adding
 * capacity is just starting another process.
 */
export class Worker {
  readonly workerId: string;
  private readonly engine: WorkflowEngine;
  private readonly registry: HandlerRegistry;
  private readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly shouldReclaim: boolean;
  private readonly clock: Clock;
  private readonly logger: Logger;

  private running = false;
  private loop: Promise<void> | null = null;
  private readonly shutdown = new AbortController();

  constructor(config: WorkerConfig) {
    this.engine = config.engine;
    this.registry = config.registry;
    this.workerId =
      config.workerId ?? `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    this.concurrency = config.concurrency ?? 4;
    this.pollIntervalMs = config.pollIntervalMs ?? 250;
    this.leaseMs = config.leaseMs ?? 30_000;
    this.heartbeatIntervalMs = config.heartbeatIntervalMs ?? Math.floor(this.leaseMs / 3);
    this.shouldReclaim = config.reclaimExpiredLeases ?? true;
    this.clock = config.clock ?? systemClock;
    this.logger = (config.logger ?? silentLogger).child({ workerId: this.workerId });
  }

  /** Begin polling. Resolves immediately; use `stop()` to drain and exit. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.info('worker started', {
      concurrency: this.concurrency,
      handlers: this.registry.names(),
    });
    this.loop = this.pollLoop();
  }

  /**
   * Stop polling, abort in-flight handlers, and wait for the loop to exit.
   *
   * Safe to call on a worker that was never started: handlers driven through
   * `runOnce()` still receive the abort so shutdown is uniform.
   */
  async stop(): Promise<void> {
    const wasRunning = this.running;
    this.running = false;
    this.shutdown.abort();
    await this.loop?.catch(() => undefined);
    this.loop = null;
    if (wasRunning) this.logger.info('worker stopped');
  }

  /**
   * Claim and execute one batch of tasks.
   *
   * Exposed separately from `start()` so tests can drive the worker one batch
   * at a time under a manual clock, with no timers involved.
   *
   * @returns the number of tasks executed.
   */
  async runOnce(): Promise<number> {
    if (this.shouldReclaim) {
      await this.engine.reclaimExpiredLeases();
    }

    const claimed = await this.engine.claim({
      workerId: this.workerId,
      limit: this.concurrency,
      handlers: this.registry.names(),
      leaseMs: this.leaseMs,
    });

    await Promise.all(claimed.map((task) => this.execute(task)));
    return claimed.length;
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      let executed = 0;
      try {
        executed = await this.runOnce();
      } catch (error) {
        this.logger.error('worker poll failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (executed === 0 && this.running) {
        await this.clock.sleep(this.pollIntervalMs);
      }
    }
  }

  private async execute(task: LeasedTask): Promise<void> {
    const logger = this.logger.child({
      runId: task.runId,
      taskId: task.taskId,
      attempt: task.attempt,
    });
    const handler = this.registry.get(task.handler);

    if (!handler) {
      const error = new HandlerNotFoundError(task.handler);
      logger.error('handler not found', { handler: task.handler });
      await this.engine.reportFailure({
        runId: task.runId,
        taskId: task.taskId,
        attempt: task.attempt,
        workerId: this.workerId,
        error: { message: error.message, code: error.code, retryable: false },
      });
      return;
    }

    const controller = new AbortController();
    const onShutdown = (): void => controller.abort();
    this.shutdown.signal.addEventListener('abort', onShutdown, { once: true });

    const heartbeat = async (): Promise<boolean> =>
      this.engine.heartbeat({
        runId: task.runId,
        taskId: task.taskId,
        attempt: task.attempt,
        workerId: this.workerId,
        leaseMs: this.leaseMs,
      });

    const context: TaskContext = {
      runId: task.runId,
      taskId: task.taskId,
      attempt: task.attempt,
      input: task.input,
      signal: controller.signal,
      logger,
      heartbeat,
    };

    const timeout = task.timeoutMs ? this.startTimeout(task.timeoutMs, controller) : null;
    const keepAlive =
      this.heartbeatIntervalMs > 0 ? this.startHeartbeat(heartbeat, controller) : null;

    try {
      const work = Promise.resolve().then(() => handler(context));
      const output = timeout ? await Promise.race([work, timeout.promise]) : await work;
      logger.debug('task succeeded');
      await this.engine.reportSuccess({
        runId: task.runId,
        taskId: task.taskId,
        attempt: task.attempt,
        workerId: this.workerId,
        output: (output ?? null) as JsonValue,
      });
    } catch (error) {
      const failure = toTaskFailure(error);
      logger.warn('task failed', { error: failure.message, retryable: failure.retryable });
      await this.engine.reportFailure({
        runId: task.runId,
        taskId: task.taskId,
        attempt: task.attempt,
        workerId: this.workerId,
        error: failure,
      });
    } finally {
      timeout?.cancel();
      keepAlive?.cancel();
      controller.abort();
      this.shutdown.signal.removeEventListener('abort', onShutdown);
    }
  }

  /** A promise that rejects with `TaskTimeoutError` once the budget elapses. */
  private startTimeout(
    timeoutMs: number,
    controller: AbortController,
  ): { promise: Promise<never>; cancel: () => void } {
    let cancelled = false;
    const promise = new Promise<never>((_resolve, reject) => {
      void this.clock.sleep(timeoutMs).then(() => {
        if (cancelled) return;
        controller.abort();
        reject(new TaskTimeoutError(timeoutMs));
      });
    });
    // The race may already have settled; swallow the late rejection.
    promise.catch(() => undefined);
    return { promise, cancel: () => void (cancelled = true) };
  }

  /** Renew the lease on a cadence so long tasks are not reclaimed mid-flight. */
  private startHeartbeat(
    heartbeat: () => Promise<boolean>,
    controller: AbortController,
  ): { cancel: () => void } {
    let cancelled = false;
    const tick = async (): Promise<void> => {
      while (!cancelled && !controller.signal.aborted) {
        await this.clock.sleep(this.heartbeatIntervalMs);
        if (cancelled || controller.signal.aborted) return;
        const renewed = await heartbeat().catch(() => false);
        if (!renewed) {
          this.logger.warn('lease lost while task was running');
          return;
        }
      }
    };
    void tick();
    return { cancel: () => void (cancelled = true) };
  }
}

/** Translate a thrown value into the engine's failure shape. */
export function toTaskFailure(error: unknown): TaskFailure {
  if (error instanceof NonRetryableError) {
    return { message: error.message, code: error.code, retryable: false, ...stackOf(error) };
  }
  if (error instanceof TaskTimeoutError) {
    return { message: error.message, code: error.code, retryable: true, ...stackOf(error) };
  }
  if (error instanceof Error) {
    const code = (error as Error & { code?: string }).code;
    return {
      message: error.message || error.name,
      retryable: true,
      ...(code ? { code } : {}),
      ...stackOf(error),
    };
  }
  return { message: String(error), retryable: true };
}

function stackOf(error: Error): { stack?: string } {
  return error.stack ? { stack: error.stack.split('\n').slice(0, 8).join('\n') } : {};
}
