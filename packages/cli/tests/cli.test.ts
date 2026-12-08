import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HandlerRegistry, NonRetryableError } from '@flowforge/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  demoCommand,
  loadWorkflowFile,
  renderRun,
  renderTable,
  runCommand,
  submitCommand,
  validateCommand,
  watchCommand,
  type Io,
} from '../src/index.js';

/**
 * Strip ANSI styling so assertions do not depend on colour support.
 * Matching the escape byte is the point here, hence the rule exemption.
 */
// eslint-disable-next-line no-control-regex
const ANSI_SEQUENCE = /\u001b\[[0-9;]*m/g;
const plain = (text: string): string => text.replace(ANSI_SEQUENCE, '');

interface Captured extends Io {
  stdout: string[];
  stderr: string[];
  text(): string;
  errorText(): string;
}

function capture(): Captured {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    out: (text) => stdout.push(text),
    err: (text) => stderr.push(text),
    text: () => plain(stdout.join('\n')),
    errorText: () => plain(stderr.join('\n')),
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flowforge-cli-'));
});

async function fixture(name: string, contents: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, contents, 'utf8');
  return path;
}

describe('loadWorkflowFile', () => {
  it('parses a definition', async () => {
    const path = await fixture('wf.json', JSON.stringify({ name: 'a', tasks: [] }));
    expect(await loadWorkflowFile(path)).toEqual({ name: 'a', tasks: [] });
  });

  it('rejects a non-json extension', async () => {
    await expect(loadWorkflowFile('workflow.yaml')).rejects.toThrow(/expected a .json file/);
  });

  it('reports a missing file', async () => {
    await expect(loadWorkflowFile(join(dir, 'nope.json'))).rejects.toThrow(
      /Cannot read workflow file/,
    );
  });

  it('reports malformed json', async () => {
    const path = await fixture('bad.json', '{ "name": ');
    await expect(loadWorkflowFile(path)).rejects.toThrow(/not valid JSON/);
  });

  it('rejects a json array or scalar', async () => {
    const path = await fixture('arr.json', '[1, 2]');
    await expect(loadWorkflowFile(path)).rejects.toThrow(/must contain a JSON object/);
  });
});

describe('validate command', () => {
  it('prints the topology of a valid workflow', async () => {
    const path = await fixture(
      'ok.json',
      JSON.stringify({
        name: 'valid.flow',
        tasks: [
          { id: 'a', handler: 'util.echo' },
          { id: 'b', handler: 'util.echo', dependsOn: ['a'] },
          { id: 'c', handler: 'util.echo', dependsOn: ['a'] },
        ],
      }),
    );
    const io = capture();
    expect(await validateCommand(path, io)).toBe(0);
    expect(io.text()).toContain('valid.flow is valid');
    expect(io.text()).toContain('stage 2  b, c');
    expect(io.text()).toContain('max parallelism    2');
  });

  it('lists every validation issue and exits non-zero', async () => {
    const path = await fixture(
      'bad.json',
      JSON.stringify({
        name: 'broken',
        tasks: [
          { id: 'a', handler: 'util.echo', dependsOn: ['b'] },
          { id: 'b', handler: 'util.echo', dependsOn: ['a'] },
        ],
      }),
    );
    const io = capture();
    expect(await validateCommand(path, io)).toBe(1);
    expect(io.errorText()).toContain('broken is invalid');
    expect(io.errorText()).toMatch(/dependency cycle detected/);
  });
});

describe('run command', () => {
  it('executes a workflow and returns a zero exit code', async () => {
    const io = capture();
    const { exitCode, state } = await runCommand(
      {
        name: 'local.run',
        tasks: [
          { id: 'a', handler: 'util.echo', input: { value: 4 } },
          {
            id: 'b',
            handler: 'util.sum',
            dependsOn: ['a'],
            input: { values: ['${{ tasks.a.output.value }}', 6] },
          },
        ],
      },
      { io },
    );

    expect(exitCode).toBe(0);
    expect(state.status).toBe('succeeded');
    expect(state.tasks.b?.output).toEqual({ sum: 10, count: 2 });
    expect(io.text()).toContain('succeeded');
  });

  it('returns a non-zero exit code when the run fails, and reports the error', async () => {
    const io = capture();
    const registry = new HandlerRegistry().register('explode', () => {
      throw new NonRetryableError('disk full', 'DISK_FULL');
    });
    const { exitCode, state } = await runCommand(
      {
        name: 'local.fail',
        tasks: [
          { id: 'a', handler: 'explode', retry: { maxAttempts: 1 } },
          { id: 'b', handler: 'explode', dependsOn: ['a'] },
        ],
      },
      { io, registry },
    );

    expect(exitCode).toBe(1);
    expect(state.status).toBe('failed');
    expect(io.text()).toContain('DISK_FULL: disk full');
    expect(state.tasks.b?.status).toBe('skipped');
  });

  it('honours quiet mode', async () => {
    const io = capture();
    await runCommand(
      { name: 'quiet', tasks: [{ id: 'a', handler: 'util.echo' }] },
      { io, quiet: true },
    );
    expect(io.stdout).toEqual([]);
  });

  it('retries a transient failure with backoff', async () => {
    const io = capture();
    const { state } = await runCommand(
      {
        name: 'local.retry',
        tasks: [
          {
            id: 'a',
            handler: 'util.flaky',
            input: { succeedOnAttempt: 3 },
            retry: { maxAttempts: 3, initialDelayMs: 5, jitter: 'none' },
          },
        ],
      },
      { io },
    );
    expect(state.status).toBe('succeeded');
    expect(state.tasks.a?.attempt).toBe(3);
    expect(io.text()).toContain('retrying in');
  });
});

describe('demo command', () => {
  it('runs every bundled example successfully', async () => {
    const io = capture();
    expect(await demoCommand(io)).toBe(0);
    expect(io.text()).toContain('demo.fan-out');
    expect(io.text()).toContain('demo.retries');
    expect(io.text()).toContain('demo.partial-failure');
  });
});

describe('submit command', () => {
  it('posts the run and prints its identifier', async () => {
    const io = capture();
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ runId: 'run_9', workflowName: 'w', status: 'running' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
    );
    expect(await submitCommand('http://api.test/', { workflow: 'w' }, io, fetchImpl as never)).toBe(
      0,
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://api.test/api/runs',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(io.text()).toContain('submitted run_9');
  });

  it('surfaces server-side validation details', async () => {
    const io = capture();
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { code: 'WORKFLOW_INVALID', message: 'bad', details: ['cycle: a -> b'] },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    );
    expect(await submitCommand('http://api.test', { workflow: 'w' }, io, fetchImpl as never)).toBe(
      1,
    );
    expect(io.errorText()).toContain('400 bad');
    expect(io.errorText()).toContain('cycle: a -> b');
  });
});

describe('watch command', () => {
  /** Build a Response that yields the given SSE frames. */
  function sseResponse(frames: string[]): Response {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  it('prints events and exits with the run outcome', async () => {
    const io = capture();
    const frames = [
      `event: task.started\ndata: ${JSON.stringify({ payload: { type: 'task.started', taskId: 'a' } })}\n\n`,
      `event: run.completed\ndata: ${JSON.stringify({
        payload: { type: 'run.completed', status: 'succeeded' },
      })}\n\n`,
    ];
    const fetchImpl = vi.fn(async () => sseResponse(frames));
    expect(await watchCommand('http://api.test', 'run_1', io, fetchImpl as never)).toBe(0);
    expect(io.text()).toContain('task.started');
    expect(io.text()).toContain('succeeded');
  });

  it('exits non-zero when the run failed', async () => {
    const io = capture();
    const frames = [
      `event: run.completed\ndata: ${JSON.stringify({
        payload: { type: 'run.completed', status: 'failed' },
      })}\n\n`,
    ];
    const fetchImpl = vi.fn(async () => sseResponse(frames));
    expect(await watchCommand('http://api.test', 'run_1', io, fetchImpl as never)).toBe(1);
  });

  it('reports an unreachable stream', async () => {
    const io = capture();
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 404 }));
    expect(await watchCommand('http://api.test', 'run_1', io, fetchImpl as never)).toBe(1);
    expect(io.errorText()).toContain('cannot stream run_1: 404');
  });
});

describe('renderers', () => {
  it('aligns table columns', () => {
    const table = plain(
      renderTable(
        ['name', 'status'],
        [
          ['a', 'ok'],
          ['longer-name', 'failed'],
        ],
      ),
    );
    const [header, , first] = table.split('\n');
    expect(header?.startsWith('name       ')).toBe(true);
    expect(first?.startsWith('a          ')).toBe(true);
  });

  it('renders a run grouped by dependency stage', () => {
    const output = plain(
      renderRun(
        {
          runId: 'run_1',
          workflowName: 'wf',
          workflowVersion: 1,
          status: 'failed',
          input: null,
          createdAt: 0,
          lastSeq: 5,
          error: 'one task failed',
          tasks: {
            a: {
              id: 'a',
              status: 'succeeded',
              attempt: 1,
              maxAttempts: 1,
              startedAt: 0,
              finishedAt: 1_500,
            },
            b: {
              id: 'b',
              status: 'failed',
              attempt: 2,
              maxAttempts: 2,
              error: { message: 'boom', code: 'E', retryable: true },
            },
          },
        },
        [['a'], ['b']],
      ),
    );

    expect(output).toContain('stage 1');
    expect(output).toContain('1.5s');
    expect(output).toContain('attempt 2/2');
    expect(output).toContain('E: boom');
    expect(output).toContain('one task failed');
  });
});
