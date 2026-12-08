#!/usr/bin/env node
import { Command } from 'commander';
import pc from 'picocolors';

import {
  demoCommand,
  runCommand,
  submitCommand,
  validateCommand,
  watchCommand,
} from './commands.js';
import { loadWorkflowFile } from './workflow-file.js';

const DEFAULT_API = process.env.FLOWFORGE_API ?? 'http://localhost:8080';

function parseJsonOption(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`--input must be valid JSON (received: ${value})`);
  }
}

const program = new Command();

program
  .name('flowforge')
  .description('Author, validate and execute FlowForge workflows')
  .version('0.1.0')
  .showHelpAfterError();

program
  .command('validate')
  .description('validate a workflow definition file and print its structure')
  .argument('<file>', 'path to a workflow .json file')
  .action(async (file: string) => {
    process.exitCode = await validateCommand(file);
  });

program
  .command('run')
  .description('execute a workflow locally with an in-process engine and worker')
  .argument('<file>', 'path to a workflow .json file')
  .option('-i, --input <json>', 'run input as a JSON string', parseJsonOption)
  .action(async (file: string, options: { input?: unknown }) => {
    const definition = await loadWorkflowFile(file);
    const { exitCode } = await runCommand(definition, {
      ...(options.input !== undefined ? { input: options.input } : {}),
    });
    process.exitCode = exitCode;
  });

program
  .command('demo')
  .description('execute the bundled example workflows')
  .action(async () => {
    process.exitCode = await demoCommand();
  });

program
  .command('submit')
  .description('submit a workflow to a running FlowForge API')
  .argument('<workflow>', 'registered workflow name, or a path to a .json definition')
  .option('-a, --api <url>', 'API base URL', DEFAULT_API)
  .option('-i, --input <json>', 'run input as a JSON string', parseJsonOption)
  .option('-k, --idempotency-key <key>', 'return the existing run if this key was already used')
  .action(
    async (
      workflow: string,
      options: { api: string; input?: unknown; idempotencyKey?: string },
    ) => {
      const definition = workflow.endsWith('.json') ? await loadWorkflowFile(workflow) : workflow;
      process.exitCode = await submitCommand(options.api, {
        workflow: definition,
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      });
    },
  );

program
  .command('watch')
  .description('follow a run’s event stream until it finishes')
  .argument('<runId>', 'run identifier')
  .option('-a, --api <url>', 'API base URL', DEFAULT_API)
  .action(async (runId: string, options: { api: string }) => {
    process.exitCode = await watchCommand(options.api, runId);
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  process.stderr.write(`${pc.red(error instanceof Error ? error.message : String(error))}\n`);
  process.exitCode = 1;
});
