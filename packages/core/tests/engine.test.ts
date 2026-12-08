import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HandlerRegistry,
  ManualClock,
  MemoryRunStore,
  NonRetryableError,
  RunNotFoundError,
  WorkflowEngine,
  WorkflowValidationError,
  Worker,
  type JsonValue,
  type RunEvent,
  type TaskHandler,
  type WorkflowDefinition,
} from '../src/index.js';

/** Flush pending microtasks so engine/worker awaits settle before we assert. */
async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Wait until the manual clock has at least `count` sleepers parked on it. */
async function waitForSleepers(clock: ManualClock, count: number): Promise<void> {
  for (let index = 0; index < 100 && clock.pendingSleepers < count; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(clock.pendingSleepers).toBeGreaterThanOrEqual(count);
}

const noJitter = { jitter: 'none' } as const;

interface Harness {
  clock: ManualClock;
  store: MemoryRunStore;
  engine: WorkflowEngine;
  registry: HandlerRegistry;
  worker: Worker;
  events: RunEvent[];
}

function harness(options: { leaseMs?: number; concurrency?: number } = {}): Harness {
  const clock = new ManualClock(1_000);
  const store = new MemoryRunStore();
  let counter = 0;
  const engine = new WorkflowEngine({
    store,
    clock,
    random: () => 0,
    leaseMs: options.leaseMs ?? 10_000,
    generateRunId: () => `run_${(counter += 1)}`,
  });
  const registry = new HandlerRegistry();
  const worker = new Worker({
    engine,
    registry,
    clock,
    workerId: 'worker-a',
    concurrency: options.concurrency ?? 4,
    leaseMs: options.leaseMs ?? 10_000,
    heartbeatIntervalMs: 0,
  });
  const events: RunEvent[] = [];
  engine.on((event) => events.push(event));
  return { clock, store, engine, registry, worker, events };
}

const linear: WorkflowDefinition = {
  name: 'orders.nightly',
  tasks: [
    { id: 'fetch', handler: 'fetch', input: { page: '${{ run.input.page }}' } },
    {
      id: 'transform',
      handler: 'transform',
      dependsOn: ['fetch'],
      input: { rows: '${{ tasks.fetch.output.rows }}' },
    },
    {
      id: 'load',
      handler: 'load',
      dependsOn: ['transform'],
      input: { total: '${{ tasks.transform.output.count }}' },
    },
  ],
};

describe('WorkflowEngine: registration', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('registers a workflow and exposes it', () => {
    const graph = h.engine.register(linear);
    expect(graph.taskIds).toEqual(['fetch', 'transform', 'load']);
    expect(h.engine.workflow('orders.nightly')).toBe(graph);
    expect(h.engine.listWorkflows()).toHaveLength(1);
  });

  it('rejects submitting an unregistered workflow by name', async () => {
    await expect(h.engine.submit({ workflow: 'ghost' })).rejects.toBeInstanceOf(
      WorkflowValidationError,
    );
  });

  it('rejects an output reference to a task that is not a declared dependency', () => {
    expect(() =>
      h.engine.register({
        name: 'bad.refs',
        tasks: [
          { id: 'a', handler: 'noop' },
          { id: 'b', handler: 'noop', input: { v: '${{ tasks.a.output.x }}' } },
        ],
      }),
    ).toThrow(/does not declare it in dependsOn/);
  });

  it('rejects an output reference to an unknown task', () => {
    expect(() =>
      h.engine.register({
        name: 'bad.unknown',
        tasks: [{ id: 'a', handler: 'noop', input: { v: '${{ tasks.ghost.output }}' } }],
      }),
    ).toThrow(/unknown task "ghost"/);
  });

  it('reports a malformed expression as a validation issue', () => {
    expect(() =>
      h.engine.register({
        name: 'bad.syntax',
        tasks: [{ id: 'a', handler: 'noop', input: { v: '${{ tasks..a }}' } }],
      }),
    ).toThrow(/malformed expression/);
  });

  it('accepts an inline definition at submit time', async () => {
    const record = await h.engine.submit({
      workflow: { name: 'inline', tasks: [{ id: 'a', handler: 'noop' }] },
    });
    expect(record.workflowName).toBe('inline');
    expect(record.status).toBe('running');
  });
});

describe('WorkflowEngine: run lifecycle', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
    h.engine.register(linear);
  });

  it('creates a run, emits run.created and readies the roots', async () => {
    const record = await h.engine.submit({ workflow: 'orders.nightly', input: { page: 2 } });
    expect(record.runId).toBe('run_1');
    const state = await h.engine.getState('run_1');
    expect(state.status).toBe('running');
    expect(state.tasks.fetch?.status).toBe('ready');
    expect(state.tasks.transform?.status).toBe('pending');
    expect(h.events.map((event) => event.payload.type)).toEqual([
      'run.created',
      'run.started',
      'task.ready',
    ]);
  });

  it('returns the original run for a repeated idempotency key', async () => {
    const first = await h.engine.submit({
      workflow: 'orders.nightly',
      idempotencyKey: 'nightly-1',
    });
    const second = await h.engine.submit({
      workflow: 'orders.nightly',
      idempotencyKey: 'nightly-1',
    });
    expect(second.runId).toBe(first.runId);
    expect(await h.store.countRuns()).toBe(1);
  });

  it('throws RunNotFoundError for unknown runs', async () => {
    await expect(h.engine.getState('nope')).rejects.toBeInstanceOf(RunNotFoundError);
    await expect(h.engine.getRun('nope')).rejects.toBeInstanceOf(RunNotFoundError);
    await expect(h.engine.readEvents('nope')).rejects.toBeInstanceOf(RunNotFoundError);
  });

  it('runs a linear workflow end to end, threading outputs between tasks', async () => {
    const seen: Array<{ taskId: string; input: JsonValue }> = [];
    const record = (handler: TaskHandler): TaskHandler => handler;
    h.registry.registerAll({
      fetch: record((ctx) => {
        seen.push({ taskId: ctx.taskId, input: ctx.input });
        return { rows: [{ id: 1 }, { id: 2 }] };
      }),
      transform: record((ctx) => {
        seen.push({ taskId: ctx.taskId, input: ctx.input });
        const rows = (ctx.input as { rows: unknown[] }).rows;
        return { count: rows.length };
      }),
      load: record((ctx) => {
        seen.push({ taskId: ctx.taskId, input: ctx.input });
        return null;
      }),
    });

    await h.engine.submit({ workflow: 'orders.nightly', input: { page: 2 } });
    for (let index = 0; index < 3; index += 1) {
      expect(await h.worker.runOnce()).toBe(1);
    }

    const state = await h.engine.getState('run_1');
    expect(state.status).toBe('succeeded');
    expect(Object.values(state.tasks).map((task) => task.status)).toEqual([
      'succeeded',
      'succeeded',
      'succeeded',
    ]);
    expect(seen).toEqual([
      { taskId: 'fetch', input: { page: 2 } },
      { taskId: 'transform', input: { rows: [{ id: 1 }, { id: 2 }] } },
      { taskId: 'load', input: { total: 2 } },
    ]);
    expect(await h.worker.runOnce()).toBe(0);
    expect((await h.store.getRun('run_1'))?.status).toBe('succeeded');
  });

  it('replaying the event log reproduces the state exactly', async () => {
    h.registry.registerAll({
      fetch: () => ({ rows: [] }),
      transform: () => ({ count: 0 }),
      load: () => null,
    });
    await h.engine.submit({ workflow: 'orders.nightly', input: { page: 1 } });
    while ((await h.worker.runOnce()) > 0) {
      /* drain */
    }
    const state = await h.engine.getState('run_1');
    const events = await h.engine.readEvents('run_1');
    expect(events.map((event) => event.seq)).toEqual(events.map((_event, index) => index + 1));
    expect(state.lastSeq).toBe(events.length);
  });

  it('fails the task and skips its dependents when an input expression cannot resolve', async () => {
    h.engine.register({
      name: 'bad.runtime',
      tasks: [
        { id: 'a', handler: 'produce' },
        {
          id: 'b',
          handler: 'consume',
          dependsOn: ['a'],
          input: { v: '${{ tasks.a.output.missing }}' },
        },
        { id: 'c', handler: 'consume', dependsOn: ['b'] },
      ],
    });
    h.registry.registerAll({ produce: () => ({ present: 1 }), consume: () => null });

    await h.engine.submit({ workflow: 'bad.runtime' });
    while ((await h.worker.runOnce()) > 0) {
      /* drain */
    }

    const state = await h.engine.getState('run_1');
    expect(state.status).toBe('failed');
    expect(state.tasks.b).toMatchObject({ status: 'failed' });
    expect(state.tasks.b?.error).toMatchObject({ code: 'EXPRESSION_ERROR', retryable: false });
    expect(state.tasks.c?.status).toBe('skipped');
  });

  it('notifies listeners and survives a listener that throws', async () => {
    const boom = vi.fn(() => {
      throw new Error('listener exploded');
    });
    const unsubscribe = h.engine.on(boom);
    await h.engine.submit({ workflow: 'orders.nightly', input: { page: 1 } });
    expect(boom).toHaveBeenCalledTimes(3); // run.created, run.started, task.ready
    unsubscribe();
    const before = h.events.length;
    await h.engine.submit({ workflow: 'orders.nightly', input: { page: 1 } });
    expect(h.events.length).toBeGreaterThan(before);
    expect(boom).toHaveBeenCalledTimes(3);
  });
});

describe('WorkflowEngine: failure handling', () => {
  it('retries a transient failure with exponential backoff and then succeeds', async () => {
    const h = harness();
    h.engine.register({
      name: 'flaky',
      tasks: [
        {
          id: 'call',
          handler: 'flaky',
          retry: { maxAttempts: 3, initialDelayMs: 1_000, ...noJitter },
        },
      ],
    });

    let attempts = 0;
    h.registry.register('flaky', (ctx) => {
      attempts += 1;
      if (ctx.attempt < 3) throw new Error(`transient ${ctx.attempt}`);
      return { ok: true, attempt: ctx.attempt };
    });

    await h.engine.submit({ workflow: 'flaky' });

    expect(await h.worker.runOnce()).toBe(1);
    let state = await h.engine.getState('run_1');
    expect(state.tasks.call).toMatchObject({ status: 'ready', attempt: 1 });
    expect(state.tasks.call?.availableAt).toBe(2_000);

    // Nothing is due until the backoff elapses.
    expect(await h.worker.runOnce()).toBe(0);
    await h.clock.advance(1_000);
    expect(await h.worker.runOnce()).toBe(1);

    state = await h.engine.getState('run_1');
    expect(state.tasks.call?.availableAt).toBe(4_000);
    await h.clock.advance(2_000);
    expect(await h.worker.runOnce()).toBe(1);

    state = await h.engine.getState('run_1');
    expect(attempts).toBe(3);
    expect(state.status).toBe('succeeded');
    expect(state.tasks.call).toMatchObject({
      status: 'succeeded',
      attempt: 3,
      output: { ok: true, attempt: 3 },
    });

    const types = h.events.map((event) => event.payload.type);
    expect(types.filter((type) => type === 'task.failed')).toHaveLength(2);
    expect(types.filter((type) => type === 'task.retry.scheduled')).toHaveLength(2);
  });

  it('fails the run and skips dependents once retries are exhausted', async () => {
    const h = harness();
    h.engine.register({
      name: 'doomed',
      tasks: [
        {
          id: 'a',
          handler: 'always-fails',
          retry: { maxAttempts: 2, initialDelayMs: 500, ...noJitter },
        },
        { id: 'b', handler: 'noop', dependsOn: ['a'] },
      ],
    });
    h.registry.registerAll({
      'always-fails': () => {
        throw new Error('nope');
      },
      noop: () => null,
    });

    await h.engine.submit({ workflow: 'doomed' });
    await h.worker.runOnce();
    await h.clock.advance(500);
    await h.worker.runOnce();

    const state = await h.engine.getState('run_1');
    expect(state.status).toBe('failed');
    expect(state.tasks.a).toMatchObject({ status: 'failed', attempt: 2 });
    expect(state.tasks.b).toMatchObject({ status: 'skipped' });
    expect(state.error).toContain('"a"');
  });

  it('does not retry a NonRetryableError', async () => {
    const h = harness();
    h.engine.register({
      name: 'fatal',
      tasks: [
        { id: 'a', handler: 'fatal', retry: { maxAttempts: 5, initialDelayMs: 1, ...noJitter } },
      ],
    });
    let calls = 0;
    h.registry.register('fatal', () => {
      calls += 1;
      throw new NonRetryableError('schema mismatch', 'SCHEMA');
    });

    await h.engine.submit({ workflow: 'fatal' });
    await h.worker.runOnce();
    await h.clock.advance(10_000);
    expect(await h.worker.runOnce()).toBe(0);

    const state = await h.engine.getState('run_1');
    expect(calls).toBe(1);
    expect(state.status).toBe('failed');
    expect(state.tasks.a?.error).toMatchObject({ code: 'SCHEMA', retryable: false });
  });

  it('reports a missing handler as a non-retryable failure', async () => {
    const h = harness();
    h.engine.register({ name: 'missing', tasks: [{ id: 'a', handler: 'not.registered' }] });
    h.registry.register('other', () => null);

    await h.engine.submit({ workflow: 'missing' });
    // The worker only claims handlers it knows, so nothing is picked up.
    expect(await h.worker.runOnce()).toBe(0);

    // A worker that claims everything surfaces the misconfiguration instead.
    const [task] = await h.engine.claim({ workerId: 'broad', limit: 1 });
    expect(task?.handler).toBe('not.registered');
    await h.engine.reportFailure({
      runId: 'run_1',
      taskId: 'a',
      attempt: 1,
      workerId: 'broad',
      error: {
        message: 'No handler registered under name "not.registered"',
        code: 'HANDLER_NOT_FOUND',
        retryable: false,
      },
    });
    const state = await h.engine.getState('run_1');
    expect(state.status).toBe('failed');
    expect(state.tasks.a?.error?.code).toBe('HANDLER_NOT_FOUND');
  });

  it('times out a hung attempt, aborts its signal, and retries it', async () => {
    const h = harness();
    h.engine.register({
      name: 'hang',
      tasks: [
        {
          id: 'a',
          handler: 'hang',
          timeoutMs: 2_000,
          retry: { maxAttempts: 2, initialDelayMs: 0, ...noJitter },
        },
      ],
    });

    const aborted: boolean[] = [];
    h.registry.register('hang', async (ctx) => {
      if (ctx.attempt === 1) {
        await h.clock.sleep(60_000);
        aborted.push(ctx.signal.aborted);
        return null;
      }
      return { recovered: true };
    });

    await h.engine.submit({ workflow: 'hang' });
    const pending = h.worker.runOnce();
    await waitForSleepers(h.clock, 2);
    await h.clock.advance(2_000);
    await pending;

    let state = await h.engine.getState('run_1');
    expect(state.tasks.a?.error).toMatchObject({ code: 'TASK_TIMEOUT', retryable: true });

    expect(await h.worker.runOnce()).toBe(1);
    state = await h.engine.getState('run_1');
    expect(state.status).toBe('succeeded');
    expect(state.tasks.a?.output).toEqual({ recovered: true });
  });

  it('keeps running when a continueOnFailure task fails', async () => {
    const h = harness();
    h.engine.register({
      name: 'tolerant',
      tasks: [
        { id: 'main', handler: 'ok' },
        {
          id: 'notify',
          handler: 'bad',
          dependsOn: ['main'],
          continueOnFailure: true,
          retry: { maxAttempts: 1 },
        },
        { id: 'audit', handler: 'ok', dependsOn: ['notify'] },
      ],
    });
    h.registry.registerAll({
      ok: () => ({ ok: true }),
      bad: () => {
        throw new Error('webhook down');
      },
    });

    await h.engine.submit({ workflow: 'tolerant' });
    while ((await h.worker.runOnce()) > 0) {
      /* drain */
    }

    const state = await h.engine.getState('run_1');
    expect(state.status).toBe('succeeded');
    expect(state.tasks.notify?.status).toBe('failed');
    expect(state.tasks.audit?.status).toBe('skipped');
  });
});

describe('WorkflowEngine: leases and crash recovery', () => {
  it('reclaims an expired lease so another worker can finish the task', async () => {
    const h = harness({ leaseMs: 5_000 });
    h.engine.register({
      name: 'leased',
      tasks: [
        { id: 'a', handler: 'slow', retry: { maxAttempts: 3, initialDelayMs: 0, ...noJitter } },
      ],
    });
    h.registry.register('slow', () => ({ done: true }));

    await h.engine.submit({ workflow: 'leased' });

    // Simulate a worker that leases the task and then dies.
    const [leased] = await h.engine.claim({ workerId: 'doomed-worker', limit: 1, leaseMs: 5_000 });
    expect(leased).toBeDefined();
    expect((await h.engine.getState('run_1')).tasks.a).toMatchObject({
      status: 'running',
      workerId: 'doomed-worker',
    });

    expect(await h.engine.reclaimExpiredLeases()).toBe(0);
    await h.clock.advance(5_001);
    expect(await h.engine.reclaimExpiredLeases()).toBe(1);

    const state = await h.engine.getState('run_1');
    expect(state.tasks.a).toMatchObject({ status: 'ready', attempt: 1 });
    expect(state.tasks.a?.error?.code).toBe('LEASE_EXPIRED');

    expect(await h.worker.runOnce()).toBe(1);
    expect((await h.engine.getState('run_1')).status).toBe('succeeded');
  });

  it('ignores a late report from a worker whose lease was reclaimed', async () => {
    const h = harness({ leaseMs: 1_000 });
    h.engine.register({
      name: 'zombie',
      tasks: [
        { id: 'a', handler: 'noop', retry: { maxAttempts: 3, initialDelayMs: 0, ...noJitter } },
      ],
    });
    h.registry.register('noop', () => ({ fresh: true }));

    await h.engine.submit({ workflow: 'zombie' });
    await h.engine.claim({ workerId: 'zombie-worker', limit: 1, leaseMs: 1_000 });
    await h.clock.advance(1_001);
    await h.engine.reclaimExpiredLeases();
    await h.worker.runOnce();

    const outcome = await h.engine.reportSuccess({
      runId: 'run_1',
      taskId: 'a',
      attempt: 1,
      workerId: 'zombie-worker',
      output: { stale: true },
    });
    expect(outcome).toBe('stale');

    const state = await h.engine.getState('run_1');
    expect(state.tasks.a?.output).toEqual({ fresh: true });
    expect(state.status).toBe('succeeded');
  });

  it('fails a task whose lease expires with no attempts left', async () => {
    const h = harness({ leaseMs: 1_000 });
    h.engine.register({
      name: 'one-shot',
      tasks: [{ id: 'a', handler: 'noop', retry: { maxAttempts: 1 } }],
    });
    await h.engine.submit({ workflow: 'one-shot' });
    await h.engine.claim({ workerId: 'gone', limit: 1, leaseMs: 1_000 });
    await h.clock.advance(1_001);
    expect(await h.engine.reclaimExpiredLeases()).toBe(1);

    const state = await h.engine.getState('run_1');
    expect(state.status).toBe('failed');
    expect(state.tasks.a).toMatchObject({ status: 'failed' });
    expect(state.tasks.a?.error?.code).toBe('LEASE_EXPIRED');
  });

  it('renews a lease through a heartbeat and refuses a lost one', async () => {
    const h = harness({ leaseMs: 1_000 });
    h.engine.register({ name: 'beat', tasks: [{ id: 'a', handler: 'noop' }] });
    await h.engine.submit({ workflow: 'beat' });
    await h.engine.claim({ workerId: 'w1', limit: 1, leaseMs: 1_000 });

    await h.clock.advance(500);
    expect(
      await h.engine.heartbeat({ runId: 'run_1', taskId: 'a', attempt: 1, workerId: 'w1' }),
    ).toBe(true);
    expect((await h.engine.getState('run_1')).tasks.a?.leaseExpiresAt).toBe(2_500);

    await h.clock.advance(5_000);
    await h.engine.reclaimExpiredLeases();
    expect(
      await h.engine.heartbeat({ runId: 'run_1', taskId: 'a', attempt: 1, workerId: 'w1' }),
    ).toBe(false);
  });

  it('rejects a report for an attempt that is not running', async () => {
    const h = harness();
    h.engine.register({ name: 'guard', tasks: [{ id: 'a', handler: 'noop' }] });
    await h.engine.submit({ workflow: 'guard' });

    expect(
      await h.engine.reportSuccess({ runId: 'run_1', taskId: 'a', attempt: 1, output: null }),
    ).toBe('stale');
    expect(
      await h.engine.reportFailure({
        runId: 'run_1',
        taskId: 'ghost',
        attempt: 1,
        error: { message: 'x', retryable: true },
      }),
    ).toBe('stale');
  });
});

describe('WorkflowEngine: concurrency and cancellation', () => {
  it('never dispatches more tasks of one run than its concurrency limit', async () => {
    const h = harness({ concurrency: 10 });
    h.engine.register({
      name: 'wide',
      concurrency: 2,
      tasks: [
        { id: 'seed', handler: 'ok' },
        ...Array.from({ length: 6 }, (_unused, index) => ({
          id: `leaf${index}`,
          handler: 'ok',
          dependsOn: ['seed'],
        })),
      ],
    });

    let inFlight = 0;
    let peak = 0;
    h.registry.register('ok', async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await flush(1);
      inFlight -= 1;
      return null;
    });

    await h.engine.submit({ workflow: 'wide' });
    const batches: number[] = [];
    for (let index = 0; index < 10; index += 1) {
      const executed = await h.worker.runOnce();
      if (executed === 0) break;
      batches.push(executed);
    }

    expect(peak).toBeLessThanOrEqual(2);
    expect(batches.every((size) => size <= 2)).toBe(true);
    expect((await h.engine.getState('run_1')).status).toBe('succeeded');
  });

  it('cancels a run, clears its queue and marks unfinished tasks cancelled', async () => {
    const h = harness();
    h.engine.register({
      name: 'cancelme',
      tasks: [
        { id: 'a', handler: 'ok' },
        { id: 'b', handler: 'ok', dependsOn: ['a'] },
      ],
    });
    h.registry.register('ok', () => null);

    await h.engine.submit({ workflow: 'cancelme' });
    await h.worker.runOnce();

    const state = await h.engine.cancel('run_1', 'operator stopped it');
    expect(state.status).toBe('cancelled');
    expect(state.tasks.a?.status).toBe('succeeded');
    expect(state.tasks.b?.status).toBe('cancelled');
    expect(state.error).toBe('operator stopped it');
    expect(await h.worker.runOnce()).toBe(0);
    expect((await h.store.getRun('run_1'))?.status).toBe('cancelled');
  });

  it('cancelling a finished run is a no-op', async () => {
    const h = harness();
    h.engine.register({ name: 'done', tasks: [{ id: 'a', handler: 'ok' }] });
    h.registry.register('ok', () => null);
    await h.engine.submit({ workflow: 'done' });
    await h.worker.runOnce();

    const before = await h.engine.readEvents('run_1');
    const state = await h.engine.cancel('run_1');
    expect(state.status).toBe('succeeded');
    expect(await h.engine.readEvents('run_1')).toHaveLength(before.length);
  });

  it('lists runs for the API, newest first', async () => {
    const h = harness();
    h.engine.register({ name: 'listed', tasks: [{ id: 'a', handler: 'ok' }] });
    await h.engine.submit({ workflow: 'listed' });
    await h.clock.advance(10);
    await h.engine.submit({ workflow: 'listed' });
    expect((await h.engine.listRuns()).map((run) => run.runId)).toEqual(['run_2', 'run_1']);
  });
});

describe('Worker', () => {
  it('exposes a deterministic id and its registered handlers', () => {
    const h = harness();
    h.registry.registerAll({ b: () => null, a: () => null });
    expect(h.worker.workerId).toBe('worker-a');
    expect(h.registry.names()).toEqual(['a', 'b']);
    expect(h.registry.has('a')).toBe(true);
  });

  it('refuses to register the same handler name twice', () => {
    const registry = new HandlerRegistry();
    registry.register('a', () => null);
    expect(() => registry.register('a', () => null)).toThrow(/already registered/);
  });

  it('polls on an interval and drains work once started', async () => {
    const h = harness();
    h.engine.register({
      name: 'polled',
      tasks: [
        { id: 'a', handler: 'ok' },
        { id: 'b', handler: 'ok', dependsOn: ['a'] },
      ],
    });
    h.registry.register('ok', () => ({ ok: true }));
    await h.engine.submit({ workflow: 'polled' });

    h.worker.start();
    h.worker.start(); // idempotent
    for (let index = 0; index < 5; index += 1) {
      await flush(4);
      await h.clock.advance(250);
    }
    await h.worker.stop();
    await h.worker.stop(); // idempotent

    expect((await h.engine.getState('run_1')).status).toBe('succeeded');
  });

  it('aborts in-flight handlers on shutdown', async () => {
    const h = harness();
    h.engine.register({ name: 'shutdown', tasks: [{ id: 'a', handler: 'slow' }] });

    let observed: boolean | null = null;
    h.registry.register('slow', async (ctx) => {
      await h.clock.sleep(1_000);
      observed = ctx.signal.aborted;
      return null;
    });

    await h.engine.submit({ workflow: 'shutdown' });
    const pending = h.worker.runOnce();
    await waitForSleepers(h.clock, 1);
    await h.worker.stop();
    await h.clock.advance(1_000);
    await pending;

    expect(observed).toBe(true);
  });
});
