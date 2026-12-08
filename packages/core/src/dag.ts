import { WorkflowValidationError } from './errors.js';
import {
  DEFAULT_RETRY_POLICY,
  type ResolvedTask,
  type ResolvedWorkflow,
  type RetryPolicy,
  type WorkflowDefinition,
} from './types.js';

const TASK_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const WORKFLOW_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/;

/**
 * An immutable, validated view of a workflow's dependency graph.
 *
 * Construction is the only place where structural rules are enforced, so every
 * downstream component (scheduler, engine, API) can assume the graph is a DAG
 * with resolvable edges.
 */
export class TaskGraph {
  readonly workflow: ResolvedWorkflow;
  private readonly tasksById: Map<string, ResolvedTask>;
  private readonly dependents: Map<string, string[]>;
  private readonly order: string[];

  private constructor(workflow: ResolvedWorkflow, order: string[]) {
    this.workflow = workflow;
    this.order = order;
    this.tasksById = new Map(workflow.tasks.map((task) => [task.id, task]));
    this.dependents = new Map(workflow.tasks.map((task) => [task.id, []]));
    for (const task of workflow.tasks) {
      for (const dep of task.dependsOn) {
        this.dependents.get(dep)!.push(task.id);
      }
    }
  }

  /**
   * Validate a definition and build its graph.
   *
   * @throws {WorkflowValidationError} with every issue found, not just the first.
   */
  static from(definition: WorkflowDefinition): TaskGraph {
    const issues: string[] = [];

    if (typeof definition?.name !== 'string' || !WORKFLOW_NAME_PATTERN.test(definition.name)) {
      issues.push(
        `workflow name must match ${WORKFLOW_NAME_PATTERN} (received ${JSON.stringify(definition?.name)})`,
      );
    }
    if (!Array.isArray(definition?.tasks) || definition.tasks.length === 0) {
      issues.push('workflow must declare at least one task');
      throw new WorkflowValidationError('Workflow definition is invalid', issues);
    }
    if (definition.concurrency !== undefined) {
      if (!Number.isInteger(definition.concurrency) || definition.concurrency < 1) {
        issues.push('concurrency must be a positive integer');
      }
    }

    const seen = new Set<string>();
    for (const task of definition.tasks) {
      if (typeof task?.id !== 'string' || !TASK_ID_PATTERN.test(task.id)) {
        issues.push(`task id must match ${TASK_ID_PATTERN} (received ${JSON.stringify(task?.id)})`);
        continue;
      }
      if (seen.has(task.id)) {
        issues.push(`duplicate task id "${task.id}"`);
      }
      seen.add(task.id);
      if (typeof task.handler !== 'string' || task.handler.length === 0) {
        issues.push(`task "${task.id}" must declare a handler name`);
      }
      if (
        task.timeoutMs !== undefined &&
        (!Number.isFinite(task.timeoutMs) || task.timeoutMs <= 0)
      ) {
        issues.push(`task "${task.id}" has a non-positive timeoutMs`);
      }
      issues.push(...validateRetry(task.id, task.retry));
    }

    for (const task of definition.tasks) {
      for (const dep of task.dependsOn ?? []) {
        if (dep === task.id) {
          issues.push(`task "${task.id}" depends on itself`);
        } else if (!seen.has(dep)) {
          issues.push(`task "${task.id}" depends on unknown task "${dep}"`);
        }
      }
      if (new Set(task.dependsOn ?? []).size !== (task.dependsOn ?? []).length) {
        issues.push(`task "${task.id}" lists a duplicate dependency`);
      }
    }

    if (issues.length > 0) {
      throw new WorkflowValidationError('Workflow definition is invalid', issues);
    }

    const resolved: ResolvedWorkflow = {
      ...definition,
      version: definition.version ?? 1,
      concurrency: definition.concurrency ?? 8,
      tasks: definition.tasks.map(resolveTask),
    };

    const order = topologicalOrder(resolved.tasks);
    if (!order) {
      const cycle = findCycle(resolved.tasks);
      throw new WorkflowValidationError('Workflow definition is invalid', [
        `dependency cycle detected: ${cycle.join(' -> ')}`,
      ]);
    }

    return new TaskGraph(resolved, order);
  }

  get taskIds(): readonly string[] {
    return this.order;
  }

  get tasks(): readonly ResolvedTask[] {
    return this.workflow.tasks;
  }

  task(id: string): ResolvedTask | undefined {
    return this.tasksById.get(id);
  }

  /** Tasks with no upstream dependencies; the initial frontier of a run. */
  roots(): string[] {
    return this.order.filter((id) => this.tasksById.get(id)!.dependsOn.length === 0);
  }

  dependenciesOf(id: string): readonly string[] {
    return this.tasksById.get(id)?.dependsOn ?? [];
  }

  dependentsOf(id: string): readonly string[] {
    return this.dependents.get(id) ?? [];
  }

  /** Every task reachable downstream of `id`, excluding `id` itself. */
  descendantsOf(id: string): string[] {
    const out = new Set<string>();
    const stack = [...this.dependentsOf(id)];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (out.has(next)) continue;
      out.add(next);
      stack.push(...this.dependentsOf(next));
    }
    return this.order.filter((taskId) => out.has(taskId));
  }

  /**
   * Group tasks into dependency levels. Level 0 has no dependencies; a task in
   * level N has its deepest dependency in level N-1. Useful for rendering and
   * for reasoning about the critical path.
   */
  levels(): string[][] {
    const depth = new Map<string, number>();
    for (const id of this.order) {
      const deps = this.dependenciesOf(id);
      const level = deps.length === 0 ? 0 : Math.max(...deps.map((d) => depth.get(d)! + 1));
      depth.set(id, level);
    }
    const out: string[][] = [];
    for (const id of this.order) {
      const level = depth.get(id)!;
      (out[level] ??= []).push(id);
    }
    return out;
  }

  /** Longest dependency chain, i.e. the minimum number of sequential stages. */
  criticalPathLength(): number {
    return this.levels().length;
  }
}

function resolveTask(task: WorkflowDefinition['tasks'][number]): ResolvedTask {
  return {
    ...task,
    dependsOn: [...(task.dependsOn ?? [])],
    retry: { ...DEFAULT_RETRY_POLICY, ...(task.retry ?? {}) },
    continueOnFailure: task.continueOnFailure ?? false,
  };
}

function validateRetry(taskId: string, retry: Partial<RetryPolicy> | undefined): string[] {
  if (!retry) return [];
  const issues: string[] = [];
  if (
    retry.maxAttempts !== undefined &&
    (!Number.isInteger(retry.maxAttempts) || retry.maxAttempts < 1)
  ) {
    issues.push(`task "${taskId}" retry.maxAttempts must be an integer >= 1`);
  }
  if (
    retry.initialDelayMs !== undefined &&
    (!Number.isFinite(retry.initialDelayMs) || retry.initialDelayMs < 0)
  ) {
    issues.push(`task "${taskId}" retry.initialDelayMs must be >= 0`);
  }
  if (
    retry.maxDelayMs !== undefined &&
    (!Number.isFinite(retry.maxDelayMs) || retry.maxDelayMs < 0)
  ) {
    issues.push(`task "${taskId}" retry.maxDelayMs must be >= 0`);
  }
  if (
    retry.multiplier !== undefined &&
    (!Number.isFinite(retry.multiplier) || retry.multiplier < 1)
  ) {
    issues.push(`task "${taskId}" retry.multiplier must be >= 1`);
  }
  if (retry.jitter !== undefined && !['none', 'full', 'equal'].includes(retry.jitter)) {
    issues.push(`task "${taskId}" retry.jitter must be one of none|full|equal`);
  }
  return issues;
}

/**
 * Kahn's algorithm. Returns a stable topological order, or `null` when the
 * graph contains a cycle. Ties are broken by declaration order so that run
 * layouts are reproducible.
 */
function topologicalOrder(tasks: readonly ResolvedTask[]): string[] | null {
  const indegree = new Map<string, number>();
  const edges = new Map<string, string[]>();
  for (const task of tasks) {
    indegree.set(task.id, task.dependsOn.length);
    edges.set(task.id, []);
  }
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      edges.get(dep)!.push(task.id);
    }
  }

  const declarationIndex = new Map(tasks.map((task, index) => [task.id, index]));
  const frontier = tasks.filter((task) => task.dependsOn.length === 0).map((task) => task.id);
  const out: string[] = [];

  while (frontier.length > 0) {
    frontier.sort((a, b) => declarationIndex.get(a)! - declarationIndex.get(b)!);
    const id = frontier.shift()!;
    out.push(id);
    for (const next of edges.get(id)!) {
      const remaining = indegree.get(next)! - 1;
      indegree.set(next, remaining);
      if (remaining === 0) frontier.push(next);
    }
  }

  return out.length === tasks.length ? out : null;
}

/** Depth-first search that returns one concrete cycle for error reporting. */
function findCycle(tasks: readonly ResolvedTask[]): string[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const state = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];

  const visit = (id: string): string[] | null => {
    const current = state.get(id);
    if (current === 'done') return null;
    if (current === 'visiting') return [...path.slice(path.indexOf(id)), id];

    state.set(id, 'visiting');
    path.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    path.pop();
    state.set(id, 'done');
    return null;
  };

  for (const task of tasks) {
    const cycle = visit(task.id);
    if (cycle) return cycle.reverse();
  }
  return [];
}
