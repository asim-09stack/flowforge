import { z } from 'zod';

/**
 * Configuration is read once, validated, and then passed explicitly. Nothing
 * downstream reaches for `process.env`, which keeps tests hermetic.
 */
const schema = z.object({
  host: z.string().default('0.0.0.0'),
  port: z.coerce.number().int().min(0).max(65_535).default(8080),
  /** `:memory:` keeps everything in-process; any other value is a SQLite file. */
  databaseUrl: z.string().default('data/flowforge.db'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** Run a worker inside the API process. Useful for demos and single-node deploys. */
  embeddedWorker: z.coerce.boolean().default(true),
  workerConcurrency: z.coerce.number().int().min(1).max(256).default(4),
  leaseMs: z.coerce.number().int().min(1_000).default(30_000),
  pollIntervalMs: z.coerce.number().int().min(10).default(250),
  corsOrigin: z.string().default('*'),
  /** Upper bound on `limit` for list endpoints. */
  maxPageSize: z.coerce.number().int().min(1).default(100),
});

export type ServerConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = schema.safeParse({
    host: env.HOST,
    port: env.PORT,
    databaseUrl: env.DATABASE_URL,
    logLevel: env.LOG_LEVEL,
    embeddedWorker: env.EMBEDDED_WORKER,
    workerConcurrency: env.WORKER_CONCURRENCY,
    leaseMs: env.LEASE_MS,
    pollIntervalMs: env.POLL_INTERVAL_MS,
    corsOrigin: env.CORS_ORIGIN,
    maxPageSize: env.MAX_PAGE_SIZE,
  });

  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n  ${issues.join('\n  ')}`);
  }
  return parsed.data;
}
