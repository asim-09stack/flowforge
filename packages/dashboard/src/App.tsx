import { useCallback, useEffect, useMemo, useState } from 'react';

import { ApiError, api } from './api';
import { EventFeed } from './components/EventFeed';
import { RunDetailView } from './components/RunDetailView';
import { RunList } from './components/RunList';
import { StatsBar } from './components/StatsBar';
import { WorkflowPanel } from './components/WorkflowPanel';
import { usePolled, useRunStream } from './hooks';
import type { RunRecord, RunStatus, Stats, WorkflowSummary } from './types';

const STATS_INTERVAL_MS = 4_000;
const RUNS_INTERVAL_MS = 3_000;
const WORKFLOWS_INTERVAL_MS = 30_000;

export default function App(): JSX.Element {
  const [filter, setFilter] = useState<RunStatus | 'all'>('all');
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const stats = usePolled<Stats>(() => api.stats(), STATS_INTERVAL_MS);
  const workflows = usePolled<WorkflowSummary[]>(() => api.workflows(), WORKFLOWS_INTERVAL_MS);
  const runsQuery = useMemo(() => (filter === 'all' ? {} : { status: filter }), [filter]);
  const runs = usePolled<{ runs: RunRecord[] }>(() => api.runs(runsQuery), RUNS_INTERVAL_MS, [
    filter,
  ]);
  const stream = useRunStream(selectedRunId);

  // Open the most recent run on first load so the detail pane is never empty.
  const firstRunId = runs.data?.runs[0]?.runId ?? null;
  useEffect(() => {
    setSelectedRunId((current) => current ?? firstRunId);
  }, [firstRunId]);

  const submit = useCallback(
    async (name: string, input: unknown): Promise<void> => {
      setSubmitting(true);
      setNotice(null);
      try {
        const record = await api.submit({
          workflow: name,
          ...(input !== undefined ? { input } : {}),
        });
        setSelectedRunId(record.runId);
        runs.refresh();
        stats.refresh();
      } catch (error) {
        setNotice(describe(error));
      } finally {
        setSubmitting(false);
      }
    },
    [runs, stats],
  );

  const cancel = useCallback(async (): Promise<void> => {
    if (!selectedRunId) return;
    setCancelling(true);
    setNotice(null);
    try {
      await api.cancel(selectedRunId, 'cancelled from dashboard');
      stream.refresh();
      runs.refresh();
    } catch (error) {
      setNotice(describe(error));
    } finally {
      setCancelling(false);
    }
  }, [selectedRunId, stream, runs]);

  const connectionError = stats.error ?? runs.error ?? workflows.error;

  return (
    <div className="app">
      <header className="masthead">
        <div className="masthead__brand">
          <span className="masthead__mark" aria-hidden="true" />
          <div>
            <h1>FlowForge</h1>
            <p>Distributed workflow orchestration</p>
          </div>
        </div>
        <StatsBar stats={stats.data} connected={stream.connected} />
      </header>

      {connectionError ? (
        <div className="banner banner--error" role="alert">
          Cannot reach the FlowForge API: {connectionError}
        </div>
      ) : null}
      {notice ? (
        <div className="banner banner--warn" role="status">
          {notice}
        </div>
      ) : null}

      <main className="layout">
        <aside className="layout__side">
          <WorkflowPanel workflows={workflows.data ?? []} onSubmit={submit} busy={submitting} />
          <RunList
            runs={runs.data?.runs ?? []}
            selectedRunId={selectedRunId}
            filter={filter}
            onFilterChange={setFilter}
            onSelect={setSelectedRunId}
          />
        </aside>

        <section className="layout__main">
          {stream.detail ? (
            <>
              <RunDetailView
                detail={stream.detail}
                onCancel={() => void cancel()}
                cancelling={cancelling}
              />
              <EventFeed events={stream.events} connected={stream.connected} />
            </>
          ) : (
            <div className="placeholder">
              <h2>Select a run</h2>
              <p>
                Pick a run from the list, or start one from a workflow to watch its task graph
                update live.
              </p>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

function describe(error: unknown): string {
  if (error instanceof ApiError) {
    const details = Array.isArray(error.details) ? ` (${error.details.join('; ')})` : '';
    return `${error.code}: ${error.message}${details}`;
  }
  return error instanceof Error ? error.message : String(error);
}
