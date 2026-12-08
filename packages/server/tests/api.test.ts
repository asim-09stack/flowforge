import { MemoryRunStore, Worker, type WorkflowDefinition } from '@flowforge/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp, type App } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { exampleWorkflows } from '../src/examples.js';

const workflow: WorkflowDefinition = {
  name: 'test.pipeline',
  description: 'two step pipeline',
  tasks: [
    { id: 'first', handler: 'util.echo', input: { value: '${{ run.input.value }}' } },
    {
      id: 'second',
      handler: 'util.sum',
      dependsOn: ['first'],
      input: { values: ['${{ tasks.first.output.value }}', 2] },
    },
  ],
};

let app: App;
let worker: Worker;

beforeEach(async () => {
  const config = loadConfig({ DATABASE_URL: 'memory', EMBEDDED_WORKER: '', LOG_LEVEL: 'error' });
  app = await buildApp({ config, store: new MemoryRunStore(), workflows: [workflow] });
  worker = new Worker({
    engine: app.engine,
    registry: app.registry,
    workerId: 'test-worker',
    heartbeatIntervalMs: 0,
  });
});

afterEach(async () => {
  await app.shutdown();
});

/** Drive the worker until the queue is empty, with a safety bound. */
async function drain(limit = 20): Promise<void> {
  for (let index = 0; index < limit; index += 1) {
    if ((await worker.runOnce()) === 0) return;
  }
  throw new Error('queue did not drain');
}

describe('system routes', () => {
  it('reports health', async () => {
    const response = await app.server.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', version: expect.any(String) });
  });

  it('aggregates run counts by status', async () => {
    await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: 'test.pipeline', input: { value: 1 } },
    });
    const response = await app.server.inject({ method: 'GET', url: '/api/stats' });
    expect(response.json()).toMatchObject({
      workflows: 1,
      runs: { total: 1, byStatus: { running: 1 } },
    });
  });

  it('returns a structured 404 for unknown routes', async () => {
    const response = await app.server.inject({ method: 'GET', url: '/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('NOT_FOUND');
  });
});

describe('workflow routes', () => {
  it('lists registered workflows with topology metadata', async () => {
    const response = await app.server.inject({ method: 'GET', url: '/api/workflows' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      {
        name: 'test.pipeline',
        version: 1,
        description: 'two step pipeline',
        concurrency: 8,
        taskCount: 2,
        criticalPathLength: 2,
      },
    ]);
  });

  it('returns a workflow definition with its levels', async () => {
    const response = await app.server.inject({
      method: 'GET',
      url: '/api/workflows/test.pipeline',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().topology).toMatchObject({
      order: ['first', 'second'],
      levels: [['first'], ['second']],
      roots: ['first'],
    });
  });

  it('404s an unknown workflow', async () => {
    const response = await app.server.inject({ method: 'GET', url: '/api/workflows/ghost' });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('WORKFLOW_NOT_FOUND');
  });

  it('registers a new workflow', async () => {
    const response = await app.server.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: { name: 'created', tasks: [{ id: 'a', handler: 'util.echo' }] },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ name: 'created', version: 1, taskCount: 1 });
    expect(app.engine.workflow('created')).toBeDefined();
  });

  it('rejects a payload that fails schema validation', async () => {
    const response = await app.server.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: { name: 'bad', tasks: [] },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
    expect(response.json().error.details).toBeInstanceOf(Array);
  });

  it('rejects unknown fields instead of silently ignoring them', async () => {
    const response = await app.server.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: { name: 'bad', tasks: [{ id: 'a', handler: 'util.echo', oops: 1 }] },
    });
    expect(response.statusCode).toBe(400);
  });

  it('surfaces graph validation issues from the engine', async () => {
    const response = await app.server.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: {
        name: 'cyclic',
        tasks: [
          { id: 'a', handler: 'util.echo', dependsOn: ['b'] },
          { id: 'b', handler: 'util.echo', dependsOn: ['a'] },
        ],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('WORKFLOW_INVALID');
    expect(JSON.stringify(response.json().error.details)).toMatch(/cycle/);
  });
});

describe('run routes', () => {
  it('submits a run and returns its record', async () => {
    const response = await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: 'test.pipeline', input: { value: 5 } },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      workflowName: 'test.pipeline',
      status: 'running',
      input: { value: 5 },
    });
    expect(response.json().runId).toMatch(/^run_/);
  });

  it('accepts an inline workflow definition', async () => {
    const response = await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: { name: 'adhoc', tasks: [{ id: 'a', handler: 'util.echo' }] } },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().workflowName).toBe('adhoc');
  });

  it('returns the same run for a repeated idempotency key', async () => {
    const payload = { workflow: 'test.pipeline', input: { value: 1 }, idempotencyKey: 'nightly' };
    const first = await app.server.inject({ method: 'POST', url: '/api/runs', payload });
    const second = await app.server.inject({ method: 'POST', url: '/api/runs', payload });
    expect(second.json().runId).toBe(first.json().runId);
    const list = await app.server.inject({ method: 'GET', url: '/api/runs' });
    expect(list.json().runs).toHaveLength(1);
  });

  it('rejects an unknown workflow name', async () => {
    const response = await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: 'ghost' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('WORKFLOW_INVALID');
  });

  it('executes a run to completion and exposes the folded state', async () => {
    const created = await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: 'test.pipeline', input: { value: 5 } },
    });
    const runId = created.json().runId as string;
    await drain();

    const response = await app.server.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.run.status).toBe('succeeded');
    expect(body.state.tasks.second.output).toEqual({ sum: 7, count: 2 });
    expect(body.summary).toMatchObject({ succeeded: 2 });
    expect(body.topology.levels).toEqual([['first'], ['second']]);
  });

  it('404s an unknown run', async () => {
    const response = await app.server.inject({ method: 'GET', url: '/api/runs/run_missing' });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('RUN_NOT_FOUND');
  });

  it('lists runs with filters, pagination and a capped limit', async () => {
    for (let index = 0; index < 3; index += 1) {
      await app.server.inject({
        method: 'POST',
        url: '/api/runs',
        payload: { workflow: 'test.pipeline', input: { value: index } },
      });
    }
    await drain();

    const all = await app.server.inject({ method: 'GET', url: '/api/runs' });
    expect(all.json().runs).toHaveLength(3);

    const filtered = await app.server.inject({
      method: 'GET',
      url: '/api/runs?status=succeeded&limit=2',
    });
    expect(filtered.json().runs).toHaveLength(2);
    expect(filtered.json().page).toEqual({ limit: 2, offset: 0, returned: 2 });

    const none = await app.server.inject({ method: 'GET', url: '/api/runs?status=failed' });
    expect(none.json().runs).toEqual([]);

    const capped = await app.server.inject({ method: 'GET', url: '/api/runs?limit=9999' });
    expect(capped.json().page.limit).toBe(100);

    const invalid = await app.server.inject({ method: 'GET', url: '/api/runs?status=bogus' });
    expect(invalid.statusCode).toBe(400);
  });

  it('serves the event log and supports incremental reads', async () => {
    const created = await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: 'test.pipeline', input: { value: 1 } },
    });
    const runId = created.json().runId as string;
    await drain();

    const all = await app.server.inject({ method: 'GET', url: `/api/runs/${runId}/events` });
    const events = all.json().events as Array<{ seq: number; payload: { type: string } }>;
    expect(events[0]?.payload.type).toBe('run.created');
    expect(events.at(-1)?.payload.type).toBe('run.completed');
    expect(all.json().lastSeq).toBe(events.length);

    const tail = await app.server.inject({
      method: 'GET',
      url: `/api/runs/${runId}/events?afterSeq=${events.length - 1}`,
    });
    expect(tail.json().events).toHaveLength(1);
  });

  it('cancels a run in flight', async () => {
    const created = await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: 'test.pipeline', input: { value: 1 } },
    });
    const runId = created.json().runId as string;

    const response = await app.server.inject({
      method: 'POST',
      url: `/api/runs/${runId}/cancel`,
      payload: { reason: 'operator request' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().state).toMatchObject({ status: 'cancelled', error: 'operator request' });
    expect(await worker.runOnce()).toBe(0);
  });

  it('cancels with a default reason when no body is sent', async () => {
    const created = await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: 'test.pipeline', input: { value: 1 } },
    });
    const response = await app.server.inject({
      method: 'POST',
      url: `/api/runs/${created.json().runId}/cancel`,
    });
    expect(response.json().state.error).toBe('cancelled via API');
  });
});

describe('bundled example workflows', () => {
  beforeEach(() => {
    for (const definition of exampleWorkflows) {
      app.engine.register(definition);
    }
  });

  it('fans out and aggregates', async () => {
    const created = await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: 'demo.fan-out' },
    });
    await drain();
    const body = (
      await app.server.inject({ method: 'GET', url: `/api/runs/${created.json().runId}` })
    ).json();
    expect(body.run.status).toBe('succeeded');
    expect(body.state.tasks.aggregate.output).toEqual({ sum: 6, count: 3 });
  });

  it('lets a tolerated failure finish the run while skipping its dependents', async () => {
    const created = await app.server.inject({
      method: 'POST',
      url: '/api/runs',
      payload: { workflow: 'demo.partial-failure' },
    });
    await drain();
    const body = (
      await app.server.inject({ method: 'GET', url: `/api/runs/${created.json().runId}` })
    ).json();
    expect(body.run.status).toBe('succeeded');
    expect(body.state.tasks['optional-notify'].status).toBe('failed');
    expect(body.state.tasks['notify-audit'].status).toBe('skipped');
    expect(body.state.tasks.finalise.status).toBe('succeeded');
  });
});

describe('embedded worker', () => {
  it('drains work without any external driver', async () => {
    const config = loadConfig({
      DATABASE_URL: 'memory',
      LOG_LEVEL: 'error',
      POLL_INTERVAL_MS: '10',
    });
    const embedded = await buildApp({ config, store: new MemoryRunStore(), workflows: [workflow] });
    try {
      expect(embedded.worker).not.toBeNull();
      const created = await embedded.server.inject({
        method: 'POST',
        url: '/api/runs',
        payload: { workflow: 'test.pipeline', input: { value: 4 } },
      });
      const runId = created.json().runId as string;

      const deadline = Date.now() + 5_000;
      let status = 'running';
      while (status !== 'succeeded' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        status = (await embedded.server.inject({ method: 'GET', url: `/api/runs/${runId}` })).json()
          .run.status;
      }
      expect(status).toBe('succeeded');
    } finally {
      await embedded.shutdown();
    }
  });
});
