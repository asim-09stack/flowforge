import { describe, expect, it } from 'vitest';

import {
  TaskGraph,
  dueTasks,
  initialState,
  planAdvance,
  type RunState,
  type TaskStatus,
  type WorkflowDefinition,
} from '../src/index.js';

const definition: WorkflowDefinition = {
  name: 'fanout',
  tasks: [
    { id: 'seed', handler: 'noop' },
    { id: 'left', handler: 'noop', dependsOn: ['seed'] },
    { id: 'right', handler: 'noop', dependsOn: ['seed'] },
    { id: 'join', handler: 'noop', dependsOn: ['left', 'right'] },
  ],
};

const graph = TaskGraph.from(definition);

/** Build a run state with the given task statuses applied on top of pending. */
function stateWith(
  statuses: Partial<Record<string, TaskStatus>>,
  runStatus: RunState['status'] = 'running',
): RunState {
  const base = initialState('run_1', graph, 0, null);
  base.status = runStatus;
  for (const [taskId, status] of Object.entries(statuses)) {
    base.tasks[taskId] = { ...base.tasks[taskId]!, status: status! };
  }
  return base;
}

describe('planAdvance', () => {
  it('starts a queued run and readies its roots', () => {
    const plan = planAdvance({ graph, state: stateWith({}, 'queued') });
    expect(plan.events[0]).toEqual({ type: 'run.started' });
    expect(plan.newlyReady).toEqual(['seed']);
    expect(plan.finalStatus).toBeUndefined();
  });

  it('does not re-emit run.started for a running run', () => {
    const plan = planAdvance({ graph, state: stateWith({ seed: 'running' }) });
    expect(plan.events).toEqual([]);
    expect(plan.newlyReady).toEqual([]);
  });

  it('readies both branches when a shared dependency succeeds', () => {
    const plan = planAdvance({ graph, state: stateWith({ seed: 'succeeded' }) });
    expect(plan.newlyReady).toEqual(['left', 'right']);
    expect(plan.events).toEqual([
      { type: 'task.ready', taskId: 'left' },
      { type: 'task.ready', taskId: 'right' },
    ]);
  });

  it('holds a join task until every dependency has succeeded', () => {
    const partial = planAdvance({
      graph,
      state: stateWith({ seed: 'succeeded', left: 'succeeded', right: 'running' }),
    });
    expect(partial.newlyReady).toEqual([]);

    const complete = planAdvance({
      graph,
      state: stateWith({ seed: 'succeeded', left: 'succeeded', right: 'succeeded' }),
    });
    expect(complete.newlyReady).toEqual(['join']);
  });

  it('cascades skips transitively from a failed task in one pass', () => {
    const plan = planAdvance({ graph, state: stateWith({ seed: 'failed' }) });
    expect(plan.events.filter((event) => event.type === 'task.skipped')).toEqual([
      { type: 'task.skipped', taskId: 'left', reason: 'upstream task "seed" did not succeed' },
      { type: 'task.skipped', taskId: 'right', reason: 'upstream task "seed" did not succeed' },
      {
        type: 'task.skipped',
        taskId: 'join',
        reason: 'upstream tasks "left", "right" did not succeed',
      },
    ]);
    expect(plan.finalStatus).toBe('failed');
  });

  it('fails the run and names the failed tasks', () => {
    const plan = planAdvance({
      graph,
      state: stateWith({ seed: 'succeeded', left: 'failed', right: 'succeeded' }),
    });
    const completion = plan.events.at(-1);
    expect(completion).toMatchObject({ type: 'run.completed', status: 'failed' });
    expect((completion as { error: string }).error).toContain('"left"');
  });

  it('succeeds the run when a continueOnFailure task is the only failure', () => {
    const tolerant = TaskGraph.from({
      name: 'tolerant',
      tasks: [
        { id: 'main', handler: 'noop' },
        { id: 'notify', handler: 'noop', dependsOn: ['main'], continueOnFailure: true },
        { id: 'audit', handler: 'noop', dependsOn: ['notify'] },
      ],
    });
    const base = initialState('run_1', tolerant, 0, null);
    base.status = 'running';
    base.tasks.main = { ...base.tasks.main!, status: 'succeeded' };
    base.tasks.notify = { ...base.tasks.notify!, status: 'failed' };

    const plan = planAdvance({ graph: tolerant, state: base });
    expect(plan.events).toEqual([
      { type: 'task.skipped', taskId: 'audit', reason: 'upstream task "notify" did not succeed' },
      { type: 'run.completed', status: 'succeeded' },
    ]);
    expect(plan.finalStatus).toBe('succeeded');
  });

  it('completes a fully successful run', () => {
    const plan = planAdvance({
      graph,
      state: stateWith({
        seed: 'succeeded',
        left: 'succeeded',
        right: 'succeeded',
        join: 'succeeded',
      }),
    });
    expect(plan.events).toEqual([{ type: 'run.completed', status: 'succeeded' }]);
    expect(plan.finalStatus).toBe('succeeded');
  });

  it('treats a run with only skipped tasks as succeeded', () => {
    const tolerant = TaskGraph.from({
      name: 'tolerant',
      tasks: [
        { id: 'main', handler: 'noop', continueOnFailure: true },
        { id: 'after', handler: 'noop', dependsOn: ['main'] },
      ],
    });
    const base = initialState('run_1', tolerant, 0, null);
    base.status = 'running';
    base.tasks.main = { ...base.tasks.main!, status: 'failed' };
    expect(planAdvance({ graph: tolerant, state: base }).finalStatus).toBe('succeeded');
  });

  it('plans nothing for a run that already finished', () => {
    for (const status of ['succeeded', 'failed', 'cancelled'] as const) {
      const plan = planAdvance({ graph, state: stateWith({ seed: 'succeeded' }, status) });
      expect(plan).toEqual({ events: [], newlyReady: [] });
    }
  });

  it('is idempotent: applying a plan twice yields no new events', () => {
    const current = stateWith({ seed: 'succeeded', left: 'ready', right: 'ready' });
    expect(planAdvance({ graph, state: current }).events).toEqual([]);
  });
});

describe('dueTasks', () => {
  it('returns ready tasks whose backoff has elapsed', () => {
    const current = stateWith({ seed: 'ready', left: 'ready' });
    current.tasks.seed = { ...current.tasks.seed!, availableAt: 100 };
    current.tasks.left = { ...current.tasks.left!, availableAt: 900 };
    expect(dueTasks(current, 500)).toEqual(['seed']);
    expect(dueTasks(current, 1_000).sort()).toEqual(['left', 'seed']);
  });

  it('ignores tasks that are not ready', () => {
    expect(dueTasks(stateWith({ seed: 'running' }), 10_000)).toEqual([]);
  });
});
