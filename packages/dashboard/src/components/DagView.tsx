import { formatDuration, truncate } from '../format';
import type { RunState } from '../types';
import { StatusPill } from './StatusPill';

export interface DagViewProps {
  state: RunState;
  levels: string[][];
}

/**
 * Render the task graph as dependency stages.
 *
 * Levels come from the server's topological grouping, so the columns always
 * reflect the real dependency depth instead of a hand-maintained layout.
 */
export function DagView({ state, levels }: DagViewProps): JSX.Element {
  return (
    <div className="dag" role="list" aria-label="Task graph by dependency stage">
      {levels.map((level, index) => (
        <div className="dag__stage" key={index} role="listitem">
          <div className="dag__stage-label">
            stage {index + 1}
            {level.length > 1 ? (
              <span className="dag__parallel">{level.length} parallel</span>
            ) : null}
          </div>
          <div className="dag__nodes">
            {level.map((taskId) => {
              const task = state.tasks[taskId];
              if (!task) return null;
              return (
                <article className={`node node--${task.status}`} key={taskId}>
                  <header className="node__header">
                    <span className="node__id">{taskId}</span>
                    <StatusPill status={task.status} size="sm" />
                  </header>
                  <dl className="node__meta">
                    <div>
                      <dt>attempt</dt>
                      <dd>
                        {task.attempt}/{task.maxAttempts}
                      </dd>
                    </div>
                    <div>
                      <dt>duration</dt>
                      <dd>{formatDuration(task.startedAt, task.finishedAt)}</dd>
                    </div>
                    {task.workerId ? (
                      <div>
                        <dt>worker</dt>
                        <dd>{task.workerId}</dd>
                      </div>
                    ) : null}
                  </dl>
                  {task.error ? (
                    <p className="node__error">
                      <strong>{task.error.code ?? 'ERROR'}</strong> {task.error.message}
                    </p>
                  ) : null}
                  {task.skippedReason ? <p className="node__skip">{task.skippedReason}</p> : null}
                  {task.output !== undefined && task.output !== null ? (
                    <pre className="node__output">{truncate(task.output, 160)}</pre>
                  ) : null}
                </article>
              );
            })}
          </div>
          {index < levels.length - 1 ? <div className="dag__connector" aria-hidden="true" /> : null}
        </div>
      ))}
    </div>
  );
}
