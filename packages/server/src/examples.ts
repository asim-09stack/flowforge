import type { WorkflowDefinition } from '@flowforge/core';

/**
 * Workflows registered at boot so a fresh instance is immediately explorable.
 * Each one demonstrates a distinct scheduling behaviour.
 */
export const exampleWorkflows: WorkflowDefinition[] = [
  {
    name: 'demo.fan-out',
    description: 'Fan out to three parallel branches, then fan in and aggregate their results.',
    concurrency: 3,
    tasks: [
      { id: 'seed', handler: 'util.echo', input: { base: 10 } },
      { id: 'branchA', handler: 'util.echo', dependsOn: ['seed'], input: { value: 1 } },
      { id: 'branchB', handler: 'util.echo', dependsOn: ['seed'], input: { value: 2 } },
      { id: 'branchC', handler: 'util.echo', dependsOn: ['seed'], input: { value: 3 } },
      {
        id: 'aggregate',
        handler: 'util.sum',
        dependsOn: ['branchA', 'branchB', 'branchC'],
        input: {
          values: [
            '${{ tasks.branchA.output.value }}',
            '${{ tasks.branchB.output.value }}',
            '${{ tasks.branchC.output.value }}',
          ],
        },
      },
    ],
  },
  {
    name: 'demo.retries',
    description: 'A task that fails twice before succeeding, showing exponential backoff.',
    tasks: [
      {
        id: 'unstable',
        handler: 'util.flaky',
        input: { succeedOnAttempt: 3 },
        retry: { maxAttempts: 4, initialDelayMs: 1_000, multiplier: 2, jitter: 'equal' },
      },
      {
        id: 'report',
        handler: 'util.echo',
        dependsOn: ['unstable'],
        input: { attempts: '${{ tasks.unstable.output.attempt }}' },
      },
    ],
  },
  {
    name: 'demo.partial-failure',
    description: 'A tolerated failure lets the run succeed while its dependents are skipped.',
    tasks: [
      { id: 'prepare', handler: 'util.echo', input: { ready: true } },
      {
        id: 'optional-notify',
        handler: 'util.fail',
        dependsOn: ['prepare'],
        continueOnFailure: true,
        retry: { maxAttempts: 1 },
        input: { message: 'webhook endpoint unavailable', retryable: false },
      },
      { id: 'notify-audit', handler: 'util.echo', dependsOn: ['optional-notify'] },
      { id: 'finalise', handler: 'util.echo', dependsOn: ['prepare'], input: { done: true } },
    ],
  },
];
