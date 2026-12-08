import type { WorkflowEngine } from '@flowforge/core';
import type { FastifyInstance } from 'fastify';

export interface SystemDeps {
  engine: WorkflowEngine;
  version: string;
  startedAt: number;
}

/** Liveness, readiness and a small aggregate used by the dashboard header. */
export async function registerSystemRoutes(app: FastifyInstance, deps: SystemDeps): Promise<void> {
  app.get('/health', async () => ({
    status: 'ok',
    version: deps.version,
    uptimeSeconds: Math.floor((Date.now() - deps.startedAt) / 1000),
  }));

  app.get('/api/stats', async () => {
    const statuses = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
    const counts = await Promise.all(
      statuses.map(async (status) => [status, await deps.engine.countRuns({ status })] as const),
    );
    const byStatus = Object.fromEntries(counts) as Record<(typeof statuses)[number], number>;
    return {
      workflows: deps.engine.listWorkflows().length,
      runs: { total: Object.values(byStatus).reduce((sum, value) => sum + value, 0), byStatus },
    };
  });
}
