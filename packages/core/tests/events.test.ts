import { describe, expect, it } from 'vitest';

import {
  TaskGraph,
  applyEvent,
  initialState,
  replay,
  summarise,
  type RunEvent,
  type RunEventPayload,
  type RunState,
} from '../src/index.js';

const graph = TaskGraph.from({
  name: 'pipeline',
  tasks: [
    { id: 'a', handler: 'noop' },
    { id: 'b', handler: 'noop', dependsOn: ['a'] },
  ],
});

function state(): RunState {
  return initialState('run_1', graph, 1_000, { seed: 7 });
}

let seq = 0;
function event(payload: RunEventPayload, at = 2_000): RunEvent {
  seq += 1;
  return { seq, runId: 'run_1', at, payload };
}

describe('initialState', () => {
  it('creates a pending slot for every task in the graph', () => {
    const initial = state();
    expect(initial.status).toBe('queued');
    expect(Object.keys(initial.tasks).sort()).toEqual(['a', 'b']);
    expect(initial.tasks.a).toMatchObject({ status: 'pending', attempt: 0, maxAttempts: 3 });
    expect(initial.lastSeq).toBe(0);
    expect(initial.input).toEqual({ seed: 7 });
  });
});

describe('applyEvent', () => {
  it('does not mutate the input state', () => {
    const before = state();
    const after = applyEvent(before, event({ type: 'run.started' }));
    expect(before.status).toBe('queued');
    expect(after.status).toBe('running');
    expect(after.tasks).not.toBe(before.tasks);
  });

  it('tracks the last applied sequence number', () => {
    const next = applyEvent(state(), event({ type: 'run.started' }));
    expect(next.lastSeq).toBeGreaterThan(0);
  });

  it('ignores events for tasks that are not in the graph', () => {
    const next = applyEvent(state(), event({ type: 'task.ready', taskId: 'ghost' }));
    expect(Object.keys(next.tasks).sort()).toEqual(['a', 'b']);
  });

  it('records the first start time and keeps it across retries', () => {
    let current = applyEvent(
      state(),
      event(
        { type: 'task.started', taskId: 'a', attempt: 1, workerId: 'w1', leaseExpiresAt: 5_000 },
        2_000,
      ),
    );
    expect(current.tasks.a).toMatchObject({ status: 'running', startedAt: 2_000, workerId: 'w1' });

    current = applyEvent(
      current,
      event(
        { type: 'task.failed', taskId: 'a', attempt: 1, error: { message: 'x', retryable: true } },
        3_000,
      ),
    );
    current = applyEvent(
      current,
      event({ type: 'task.retry.scheduled', taskId: 'a', attempt: 2, availableAt: 4_000 }, 3_000),
    );
    current = applyEvent(
      current,
      event(
        { type: 'task.started', taskId: 'a', attempt: 2, workerId: 'w2', leaseExpiresAt: 9_000 },
        4_000,
      ),
    );

    expect(current.tasks.a).toMatchObject({ startedAt: 2_000, attempt: 2, workerId: 'w2' });
    expect(current.tasks.a?.error).toBeUndefined();
  });

  it('clears lease metadata when a task reaches a terminal state', () => {
    let current = applyEvent(
      state(),
      event({
        type: 'task.started',
        taskId: 'a',
        attempt: 1,
        workerId: 'w1',
        leaseExpiresAt: 5_000,
      }),
    );
    current = applyEvent(
      current,
      event({ type: 'task.succeeded', taskId: 'a', attempt: 1, output: 42 }, 6_000),
    );
    expect(current.tasks.a).toMatchObject({ status: 'succeeded', output: 42, finishedAt: 6_000 });
    expect(current.tasks.a?.workerId).toBeUndefined();
    expect(current.tasks.a?.leaseExpiresAt).toBeUndefined();
  });

  it('renews a lease without touching anything else', () => {
    let current = applyEvent(
      state(),
      event({
        type: 'task.started',
        taskId: 'a',
        attempt: 1,
        workerId: 'w1',
        leaseExpiresAt: 5_000,
      }),
    );
    current = applyEvent(
      current,
      event({ type: 'task.lease.renewed', taskId: 'a', workerId: 'w1', leaseExpiresAt: 9_000 }),
    );
    expect(current.tasks.a).toMatchObject({
      status: 'running',
      leaseExpiresAt: 9_000,
      workerId: 'w1',
    });
  });

  it('returns an expired lease to ready with a retryable error recorded', () => {
    let current = applyEvent(
      state(),
      event({
        type: 'task.started',
        taskId: 'a',
        attempt: 1,
        workerId: 'w1',
        leaseExpiresAt: 5_000,
      }),
    );
    current = applyEvent(
      current,
      event({ type: 'task.lease.expired', taskId: 'a', attempt: 1, workerId: 'w1' }, 6_000),
    );
    expect(current.tasks.a).toMatchObject({ status: 'ready' });
    expect(current.tasks.a?.error).toMatchObject({ code: 'LEASE_EXPIRED', retryable: true });
    expect(current.tasks.a?.workerId).toBeUndefined();
  });

  it('records skip reasons and cancellation', () => {
    let current = applyEvent(
      state(),
      event({ type: 'task.skipped', taskId: 'b', reason: 'upstream failed' }),
    );
    expect(current.tasks.b).toMatchObject({ status: 'skipped', skippedReason: 'upstream failed' });
    current = applyEvent(current, event({ type: 'task.cancelled', taskId: 'a' }, 7_000));
    expect(current.tasks.a).toMatchObject({ status: 'cancelled', finishedAt: 7_000 });
  });

  it('applies run-level terminal transitions', () => {
    const failed = applyEvent(
      state(),
      event({ type: 'run.completed', status: 'failed', error: 'nope' }, 8_000),
    );
    expect(failed).toMatchObject({ status: 'failed', finishedAt: 8_000, error: 'nope' });

    const cancelled = applyEvent(
      state(),
      event({ type: 'run.cancelled', reason: 'operator' }, 9_000),
    );
    expect(cancelled).toMatchObject({ status: 'cancelled', finishedAt: 9_000, error: 'operator' });
  });

  it('rehydrates identity fields from run.created', () => {
    const blank = initialState('run_1', graph, 0, null);
    const next = applyEvent(
      blank,
      event(
        { type: 'run.created', input: { a: 1 }, workflowName: 'pipeline', workflowVersion: 4 },
        500,
      ),
    );
    expect(next).toMatchObject({
      input: { a: 1 },
      workflowName: 'pipeline',
      workflowVersion: 4,
      createdAt: 500,
      status: 'queued',
    });
  });
});

describe('replay', () => {
  it('is equivalent to folding events one by one', () => {
    const events: RunEvent[] = [
      event({
        type: 'run.created',
        input: { seed: 7 },
        workflowName: 'pipeline',
        workflowVersion: 1,
      }),
      event({ type: 'run.started' }),
      event({ type: 'task.ready', taskId: 'a' }),
      event({ type: 'task.started', taskId: 'a', attempt: 1, workerId: 'w', leaseExpiresAt: 10 }),
      event({ type: 'task.succeeded', taskId: 'a', attempt: 1, output: 1 }),
      event({ type: 'task.ready', taskId: 'b' }),
    ];
    const folded = events.reduce(applyEvent, state());
    expect(replay(state(), events)).toEqual(folded);
    expect(folded.tasks.a?.status).toBe('succeeded');
    expect(folded.tasks.b?.status).toBe('ready');
  });

  it('is a no-op for an empty log', () => {
    const initial = state();
    expect(replay(initial, [])).toEqual(initial);
  });
});

describe('summarise', () => {
  it('counts tasks by status', () => {
    const current = replay(state(), [
      event({ type: 'task.succeeded', taskId: 'a', attempt: 1, output: null }),
      event({ type: 'task.skipped', taskId: 'b', reason: 'upstream' }),
    ]);
    expect(summarise(current)).toEqual({
      pending: 0,
      ready: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      skipped: 1,
      cancelled: 0,
    });
  });
});
