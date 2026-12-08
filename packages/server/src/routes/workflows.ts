import type { WorkflowEngine, WorkflowDefinition } from '@flowforge/core';
import type { FastifyInstance } from 'fastify';

import { workflowSchema } from '../schemas.js';

/** Expose the workflow registry: list, inspect, and register definitions. */
export async function registerWorkflowRoutes(
  app: FastifyInstance,
  deps: { engine: WorkflowEngine },
): Promise<void> {
  app.get('/api/workflows', async () =>
    deps.engine.listWorkflows().map((graph) => ({
      name: graph.workflow.name,
      version: graph.workflow.version,
      description: graph.workflow.description ?? null,
      concurrency: graph.workflow.concurrency,
      taskCount: graph.taskIds.length,
      criticalPathLength: graph.criticalPathLength(),
    })),
  );

  app.get<{ Params: { name: string } }>('/api/workflows/:name', async (request, reply) => {
    const graph = deps.engine.workflow(request.params.name);
    if (!graph) {
      return reply.status(404).send({
        error: {
          code: 'WORKFLOW_NOT_FOUND',
          message: `Workflow "${request.params.name}" is not registered`,
        },
      });
    }
    return {
      definition: graph.workflow,
      topology: {
        order: graph.taskIds,
        levels: graph.levels(),
        roots: graph.roots(),
        criticalPathLength: graph.criticalPathLength(),
      },
    };
  });

  app.post('/api/workflows', async (request, reply) => {
    const definition = workflowSchema.parse(request.body) as WorkflowDefinition;
    const graph = deps.engine.register(definition);
    return reply.status(201).send({
      name: graph.workflow.name,
      version: graph.workflow.version,
      taskCount: graph.taskIds.length,
      levels: graph.levels(),
    });
  });
}
