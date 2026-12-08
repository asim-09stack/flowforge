import { describe, expect, it } from 'vitest';

import { TaskGraph, WorkflowValidationError, type WorkflowDefinition } from '../src/index.js';

const linear: WorkflowDefinition = {
  name: 'etl',
  tasks: [
    { id: 'extract', handler: 'http.fetch' },
    { id: 'transform', handler: 'data.map', dependsOn: ['extract'] },
    { id: 'load', handler: 'db.write', dependsOn: ['transform'] },
  ],
};

const diamond: WorkflowDefinition = {
  name: 'diamond',
  tasks: [
    { id: 'seed', handler: 'noop' },
    { id: 'left', handler: 'noop', dependsOn: ['seed'] },
    { id: 'right', handler: 'noop', dependsOn: ['seed'] },
    { id: 'join', handler: 'noop', dependsOn: ['left', 'right'] },
  ],
};

function issuesOf(definition: unknown): string[] {
  try {
    TaskGraph.from(definition as WorkflowDefinition);
  } catch (error) {
    if (error instanceof WorkflowValidationError) return error.issues;
    throw error;
  }
  throw new Error('expected validation to fail');
}

describe('TaskGraph.from', () => {
  it('resolves defaults for optional policy fields', () => {
    const graph = TaskGraph.from(linear);
    expect(graph.workflow.version).toBe(1);
    expect(graph.workflow.concurrency).toBe(8);
    const task = graph.task('extract')!;
    expect(task.retry.maxAttempts).toBe(3);
    expect(task.retry.jitter).toBe('full');
    expect(task.continueOnFailure).toBe(false);
    expect(task.dependsOn).toEqual([]);
  });

  it('does not mutate the caller definition', () => {
    const definition: WorkflowDefinition = { name: 'pure', tasks: [{ id: 'a', handler: 'noop' }] };
    TaskGraph.from(definition);
    expect(definition.tasks[0]).toEqual({ id: 'a', handler: 'noop' });
    expect(definition.version).toBeUndefined();
  });

  it('rejects an empty task list', () => {
    expect(issuesOf({ name: 'empty', tasks: [] })).toContain(
      'workflow must declare at least one task',
    );
  });

  it('rejects malformed names and ids', () => {
    expect(issuesOf({ name: '9bad', tasks: [{ id: 'a', handler: 'noop' }] }).join()).toMatch(
      /workflow name must match/,
    );
    expect(issuesOf({ name: 'ok', tasks: [{ id: '1nope', handler: 'noop' }] }).join()).toMatch(
      /task id must match/,
    );
  });

  it('reports every issue at once instead of the first', () => {
    const issues = issuesOf({
      name: 'messy',
      tasks: [
        { id: 'a', handler: '' },
        { id: 'a', handler: 'noop' },
        { id: 'b', handler: 'noop', dependsOn: ['ghost'] },
        { id: 'c', handler: 'noop', timeoutMs: 0 },
      ],
    });
    expect(issues).toContain('duplicate task id "a"');
    expect(issues).toContain('task "a" must declare a handler name');
    expect(issues).toContain('task "b" depends on unknown task "ghost"');
    expect(issues).toContain('task "c" has a non-positive timeoutMs');
  });

  it('rejects self-dependencies and duplicated edges', () => {
    expect(
      issuesOf({ name: 'self', tasks: [{ id: 'a', handler: 'noop', dependsOn: ['a'] }] }),
    ).toContain('task "a" depends on itself');
    expect(
      issuesOf({
        name: 'dupe',
        tasks: [
          { id: 'a', handler: 'noop' },
          { id: 'b', handler: 'noop', dependsOn: ['a', 'a'] },
        ],
      }),
    ).toContain('task "b" lists a duplicate dependency');
  });

  it('rejects invalid retry policies', () => {
    const issues = issuesOf({
      name: 'retry',
      tasks: [
        { id: 'a', handler: 'noop', retry: { maxAttempts: 0 } },
        { id: 'b', handler: 'noop', retry: { multiplier: 0.5 } },
        { id: 'c', handler: 'noop', retry: { jitter: 'wild' } },
        { id: 'd', handler: 'noop', retry: { initialDelayMs: -1, maxDelayMs: -2 } },
      ],
    });
    expect(issues).toEqual([
      'task "a" retry.maxAttempts must be an integer >= 1',
      'task "b" retry.multiplier must be >= 1',
      'task "c" retry.jitter must be one of none|full|equal',
      'task "d" retry.initialDelayMs must be >= 0',
      'task "d" retry.maxDelayMs must be >= 0',
    ]);
  });

  it('rejects a non-positive concurrency', () => {
    expect(
      issuesOf({ name: 'c', concurrency: 0, tasks: [{ id: 'a', handler: 'noop' }] }),
    ).toContain('concurrency must be a positive integer');
  });

  it('detects dependency cycles and names the tasks involved', () => {
    const issues = issuesOf({
      name: 'cyclic',
      tasks: [
        { id: 'a', handler: 'noop', dependsOn: ['c'] },
        { id: 'b', handler: 'noop', dependsOn: ['a'] },
        { id: 'c', handler: 'noop', dependsOn: ['b'] },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/dependency cycle detected/);
    for (const id of ['a', 'b', 'c']) {
      expect(issues[0]).toContain(id);
    }
  });
});

describe('graph topology', () => {
  it('orders tasks topologically, breaking ties by declaration order', () => {
    const graph = TaskGraph.from(diamond);
    expect(graph.taskIds).toEqual(['seed', 'left', 'right', 'join']);
  });

  it('exposes roots, dependents and transitive descendants', () => {
    const graph = TaskGraph.from(diamond);
    expect(graph.roots()).toEqual(['seed']);
    expect(graph.dependentsOf('seed')).toEqual(['left', 'right']);
    expect(graph.dependenciesOf('join')).toEqual(['left', 'right']);
    expect(graph.descendantsOf('seed')).toEqual(['left', 'right', 'join']);
    expect(graph.descendantsOf('join')).toEqual([]);
  });

  it('groups tasks into dependency levels', () => {
    expect(TaskGraph.from(diamond).levels()).toEqual([['seed'], ['left', 'right'], ['join']]);
    expect(TaskGraph.from(linear).levels()).toEqual([['extract'], ['transform'], ['load']]);
  });

  it('reports the critical path length', () => {
    expect(TaskGraph.from(linear).criticalPathLength()).toBe(3);
    expect(TaskGraph.from(diamond).criticalPathLength()).toBe(3);
    expect(
      TaskGraph.from({
        name: 'wide',
        tasks: Array.from({ length: 20 }, (_unused, index) => ({
          id: `t${index}`,
          handler: 'noop',
        })),
      }).criticalPathLength(),
    ).toBe(1);
  });

  it('places a task one level below its deepest dependency', () => {
    const graph = TaskGraph.from({
      name: 'skew',
      tasks: [
        { id: 'a', handler: 'noop' },
        { id: 'b', handler: 'noop', dependsOn: ['a'] },
        { id: 'c', handler: 'noop', dependsOn: ['b'] },
        { id: 'd', handler: 'noop', dependsOn: ['a', 'c'] },
      ],
    });
    expect(graph.levels()).toEqual([['a'], ['b'], ['c'], ['d']]);
  });

  it('returns undefined for unknown task lookups', () => {
    const graph = TaskGraph.from(linear);
    expect(graph.task('nope')).toBeUndefined();
    expect(graph.dependenciesOf('nope')).toEqual([]);
    expect(graph.dependentsOf('nope')).toEqual([]);
  });
});
