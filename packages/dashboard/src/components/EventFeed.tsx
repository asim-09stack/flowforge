import { useEffect, useRef } from 'react';

import { formatClock } from '../format';
import type { RunEvent } from '../types';

/** Append-only event log, auto-scrolled to the newest entry. */
export function EventFeed({
  events,
  connected,
}: {
  events: RunEvent[];
  connected: boolean;
}): JSX.Element {
  const listRef = useRef<HTMLOListElement>(null);

  // Scroll the list itself; scrollIntoView would move the whole page.
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [events.length]);

  return (
    <section className="panel panel--feed" aria-label="Run event log">
      <header className="panel__header">
        <h2>Event log</h2>
        <span className={`feed__status ${connected ? 'is-live' : 'is-idle'}`}>
          {connected ? 'streaming' : 'disconnected'}
        </span>
      </header>
      <ol className="feed" ref={listRef}>
        {events.map((event) => (
          <li className="feed__row" key={event.seq}>
            <span className="feed__seq">{event.seq}</span>
            <span className="feed__time">{formatClock(event.at)}</span>
            <span className={`feed__type feed__type--${event.payload.type.split('.')[0]}`}>
              {event.payload.type}
            </span>
            <span className="feed__task">{event.payload.taskId ?? ''}</span>
          </li>
        ))}
        {events.length === 0 ? <li className="empty">No events yet.</li> : null}
      </ol>
    </section>
  );
}
