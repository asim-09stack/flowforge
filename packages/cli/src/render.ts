import type { RunState, TaskState, TaskStatus } from '@flowforge/core';
import pc from 'picocolors';

const STATUS_STYLE: Record<TaskStatus, (text: string) => string> = {
  pending: pc.gray,
  ready: pc.cyan,
  running: pc.blue,
  succeeded: pc.green,
  failed: pc.red,
  skipped: pc.yellow,
  cancelled: pc.magenta,
};

const STATUS_GLYPH: Record<TaskStatus, string> = {
  pending: '·',
  ready: '○',
  running: '◐',
  succeeded: '✓',
  failed: '✗',
  skipped: '⊘',
  cancelled: '■',
};

export function statusLabel(status: TaskStatus): string {
  return STATUS_STYLE[status](`${STATUS_GLYPH[status]} ${status}`);
}

export function runStatusLabel(status: RunState['status']): string {
  const style =
    status === 'succeeded'
      ? pc.green
      : status === 'failed'
        ? pc.red
        : status === 'cancelled'
          ? pc.magenta
          : pc.blue;
  return style(pc.bold(status));
}

function duration(task: TaskState): string {
  if (task.startedAt === undefined) return '';
  const end = task.finishedAt ?? Date.now();
  const ms = Math.max(0, end - task.startedAt);
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(1)}s` : `${ms}ms`;
}

/**
 * Render a run as an indented, level-ordered task list.
 *
 * Levels come from the graph so the output mirrors the dependency structure
 * rather than an arbitrary map iteration order.
 */
export function renderRun(state: RunState, levels: string[][]): string {
  const lines: string[] = [
    `${pc.bold(state.workflowName)} ${pc.dim(`(${state.runId})`)}  ${runStatusLabel(state.status)}`,
  ];

  for (const [index, level] of levels.entries()) {
    lines.push(pc.dim(`  stage ${index + 1}`));
    for (const taskId of level) {
      const task = state.tasks[taskId];
      if (!task) continue;
      const parts = [`    ${statusLabel(task.status).padEnd(22)} ${taskId}`];
      if (task.attempt > 1 || task.maxAttempts > 1) {
        parts.push(pc.dim(`attempt ${task.attempt}/${task.maxAttempts}`));
      }
      const elapsed = duration(task);
      if (elapsed) parts.push(pc.dim(elapsed));
      lines.push(parts.join('  '));
      if (task.error) {
        lines.push(pc.red(`        ${task.error.code ?? 'ERROR'}: ${task.error.message}`));
      }
      if (task.skippedReason) {
        lines.push(pc.yellow(`        ${task.skippedReason}`));
      }
    }
  }

  if (state.error) lines.push(pc.red(`  ${state.error}`));
  return lines.join('\n');
}

/** Render a plain-text table; used for workflow and run listings. */
export function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? '').length)),
  );
  const line = (cells: string[]): string =>
    cells.map((cell, column) => (cell ?? '').padEnd(widths[column]!)).join('  ');
  return [
    pc.bold(line(headers)),
    pc.dim(widths.map((width) => '─'.repeat(width)).join('  ')),
    ...rows.map(line),
  ].join('\n');
}
