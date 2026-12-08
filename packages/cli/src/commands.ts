import {
  HandlerRegistry,
  MemoryRunStore,
  TaskGraph,
  WorkflowEngine,
  Worker,
  WorkflowValidationError,
  type RunState,
  type WorkflowDefinition,
} from '@flowforge/core';
import { createDefaultRegistry, exampleWorkflows } from '@flowforge/server';
import pc from 'picocolors';

import { renderRun, renderTable, runStatusLabel } from './render.js';
import { loadWorkflowFile } from './workflow-file.js';

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

export const consoleIo: Io = {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
};

/**
 * Validate a definition and print its structure.
 *
 * @returns 0 when the definition is valid, 1 otherwise.
 */
export async function validateCommand(path: string, io: Io = consoleIo): Promise<number> {
  const definition = await loadWorkflowFile(path);
  let graph: TaskGraph;
  try {
    graph = TaskGraph.from(definition);
  } catch (error) {
    if (error instanceof WorkflowValidationError) {
      io.err(pc.red(`✗ ${definition.name ?? path} is invalid`));
      for (const issue of error.issues) io.err(pc.red(`  • ${issue}`));
      return 1;
    }
    throw error;
  }

  const levels = graph.levels();
  io.out(pc.green(`✓ ${graph.workflow.name} is valid`));
  io.out(
    renderTable(
      ['property', 'value'],
      [
        ['tasks', String(graph.taskIds.length)],
        ['stages', String(levels.length)],
        ['max parallelism', String(Math.max(...levels.map((level) => level.length)))],
        ['concurrency limit', String(graph.workflow.concurrency)],
        ['roots', graph.roots().join(', ')],
      ],
    ),
  );
  for (const [index, level] of levels.entries()) {
    io.out(`${pc.dim(`stage ${index + 1}`)}  ${level.join(', ')}`);
  }
  return 0;
}

/** Execute a workflow locally with an in-process engine and worker. */
export async function runCommand(
  definition: WorkflowDefinition,
  options: { input?: unknown; registry?: HandlerRegistry; io?: Io; quiet?: boolean } = {},
): Promise<{ exitCode: number; state: RunState }> {
  const io = options.io ?? consoleIo;
  const store = new MemoryRunStore();
  const engine = new WorkflowEngine({ store });
  const registry = options.registry ?? createDefaultRegistry();
  const graph = engine.register(definition);

  const worker = new Worker({
    engine,
    registry,
    concurrency: graph.workflow.concurrency,
    pollIntervalMs: 20,
  });

  const record = await engine.submit({
    workflow: definition.name,
    ...(options.input !== undefined ? { input: options.input as never } : {}),
  });

  if (!options.quiet) {
    engine.on((event) => {
      const payload = event.payload;
      if (payload.type === 'task.started') {
        io.out(`${pc.blue('▶')} ${payload.taskId} ${pc.dim(`attempt ${payload.attempt}`)}`);
      } else if (payload.type === 'task.succeeded') {
        io.out(`${pc.green('✓')} ${payload.taskId}`);
      } else if (payload.type === 'task.failed') {
        io.out(`${pc.red('✗')} ${payload.taskId} ${pc.dim(payload.error.message)}`);
      } else if (payload.type === 'task.retry.scheduled') {
        const seconds = Math.max(0, payload.availableAt - event.at) / 1_000;
        io.out(`${pc.yellow('↻')} ${payload.taskId} retrying in ${seconds.toFixed(1)}s`);
      } else if (payload.type === 'task.skipped') {
        io.out(`${pc.yellow('⊘')} ${payload.taskId} ${pc.dim(payload.reason)}`);
      }
    });
  }

  worker.start();
  const state = await waitForRun(engine, record.runId);
  await worker.stop();
  await store.close();

  if (!options.quiet) {
    io.out('');
    io.out(renderRun(state, graph.levels()));
  }
  return { exitCode: state.status === 'succeeded' ? 0 : 1, state };
}

/** Run every bundled example workflow and summarise the outcomes. */
export async function demoCommand(io: Io = consoleIo): Promise<number> {
  const rows: string[][] = [];
  for (const definition of exampleWorkflows) {
    io.out('');
    io.out(pc.bold(pc.underline(definition.name)));
    if (definition.description) io.out(pc.dim(definition.description));
    const { state } = await runCommand(definition, { io });
    rows.push([
      definition.name,
      state.status,
      String(Object.values(state.tasks).filter((task) => task.status === 'succeeded').length),
      String(Object.values(state.tasks).length),
    ]);
  }

  io.out('');
  io.out(renderTable(['workflow', 'result', 'succeeded', 'tasks'], rows));
  return rows.every((row) => row[1] === 'succeeded') ? 0 : 1;
}

/** Submit a workflow to a running API server. */
export async function submitCommand(
  apiUrl: string,
  body: { workflow: string | WorkflowDefinition; input?: unknown; idempotencyKey?: string },
  io: Io = consoleIo,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const response = await fetchImpl(`${apiUrl.replace(/\/$/, '')}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as Record<string, unknown>;

  if (!response.ok) {
    const error = payload.error as { message?: string; details?: unknown } | undefined;
    io.err(pc.red(`✗ ${response.status} ${error?.message ?? 'request failed'}`));
    if (Array.isArray(error?.details)) {
      for (const detail of error.details) io.err(pc.red(`  • ${JSON.stringify(detail)}`));
    }
    return 1;
  }

  io.out(pc.green(`✓ submitted ${String(payload.runId)}`));
  io.out(pc.dim(`  workflow: ${String(payload.workflowName)}  status: ${String(payload.status)}`));
  return 0;
}

/** Follow a run's server-sent event stream until it reaches a terminal state. */
export async function watchCommand(
  apiUrl: string,
  runId: string,
  io: Io = consoleIo,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const url = `${apiUrl.replace(/\/$/, '')}/api/runs/${runId}/stream`;
  const response = await fetchImpl(url, { headers: { accept: 'text/event-stream' } });
  if (!response.ok || !response.body) {
    io.err(pc.red(`✗ cannot stream ${runId}: ${response.status}`));
    return 1;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let exitCode = 0;

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf('\n\n');

      const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
      if (!dataLine) continue;
      const event = JSON.parse(dataLine.slice('data: '.length)) as {
        payload: { type: string; taskId?: string; status?: string };
      };
      const taskId = event.payload.taskId ? ` ${event.payload.taskId}` : '';
      io.out(`${pc.dim(event.payload.type.padEnd(22))}${taskId}`);

      if (event.payload.type === 'run.completed' || event.payload.type === 'run.cancelled') {
        io.out(runStatusLabel((event.payload.status ?? 'cancelled') as RunState['status']));
        exitCode = event.payload.status === 'succeeded' ? 0 : 1;
        await reader.cancel().catch(() => undefined);
        return exitCode;
      }
    }
  }
  return exitCode;
}

/** Poll until a run reaches a terminal state. */
async function waitForRun(
  engine: WorkflowEngine,
  runId: string,
  timeoutMs = 60_000,
): Promise<RunState> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await engine.getState(runId);
    if (['succeeded', 'failed', 'cancelled'].includes(state.status)) return state;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Run ${runId} did not finish within ${timeoutMs}ms`);
}
