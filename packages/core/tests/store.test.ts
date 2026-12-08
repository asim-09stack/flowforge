import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ConcurrencyError,
  MemoryRunStore,
  SqliteRunStore,
  TaskGraph,
  type QueuedTask,
  type RunRecord,
  type RunStore,
} from '../src/index.js';

const graph = TaskGraph.from({
  name: 'contract',
  concurrency: 2,
  tasks: [
    { id: 'a', handler: 'alpha' },
    { id: 'b', handler: 'beta', dependsOn: ['a'] },
    { id: 'c', handler: 'beta', dependsOn: ['a'] },
  ],
});

function runRecord(overrides: Partial<RunRecord & { concurrency: number }> = {}): RunRecord & {
  concurrency: number;
} {
  return {
    runId: 'run_1',
    workflowName: 'contract',
    workflowVersion: 1,
    status: 'queued',
    definition: graph.workflow,
    input: { seed: 1 },
    createdAt: 1_000,
    concurrency: 2,
    ...overrides,
  };
}

function queued(overrides: Partial<QueuedTask> = {}): QueuedTask {
  return {
    runId: 'run_1',
    taskId: 'a',
    attempt: 1,
    availableAt: 0,
    handler: 'alpha',
    input: { x: 1 },
    ...overrides,
  };
}

/**
 * One suite, two implementations. Running the same contract against the
 * in-memory and SQLite stores is what keeps them substitutable.
 */
const implementations: Array<[string, () => RunStore]> = [
  ['MemoryRunStore', () => new MemoryRunStore()],
  ['SqliteRunStore', () => new SqliteRunStore(':memory:')],
];

describe.each(implementations)('%s', (_name, factory) => {
  let store: RunStore;

  beforeEach(() => {
    store = factory();
  });

  afterEach(async () => {
    await store.close();
  });

  describe('runs', () => {
    it('round-trips a run record', async () => {
      await store.createRun(runRecord());
      const loaded = await store.getRun('run_1');
      expect(loaded).toMatchObject({
        runId: 'run_1',
        workflowName: 'contract',
        status: 'queued',
        input: { seed: 1 },
        createdAt: 1_000,
      });
      expect(loaded?.definition.tasks.map((task) => task.id)).toEqual(['a', 'b', 'c']);
    });

    it('returns null for an unknown run', async () => {
      expect(await store.getRun('missing')).toBeNull();
      expect(await store.findRunByIdempotencyKey('missing')).toBeNull();
    });

    it('rejects a duplicate run id', async () => {
      await store.createRun(runRecord());
      await expect(store.createRun(runRecord())).rejects.toBeInstanceOf(ConcurrencyError);
    });

    it('enforces idempotency keys', async () => {
      await store.createRun(runRecord({ idempotencyKey: 'daily-2024-06-01' }));
      await expect(
        store.createRun(runRecord({ runId: 'run_2', idempotencyKey: 'daily-2024-06-01' })),
      ).rejects.toBeInstanceOf(ConcurrencyError);
      const found = await store.findRunByIdempotencyKey('daily-2024-06-01');
      expect(found?.runId).toBe('run_1');
    });

    it('lists runs newest first with filters and pagination', async () => {
      await store.createRun(runRecord({ runId: 'run_1', createdAt: 1_000 }));
      await store.createRun(runRecord({ runId: 'run_2', createdAt: 3_000, status: 'running' }));
      await store.createRun(
        runRecord({ runId: 'run_3', createdAt: 2_000, workflowName: 'other', status: 'running' }),
      );

      expect((await store.listRuns()).map((run) => run.runId)).toEqual(['run_2', 'run_3', 'run_1']);
      expect((await store.listRuns({ status: 'running' })).map((run) => run.runId)).toEqual([
        'run_2',
        'run_3',
      ]);
      expect((await store.listRuns({ workflowName: 'other' })).map((run) => run.runId)).toEqual([
        'run_3',
      ]);
      expect((await store.listRuns({ limit: 1 })).map((run) => run.runId)).toEqual(['run_2']);
      expect((await store.listRuns({ limit: 1, offset: 1 })).map((run) => run.runId)).toEqual([
        'run_3',
      ]);
      expect(await store.countRuns()).toBe(3);
      expect(await store.countRuns({ status: 'running' })).toBe(2);
    });

    it('updates status and preserves timestamps already set', async () => {
      await store.createRun(runRecord());
      await store.updateRunStatus('run_1', 'running', { startedAt: 2_000 });
      await store.updateRunStatus('run_1', 'succeeded', { finishedAt: 5_000 });
      expect(await store.getRun('run_1')).toMatchObject({
        status: 'succeeded',
        startedAt: 2_000,
        finishedAt: 5_000,
      });
    });

    it('ignores a status update for an unknown run', async () => {
      await expect(store.updateRunStatus('missing', 'failed')).resolves.toBeUndefined();
    });
  });

  describe('event log', () => {
    beforeEach(async () => {
      await store.createRun(runRecord());
    });

    it('assigns gap-free sequence numbers across calls', async () => {
      const first = await store.appendEvents('run_1', [
        { runId: 'run_1', at: 1, payload: { type: 'run.started' } },
        { runId: 'run_1', at: 1, payload: { type: 'task.ready', taskId: 'a' } },
      ]);
      const second = await store.appendEvents('run_1', [
        {
          runId: 'run_1',
          at: 2,
          payload: { type: 'task.succeeded', taskId: 'a', attempt: 1, output: 1 },
        },
      ]);
      expect(first.map((event) => event.seq)).toEqual([1, 2]);
      expect(second.map((event) => event.seq)).toEqual([3]);
    });

    it('reads the log in order and supports incremental tailing', async () => {
      await store.appendEvents('run_1', [
        { runId: 'run_1', at: 1, payload: { type: 'run.started' } },
        { runId: 'run_1', at: 2, payload: { type: 'task.ready', taskId: 'a' } },
        { runId: 'run_1', at: 3, payload: { type: 'task.ready', taskId: 'b' } },
      ]);
      const all = await store.readEvents('run_1');
      expect(all.map((event) => event.seq)).toEqual([1, 2, 3]);
      expect(all[0]?.payload).toEqual({ type: 'run.started' });
      expect((await store.readEvents('run_1', 2)).map((event) => event.seq)).toEqual([3]);
      expect(await store.readEvents('run_1', 99)).toEqual([]);
    });

    it('accepts an empty batch', async () => {
      expect(await store.appendEvents('run_1', [])).toEqual([]);
    });

    it('refuses to append to an unknown run', async () => {
      await expect(
        store.appendEvents('ghost', [{ runId: 'ghost', at: 1, payload: { type: 'run.started' } }]),
      ).rejects.toBeInstanceOf(ConcurrencyError);
    });
  });

  describe('dispatch queue', () => {
    beforeEach(async () => {
      await store.createRun(runRecord({ status: 'running' }));
    });

    it('leases a due task exactly once', async () => {
      await store.enqueueTasks([queued()]);
      const first = await store.claimTasks({ workerId: 'w1', limit: 5, leaseMs: 1_000, now: 0 });
      const second = await store.claimTasks({ workerId: 'w2', limit: 5, leaseMs: 1_000, now: 0 });
      expect(first.map((task) => task.taskId)).toEqual(['a']);
      expect(first[0]).toMatchObject({ workerId: 'w1', leaseExpiresAt: 1_000, input: { x: 1 } });
      expect(second).toEqual([]);
    });

    it('does not lease a task before its availableAt', async () => {
      await store.enqueueTasks([queued({ availableAt: 5_000 })]);
      expect(
        await store.claimTasks({ workerId: 'w1', limit: 5, leaseMs: 100, now: 4_999 }),
      ).toEqual([]);
      expect(
        (await store.claimTasks({ workerId: 'w1', limit: 5, leaseMs: 100, now: 5_000 })).map(
          (t) => t.taskId,
        ),
      ).toEqual(['a']);
    });

    it('honours the per-run concurrency cap', async () => {
      await store.enqueueTasks([
        queued({ taskId: 'a' }),
        queued({ taskId: 'b', handler: 'beta' }),
        queued({ taskId: 'c', handler: 'beta' }),
      ]);
      const claimed = await store.claimTasks({ workerId: 'w1', limit: 10, leaseMs: 1_000, now: 0 });
      expect(claimed).toHaveLength(2);
      expect(await store.claimTasks({ workerId: 'w2', limit: 10, leaseMs: 1_000, now: 0 })).toEqual(
        [],
      );
      expect(await store.countLeased('run_1', 0)).toBe(2);
    });

    it('respects the requested limit', async () => {
      await store.enqueueTasks([queued({ taskId: 'a' }), queued({ taskId: 'b', handler: 'beta' })]);
      expect(
        await store.claimTasks({ workerId: 'w1', limit: 1, leaseMs: 1_000, now: 0 }),
      ).toHaveLength(1);
      expect(await store.claimTasks({ workerId: 'w1', limit: 0, leaseMs: 1_000, now: 0 })).toEqual(
        [],
      );
    });

    it('only leases handlers the worker declared', async () => {
      await store.enqueueTasks([queued({ taskId: 'a' }), queued({ taskId: 'b', handler: 'beta' })]);
      const claimed = await store.claimTasks({
        workerId: 'w1',
        limit: 10,
        leaseMs: 1_000,
        now: 0,
        handlers: ['beta'],
      });
      expect(claimed.map((task) => task.taskId)).toEqual(['b']);
    });

    it('never leases work for a terminal run', async () => {
      await store.enqueueTasks([queued()]);
      await store.updateRunStatus('run_1', 'cancelled', { finishedAt: 1 });
      expect(await store.claimTasks({ workerId: 'w1', limit: 5, leaseMs: 1_000, now: 0 })).toEqual(
        [],
      );
    });

    it('re-leases a task whose lease expired', async () => {
      await store.enqueueTasks([queued()]);
      await store.claimTasks({ workerId: 'w1', limit: 1, leaseMs: 1_000, now: 0 });
      expect(
        await store.claimTasks({ workerId: 'w2', limit: 1, leaseMs: 1_000, now: 500 }),
      ).toEqual([]);
      const reclaimed = await store.claimTasks({
        workerId: 'w2',
        limit: 1,
        leaseMs: 1_000,
        now: 1_001,
      });
      expect(reclaimed[0]).toMatchObject({ taskId: 'a', workerId: 'w2' });
    });

    it('renews a lease only for its holder', async () => {
      await store.enqueueTasks([queued()]);
      await store.claimTasks({ workerId: 'w1', limit: 1, leaseMs: 1_000, now: 0 });
      expect(await store.renewLease('run_1', 'a', 'w2', 9_000)).toBe(false);
      expect(await store.renewLease('run_1', 'a', 'w1', 9_000)).toBe(true);
      expect(
        await store.claimTasks({ workerId: 'w3', limit: 1, leaseMs: 1_000, now: 5_000 }),
      ).toEqual([]);
      expect(await store.renewLease('run_1', 'missing', 'w1', 9_000)).toBe(false);
    });

    it('surfaces expired leases for reclamation', async () => {
      await store.enqueueTasks([queued()]);
      await store.claimTasks({ workerId: 'w1', limit: 1, leaseMs: 1_000, now: 0 });
      expect(await store.findExpiredLeases(999)).toEqual([]);
      const expired = await store.findExpiredLeases(1_000);
      expect(expired[0]).toMatchObject({ runId: 'run_1', taskId: 'a', workerId: 'w1', attempt: 1 });
    });

    it('reschedules a task for a later attempt and drops its lease', async () => {
      await store.enqueueTasks([queued()]);
      await store.claimTasks({ workerId: 'w1', limit: 1, leaseMs: 1_000, now: 0 });
      await store.rescheduleTask('run_1', 'a', 2, 4_000);
      expect(await store.findExpiredLeases(10_000)).toEqual([]);
      expect(
        await store.claimTasks({ workerId: 'w2', limit: 1, leaseMs: 1_000, now: 3_999 }),
      ).toEqual([]);
      const claimed = await store.claimTasks({
        workerId: 'w2',
        limit: 1,
        leaseMs: 1_000,
        now: 4_000,
      });
      expect(claimed[0]).toMatchObject({ attempt: 2 });
    });

    it('upserts an enqueued task instead of duplicating it', async () => {
      await store.enqueueTasks([queued()]);
      await store.enqueueTasks([queued({ attempt: 3, input: { x: 2 } })]);
      const claimed = await store.claimTasks({ workerId: 'w1', limit: 10, leaseMs: 1_000, now: 0 });
      expect(claimed).toHaveLength(1);
      expect(claimed[0]).toMatchObject({ attempt: 3, input: { x: 2 } });
    });

    it('carries an optional timeout through the queue', async () => {
      await store.enqueueTasks([queued({ timeoutMs: 1_500 })]);
      const claimed = await store.claimTasks({ workerId: 'w1', limit: 1, leaseMs: 1_000, now: 0 });
      expect(claimed[0]?.timeoutMs).toBe(1_500);
    });

    it('dequeues and purges', async () => {
      await store.enqueueTasks([queued({ taskId: 'a' }), queued({ taskId: 'b', handler: 'beta' })]);
      await store.dequeueTask('run_1', 'a');
      expect(
        (await store.claimTasks({ workerId: 'w1', limit: 10, leaseMs: 1_000, now: 0 })).map(
          (t) => t.taskId,
        ),
      ).toEqual(['b']);
      await store.purgeRunQueue('run_1');
      expect(
        await store.claimTasks({ workerId: 'w1', limit: 10, leaseMs: 1_000, now: 2_000 }),
      ).toEqual([]);
    });

    it('accepts an empty enqueue batch', async () => {
      await expect(store.enqueueTasks([])).resolves.toBeUndefined();
    });

    it('counts only live leases', async () => {
      await store.enqueueTasks([queued()]);
      await store.claimTasks({ workerId: 'w1', limit: 1, leaseMs: 1_000, now: 0 });
      expect(await store.countLeased('run_1', 500)).toBe(1);
      expect(await store.countLeased('run_1', 1_001)).toBe(0);
    });
  });
});

describe('SqliteRunStore', () => {
  it('stamps the schema version it created', async () => {
    const store = new SqliteRunStore(':memory:');
    expect(store.schemaVersion).toBe(1);
    await store.close();
  });
});
