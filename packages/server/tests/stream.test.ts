import { MemoryRunStore, Worker, type WorkflowDefinition } from '@flowforge/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp, type App } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const workflow: WorkflowDefinition = {
  name: 'stream.pipeline',
  tasks: [
    { id: 'a', handler: 'util.echo', input: { value: 1 } },
    { id: 'b', handler: 'util.echo', dependsOn: ['a'], input: { value: 2 } },
  ],
};

let app: App;
let baseUrl: string;

beforeEach(async () => {
  const config = loadConfig({
    DATABASE_URL: 'memory',
    EMBEDDED_WORKER: '',
    LOG_LEVEL: 'error',
    PORT: '0',
  });
  app = await buildApp({ config, store: new MemoryRunStore(), workflows: [workflow] });
  await app.server.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await app.shutdown();
});

/** Read SSE frames until `predicate` is satisfied or the budget runs out. */
async function readUntil(
  response: Response,
  predicate: (types: string[]) => boolean,
  budgetMs = 5_000,
): Promise<string[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + budgetMs;
  const types: string[] = [];
  let buffer = '';

  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const eventLine = frame.split('\n').find((line) => line.startsWith('event: '));
        if (eventLine) types.push(eventLine.slice('event: '.length));
        boundary = buffer.indexOf('\n\n');
      }
      if (predicate(types)) return types;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return types;
}

describe('GET /api/runs/:runId/stream', () => {
  it('replays the backlog then streams live events', async () => {
    const created = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workflow: 'stream.pipeline' }),
    });
    const { runId } = (await created.json()) as { runId: string };

    const stream = await fetch(`${baseUrl}/api/runs/${runId}/stream`);
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');

    // Work is executed only once the stream is open, so these arrive live.
    const worker = new Worker({
      engine: app.engine,
      registry: app.registry,
      workerId: 'stream-worker',
      heartbeatIntervalMs: 0,
    });
    const drain = (async () => {
      for (let index = 0; index < 10; index += 1) {
        if ((await worker.runOnce()) === 0) return;
      }
    })();

    const types = await readUntil(stream, (seen) => seen.includes('run.completed'));
    await drain;

    expect(types.slice(0, 3)).toEqual(['run.created', 'run.started', 'task.ready']);
    expect(types).toContain('task.succeeded');
    expect(types.at(-1)).toBe('run.completed');
  });

  it('resumes from afterSeq without repeating delivered events', async () => {
    const created = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workflow: 'stream.pipeline' }),
    });
    const { runId } = (await created.json()) as { runId: string };

    const stream = await fetch(`${baseUrl}/api/runs/${runId}/stream?afterSeq=2`);
    const types = await readUntil(stream, (seen) => seen.length >= 1, 2_000);
    expect(types[0]).toBe('task.ready');
    expect(types).not.toContain('run.created');
  });

  it('404s before opening a stream for an unknown run', async () => {
    const response = await fetch(`${baseUrl}/api/runs/run_ghost/stream`);
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'RUN_NOT_FOUND',
    );
  });
});
