import type { RunStatus, TaskStatus } from '../types';

const GLYPHS: Record<TaskStatus | RunStatus, string> = {
  pending: '·',
  ready: '○',
  queued: '○',
  running: '◐',
  succeeded: '✓',
  failed: '✗',
  skipped: '⊘',
  cancelled: '■',
};

/** Colour-coded status chip; the class name drives the palette in styles.css. */
export function StatusPill({
  status,
  size = 'md',
}: {
  status: TaskStatus | RunStatus;
  size?: 'sm' | 'md';
}): JSX.Element {
  return (
    <span className={`pill pill--${status} pill--${size}`}>
      <span aria-hidden="true">{GLYPHS[status]}</span>
      {status}
    </span>
  );
}
