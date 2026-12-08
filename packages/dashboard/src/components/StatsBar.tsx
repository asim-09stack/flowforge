import type { Stats } from '../types';

const ORDER = ['running', 'succeeded', 'failed', 'cancelled', 'queued'] as const;

/** Top-level counters: one tile per run status plus the workflow count. */
export function StatsBar({
  stats,
  connected,
}: {
  stats: Stats | null;
  connected: boolean;
}): JSX.Element {
  return (
    <section className="stats" aria-label="Instance summary">
      <div className="stats__tile">
        <span className="stats__value">{stats?.workflows ?? '—'}</span>
        <span className="stats__label">workflows</span>
      </div>
      <div className="stats__tile">
        <span className="stats__value">{stats?.runs.total ?? '—'}</span>
        <span className="stats__label">total runs</span>
      </div>
      {ORDER.map((status) => (
        <div className="stats__tile" key={status}>
          <span className={`stats__value stats__value--${status}`}>
            {stats?.runs.byStatus[status] ?? 0}
          </span>
          <span className="stats__label">{status}</span>
        </div>
      ))}
      <div className="stats__spacer" />
      <div className={`stats__link ${connected ? 'is-live' : 'is-idle'}`}>
        <span className="stats__dot" aria-hidden="true" />
        {connected ? 'live' : 'idle'}
      </div>
    </section>
  );
}
