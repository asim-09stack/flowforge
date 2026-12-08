import { useCallback, useEffect, useRef, useState } from 'react';

import { api, streamUrl } from './api';
import { RUN_EVENT_TYPES, type RunDetail, type RunEvent } from './types';

/** Poll an async source on an interval, with manual refresh and error state. */
export function usePolled<T>(
  load: () => Promise<T>,
  intervalMs: number,
  deps: unknown[] = [],
): { data: T | null; error: string | null; refresh: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let cancelled = false;
    const tick = async (): Promise<void> => {
      try {
        const next = await loadRef.current();
        if (!cancelled) {
          setData(next);
          setError(null);
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };

    void tick();
    const timer = setInterval(() => void tick(), intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, nonce, ...deps]);

  return { data, error, refresh: useCallback(() => setNonce((value) => value + 1), []) };
}

const MAX_FEED_LENGTH = 200;

export interface RunStream {
  detail: RunDetail | null;
  events: RunEvent[];
  connected: boolean;
  error: string | null;
  refresh: () => void;
}

/**
 * Subscribe to a run's live state.
 *
 * The detail snapshot is fetched once for the task graph, then every event
 * arriving over SSE is folded into the local task map. Because the server
 * replays the backlog from `afterSeq` on connect, a dropped connection
 * reconnects without losing events.
 */
export function useRunStream(runId: string | null): RunStream {
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!runId) {
      setDetail(null);
      setEvents([]);
      return;
    }

    let cancelled = false;
    let source: EventSource | null = null;

    const open = async (): Promise<void> => {
      try {
        const snapshot = await api.run(runId);
        if (cancelled) return;
        setDetail(snapshot);
        setError(null);

        const { events: backlog } = await api.events(runId);
        if (cancelled) return;
        setEvents(backlog.slice(-MAX_FEED_LENGTH));

        source = new EventSource(streamUrl(runId, snapshot.state.lastSeq));
        source.onopen = () => setConnected(true);
        source.onerror = () => setConnected(false);

        const handle = (message: MessageEvent<string>): void => {
          const event = JSON.parse(message.data) as RunEvent;
          setEvents((current) =>
            current.some((seen) => seen.seq === event.seq)
              ? current
              : [...current, event].slice(-MAX_FEED_LENGTH),
          );
          setDetail((current) => (current ? applyToDetail(current, event) : current));
        };
        for (const type of RUN_EVENT_TYPES) {
          source.addEventListener(type, handle as EventListener);
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };

    void open();
    return () => {
      cancelled = true;
      source?.close();
      setConnected(false);
    };
  }, [runId, nonce]);

  return {
    detail,
    events,
    connected,
    error,
    refresh: useCallback(() => setNonce((v) => v + 1), []),
  };
}

/**
 * Fold one event into a detail snapshot.
 *
 * This mirrors the reducer the server uses; only the transitions the dashboard
 * renders are handled, and unknown events simply bump the sequence number.
 */
function applyToDetail(detail: RunDetail, event: RunEvent): RunDetail {
  const payload = event.payload;
  const tasks = { ...detail.state.tasks };
  const run = { ...detail.run };
  const state = { ...detail.state, lastSeq: event.seq };

  const patch = (
    taskId: string | undefined,
    changes: Partial<RunDetail['state']['tasks'][string]>,
  ): void => {
    if (!taskId || !tasks[taskId]) return;
    tasks[taskId] = { ...tasks[taskId], ...changes };
  };

  switch (payload.type) {
    case 'run.started':
      state.status = 'running';
      run.status = 'running';
      state.startedAt = event.at;
      break;
    case 'run.completed':
      state.status = payload.status as RunDetail['state']['status'];
      run.status = state.status;
      state.finishedAt = event.at;
      if (typeof payload.error === 'string') state.error = payload.error;
      break;
    case 'run.cancelled':
      state.status = 'cancelled';
      run.status = 'cancelled';
      state.finishedAt = event.at;
      if (typeof payload.reason === 'string') state.error = payload.reason;
      break;
    case 'task.ready':
      patch(payload.taskId, { status: 'ready' });
      break;
    case 'task.started':
      patch(payload.taskId, {
        status: 'running',
        attempt: Number(payload.attempt ?? 1),
        workerId: String(payload.workerId ?? ''),
        startedAt: tasks[payload.taskId ?? '']?.startedAt ?? event.at,
        error: undefined,
      });
      break;
    case 'task.succeeded':
      patch(payload.taskId, {
        status: 'succeeded',
        output: payload.output,
        finishedAt: event.at,
        error: undefined,
      });
      break;
    case 'task.failed':
      patch(payload.taskId, {
        status: 'failed',
        error: payload.error as RunDetail['state']['tasks'][string]['error'],
        finishedAt: event.at,
      });
      break;
    case 'task.retry.scheduled':
      patch(payload.taskId, { status: 'ready', availableAt: Number(payload.availableAt ?? 0) });
      break;
    case 'task.lease.expired':
      patch(payload.taskId, { status: 'ready' });
      break;
    case 'task.skipped':
      patch(payload.taskId, {
        status: 'skipped',
        skippedReason: String(payload.reason ?? ''),
        finishedAt: event.at,
      });
      break;
    case 'task.cancelled':
      patch(payload.taskId, { status: 'cancelled', finishedAt: event.at });
      break;
    default:
      break;
  }

  state.tasks = tasks;
  const summary = { ...detail.summary };
  for (const key of Object.keys(summary) as Array<keyof typeof summary>) summary[key] = 0;
  for (const task of Object.values(tasks)) summary[task.status] += 1;

  return { ...detail, run, state, summary };
}
