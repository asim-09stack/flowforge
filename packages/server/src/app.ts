import cors from '@fastify/cors';
import {
  HandlerRegistry,
  MemoryRunStore,
  SqliteRunStore,
  WorkflowEngine,
  Worker,
  createJsonLogger,
  type RunStore,
  type WorkflowDefinition,
} from '@flowforge/core';
import Fastify, { type FastifyInstance } from 'fastify';

import type { ServerConfig } from './config.js';
import { registerErrorHandler } from './errors.js';
import { createDefaultRegistry } from './handlers.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerWorkflowRoutes } from './routes/workflows.js';

export const VERSION = '0.1.0';

export interface BuildAppOptions {
  config: ServerConfig;
  /** Override storage; defaults to SQLite (or memory for `:memory:`). */
  store?: RunStore;
  /** Override the handler set the embedded worker can execute. */
  registry?: HandlerRegistry;
  /** Workflows to register at boot. */
  workflows?: WorkflowDefinition[];
}

export interface App {
  server: FastifyInstance;
  engine: WorkflowEngine;
  store: RunStore;
  registry: HandlerRegistry;
  worker: Worker | null;
  /** Stop the worker, close the server, and release the store. */
  shutdown(): Promise<void>;
}

/**
 * Compose the application graph.
 *
 * Everything is wired explicitly and returned, so tests can drive the engine
 * and the worker directly while exercising the very same HTTP surface.
 */
export async function buildApp(options: BuildAppOptions): Promise<App> {
  const { config } = options;
  const store = options.store ?? createStore(config.databaseUrl);
  const logger = createJsonLogger(config.logLevel, { service: 'flowforge' });
  const engine = new WorkflowEngine({ store, logger, leaseMs: config.leaseMs });
  const registry = options.registry ?? createDefaultRegistry();

  for (const definition of options.workflows ?? []) {
    engine.register(definition);
  }

  const server = Fastify({
    // Request logs follow the configured level; set LOG_LEVEL=warn to silence them.
    logger: { level: config.logLevel },
    bodyLimit: 2 * 1024 * 1024,
  });

  await server.register(cors, {
    origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(','),
  });
  registerErrorHandler(server);

  const startedAt = Date.now();
  await registerSystemRoutes(server, { engine, version: VERSION, startedAt });
  await registerWorkflowRoutes(server, { engine });
  await registerRunRoutes(server, { engine, maxPageSize: config.maxPageSize });

  let worker: Worker | null = null;
  if (config.embeddedWorker) {
    worker = new Worker({
      engine,
      registry,
      logger,
      concurrency: config.workerConcurrency,
      pollIntervalMs: config.pollIntervalMs,
      leaseMs: config.leaseMs,
    });
    worker.start();
  }

  let closed = false;
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await worker?.stop();
    await server.close();
    await store.close();
  };

  return { server, engine, store, registry, worker, shutdown };
}

function createStore(databaseUrl: string): RunStore {
  return databaseUrl === 'memory' ? new MemoryRunStore() : new SqliteRunStore(databaseUrl);
}
