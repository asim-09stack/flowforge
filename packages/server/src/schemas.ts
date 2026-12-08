import { z } from 'zod';

/**
 * Request validation lives at the edge: anything that reaches the engine has
 * already been shape-checked here, and the engine's own DAG validation then
 * covers the semantic rules.
 */
const jsonValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonValue), z.record(jsonValue)]),
);

export const retryPolicySchema = z
  .object({
    maxAttempts: z.number().int().min(1).max(50).optional(),
    initialDelayMs: z.number().min(0).max(3_600_000).optional(),
    maxDelayMs: z.number().min(0).max(86_400_000).optional(),
    multiplier: z.number().min(1).max(10).optional(),
    jitter: z.enum(['none', 'full', 'equal']).optional(),
  })
  .strict();

export const taskSchema = z
  .object({
    id: z.string().min(1).max(64),
    handler: z.string().min(1).max(128),
    dependsOn: z.array(z.string().min(1)).max(100).optional(),
    input: jsonValue.optional(),
    retry: retryPolicySchema.optional(),
    timeoutMs: z.number().int().positive().max(86_400_000).optional(),
    continueOnFailure: z.boolean().optional(),
  })
  .strict();

export const workflowSchema = z
  .object({
    name: z.string().min(1).max(128),
    version: z.number().int().positive().optional(),
    description: z.string().max(1_000).optional(),
    concurrency: z.number().int().min(1).max(256).optional(),
    tasks: z.array(taskSchema).min(1).max(500),
  })
  .strict();

export const submitRunSchema = z
  .object({
    workflow: z.union([z.string().min(1).max(128), workflowSchema]),
    input: jsonValue.optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict();

export const listRunsQuerySchema = z
  .object({
    status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']).optional(),
    workflowName: z.string().min(1).max(128).optional(),
    limit: z.coerce.number().int().min(1).optional(),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const eventsQuerySchema = z
  .object({
    afterSeq: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const cancelRunSchema = z
  .object({
    reason: z.string().min(1).max(500).optional(),
  })
  .strict()
  .optional();

export type SubmitRunBody = z.infer<typeof submitRunSchema>;
export type ListRunsQuery = z.infer<typeof listRunsQuerySchema>;
