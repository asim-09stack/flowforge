import {
  summarise,
  type RunEvent,
  type WorkflowDefinition,
  type WorkflowEngine,
} from '@flowforge/core';
import type { FastifyInstance } from 'fastify';

import {
  cancelRunSchema,
  eventsQuerySchema,
  listRunsQuerySchema,
  submitRunSchema,
} from '../schemas.js';

export interface RunRoutesDeps {
  engine: WorkflowEngine;
  maxPageSize: number;
}

/** Heartbeat interval for idle SSE connections, below typical proxy timeouts. */
const SSE_KEEPALIVE_MS = 15_000;

export async function registerRunRoutes(app: FastifyInstance, deps: RunRoutesDeps): Promise<void> {
  const { engine } = deps;

  app.post('/api/runs', async (request, reply) => {
    const body = submitRunSchema.parse(request.body);
    const record = await engine.submit({
      workflow: body.workflow as string | WorkflowDefinition,
      ...(body.input !== undefined ? { input: body.input as never } : {}),
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
    });
    return reply.status(201).send(record);
  });

  app.get('/api/runs', async (request) => {
    const query = listRunsQuerySchema.parse(request.query ?? {});
    const limit = Math.min(query.limit ?? 25, deps.maxPageSize);
    const runs = await engine.listRuns({
      limit,
      offset: query.offset,
      ...(query.status ? { status: query.status } : {}),
      ...(query.workflowName ? { workflowName: query.workflowName } : {}),
    });
    return { runs, page: { limit, offset: query.offset, returned: runs.length } };
  });

  app.get<{ Params: { runId: string } }>('/api/runs/:runId', async (request) => {
    const state = await engine.getState(request.params.runId);
    const record = await engine.getRun(request.params.runId);
    return {
      run: record,
      state,
      summary: summarise(state),
      topology: {
        levels: engine.workflow(record.workflowName)?.levels() ?? inferLevels(record.definition),
      },
    };
  });

  app.get<{ Params: { runId: string } }>('/api/runs/:runId/events', async (request) => {
    const query = eventsQuerySchema.parse(request.query ?? {});
    const events = await engine.readEvents(request.params.runId, query.afterSeq);
    return { events, lastSeq: events.at(-1)?.seq ?? query.afterSeq };
  });

  app.post<{ Params: { runId: string } }>('/api/runs/:runId/cancel', async (request) => {
    const body = cancelRunSchema.parse(request.body ?? undefined);
    const state = await engine.cancel(request.params.runId, body?.reason ?? 'cancelled via API');
    return { state, summary: summarise(state) };
  });

  /**
   * Server-sent events for one run.
   *
   * The backlog is replayed from `afterSeq` before the live subscription is
   * attached, so a reconnecting client never misses an event: the event log is
   * the same source of truth the dashboard renders from.
   */
  app.get<{ Params: { runId: string } }>('/api/runs/:runId/stream', async (request, reply) => {
    const { runId } = request.params;
    const query = eventsQuerySchema.parse(request.query ?? {});
    await engine.getRun(runId); // 404s before the stream is opened

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const write = (event: RunEvent): void => {
      reply.raw.write(
        `id: ${event.seq}\nevent: ${event.payload.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    };

    let lastSent = query.afterSeq;
    const buffered: RunEvent[] = [];
    let replaying = true;

    // Subscribe first, buffer anything that arrives while the backlog is read.
    const unsubscribe = engine.on((event) => {
      if (event.runId !== runId) return;
      if (replaying) {
        buffered.push(event);
        return;
      }
      if (event.seq <= lastSent) return;
      lastSent = event.seq;
      write(event);
    });

    try {
      for (const event of await engine.readEvents(runId, query.afterSeq)) {
        lastSent = event.seq;
        write(event);
      }
    } finally {
      replaying = false;
    }
    for (const event of buffered) {
      if (event.seq <= lastSent) continue;
      lastSent = event.seq;
      write(event);
    }

    const keepAlive = setInterval(() => reply.raw.write(': keep-alive\n\n'), SSE_KEEPALIVE_MS);
    const close = (): void => {
      clearInterval(keepAlive);
      unsubscribe();
      reply.raw.end();
    };
    request.raw.on('close', close);
    request.raw.on('error', close);
  });
}

/** Levels for a run whose workflow is no longer in the registry. */
function inferLevels(definition: WorkflowDefinition): string[][] {
  const depth = new Map<string, number>();
  const byId = new Map(definition.tasks.map((task) => [task.id, task]));
  const resolve = (id: string, seen = new Set<string>()): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (seen.has(id)) return 0;
    seen.add(id);
    const deps = byId.get(id)?.dependsOn ?? [];
    const level = deps.length === 0 ? 0 : Math.max(...deps.map((dep) => resolve(dep, seen) + 1));
    depth.set(id, level);
    return level;
  };
  const levels: string[][] = [];
  for (const task of definition.tasks) {
    const level = resolve(task.id);
    (levels[level] ??= []).push(task.id);
  }
  return levels;
}
