import { formatDuration, formatRelative, truncate } from '../format';
import type { RunDetail } from '../types';
import { DagView } from './DagView';
import { StatusPill } from './StatusPill';

export interface RunDetailViewProps {
  detail: RunDetail;
  onCancel(): void;
  cancelling: boolean;
}

const TERMINAL = ['succeeded', 'failed', 'cancelled'];

/** Header, counters and task graph for the selected run. */
export function RunDetailView({ detail, onCancel, cancelling }: RunDetailViewProps): JSX.Element {
  const { run, state, summary, topology } = detail;
  const isTerminal = TERMINAL.includes(state.status);

  return (
    <section className="panel panel--detail" aria-label={`Run ${run.runId}`}>
      <header className="detail__header">
        <div>
          <h2 className="detail__title">
            {run.workflowName}
            <span className="detail__version">v{run.workflowVersion}</span>
          </h2>
          <p className="detail__id">{run.runId}</p>
        </div>
        <div className="detail__actions">
          <StatusPill status={state.status} />
          {!isTerminal ? (
            <button type="button" className="button" disabled={cancelling} onClick={onCancel}>
              {cancelling ? 'cancelling…' : 'Cancel run'}
            </button>
          ) : null}
        </div>
      </header>

      <dl className="detail__meta">
        <div>
          <dt>created</dt>
          <dd>{formatRelative(run.createdAt)}</dd>
        </div>
        <div>
          <dt>duration</dt>
          <dd>{formatDuration(state.startedAt, state.finishedAt)}</dd>
        </div>
        <div>
          <dt>events</dt>
          <dd>{state.lastSeq}</dd>
        </div>
        <div>
          <dt>input</dt>
          <dd className="detail__input">{truncate(state.input, 80)}</dd>
        </div>
      </dl>

      <div className="detail__counts">
        {(Object.entries(summary) as Array<[keyof typeof summary, number]>)
          .filter(([, count]) => count > 0)
          .map(([status, count]) => (
            <span className="count" key={status}>
              <StatusPill status={status} size="sm" />
              {count}
            </span>
          ))}
      </div>

      {state.error ? <p className="detail__error">{state.error}</p> : null}

      <DagView state={state} levels={topology.levels} />
    </section>
  );
}
