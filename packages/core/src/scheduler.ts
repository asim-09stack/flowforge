import type { TaskGraph } from './dag.js';
import type { RunEventPayload } from './events.js';
import { TERMINAL_TASK_STATUSES, type RunState, type RunStatus, type TaskState } from './types.js';

export interface AdvanceInput {
  graph: TaskGraph;
  state: RunState;
}

export interface AdvancePlan {
  /** Events to append, in order. */
  events: RunEventPayload[];
  /** Tasks that moved `pending -> ready` in this plan and must be enqueued. */
  newlyReady: string[];
  /** Set when the run reached a terminal state. */
  finalStatus?: Extract<RunStatus, 'succeeded' | 'failed'>;
}

const BLOCKING_STATUSES: readonly TaskState['status'][] = ['failed', 'skipped', 'cancelled'];

/**
 * Decide what should happen next for a run, without touching storage.
 *
 * The planner is a pure function of the graph and the current folded state,
 * which is what makes the scheduling rules testable in isolation:
 *
 *   - a task becomes ready once every dependency has succeeded
 *   - a task is skipped as soon as any dependency reaches a non-success
 *     terminal state, and the skip cascades transitively
 *   - a run completes when every task is terminal; it fails if any task
 *     failed without `continueOnFailure`
 */
export function planAdvance({ graph, state }: AdvanceInput): AdvancePlan {
  const events: RunEventPayload[] = [];
  const newlyReady: string[] = [];

  if (state.status === 'succeeded' || state.status === 'failed' || state.status === 'cancelled') {
    return { events, newlyReady };
  }

  if (state.status === 'queued') {
    events.push({ type: 'run.started' });
  }

  // Local projection of task statuses so cascading skips settle in one pass.
  const statuses = new Map<string, TaskState['status']>(
    Object.values(state.tasks).map((task) => [task.id, task.status]),
  );

  let changed = true;
  while (changed) {
    changed = false;
    for (const taskId of graph.taskIds) {
      if (statuses.get(taskId) !== 'pending') continue;
      const deps = graph.dependenciesOf(taskId);

      const blocked = deps.filter((dep) => BLOCKING_STATUSES.includes(statuses.get(dep)!));
      if (blocked.length > 0) {
        events.push({
          type: 'task.skipped',
          taskId,
          reason: `upstream ${blocked.length === 1 ? 'task' : 'tasks'} ${blocked
            .map((dep) => `"${dep}"`)
            .join(', ')} did not succeed`,
        });
        statuses.set(taskId, 'skipped');
        changed = true;
        continue;
      }

      if (deps.every((dep) => statuses.get(dep) === 'succeeded')) {
        events.push({ type: 'task.ready', taskId });
        statuses.set(taskId, 'ready');
        newlyReady.push(taskId);
        changed = true;
      }
    }
  }

  const allTerminal = graph.taskIds.every((taskId) =>
    TERMINAL_TASK_STATUSES.includes(statuses.get(taskId)!),
  );
  if (!allTerminal) {
    return { events, newlyReady };
  }

  const hardFailures = graph.taskIds.filter(
    (taskId) => statuses.get(taskId) === 'failed' && graph.task(taskId)?.continueOnFailure !== true,
  );
  const finalStatus = hardFailures.length > 0 ? 'failed' : 'succeeded';

  events.push({
    type: 'run.completed',
    status: finalStatus,
    ...(hardFailures.length > 0
      ? {
          error: `${hardFailures.length} task(s) failed: ${hardFailures.map((id) => `"${id}"`).join(', ')}`,
        }
      : {}),
  });

  return { events, newlyReady, finalStatus };
}

/**
 * Tasks that are ready and due. Used by diagnostics and the dashboard; the
 * actual dispatch decision happens atomically inside the store.
 */
export function dueTasks(state: RunState, now: number): string[] {
  return Object.values(state.tasks)
    .filter((task) => task.status === 'ready' && (task.availableAt ?? 0) <= now)
    .map((task) => task.id);
}
