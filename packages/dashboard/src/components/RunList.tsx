import { formatDuration, formatRelative } from '../format';
import type { RunRecord, RunStatus } from '../types';
import { StatusPill } from './StatusPill';

const FILTERS: Array<{ label: string; value: RunStatus | 'all' }> = [
  { label: 'All', value: 'all' },
  { label: 'Running', value: 'running' },
  { label: 'Succeeded', value: 'succeeded' },
  { label: 'Failed', value: 'failed' },
];

export interface RunListProps {
  runs: RunRecord[];
  selectedRunId: string | null;
  filter: RunStatus | 'all';
  onFilterChange(filter: RunStatus | 'all'): void;
  onSelect(runId: string): void;
}

/** Recent runs, filterable by status. Selecting a row opens the detail view. */
export function RunList({
  runs,
  selectedRunId,
  filter,
  onFilterChange,
  onSelect,
}: RunListProps): JSX.Element {
  return (
    <section className="panel" aria-label="Runs">
      <header className="panel__header">
        <h2>Runs</h2>
        <div className="segmented" role="group" aria-label="Filter runs by status">
          {FILTERS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`segmented__option ${filter === option.value ? 'is-active' : ''}`}
              aria-pressed={filter === option.value}
              onClick={() => onFilterChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </header>

      <ul className="run-list">
        {runs.map((run) => (
          <li key={run.runId}>
            <button
              type="button"
              className={`run-row ${selectedRunId === run.runId ? 'is-selected' : ''}`}
              onClick={() => onSelect(run.runId)}
            >
              <span className="run-row__top">
                <StatusPill status={run.status} size="sm" />
                <span className="run-row__workflow">{run.workflowName}</span>
              </span>
              <span className="run-row__bottom">
                <span className="run-row__id">{run.runId.replace(/^run_/, '').slice(0, 12)}</span>
                <span className="run-row__time">{formatRelative(run.createdAt)}</span>
                <span className="run-row__duration">
                  {formatDuration(run.startedAt, run.finishedAt)}
                </span>
              </span>
            </button>
          </li>
        ))}
        {runs.length === 0 ? <li className="empty">No runs match this filter.</li> : null}
      </ul>
    </section>
  );
}
