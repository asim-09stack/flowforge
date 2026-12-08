import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';

import type { WorkflowDefinition } from '@flowforge/core';

/**
 * Load a workflow definition from a JSON file.
 *
 * Kept as its own module so the parse/validate boundary is testable without
 * involving the command layer.
 */
export async function loadWorkflowFile(path: string): Promise<WorkflowDefinition> {
  if (!['.json'].includes(extname(path).toLowerCase())) {
    throw new Error(`Unsupported workflow file "${path}": expected a .json file`);
  }

  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    throw new Error(
      `Cannot read workflow file "${path}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Workflow file "${path}" is not valid JSON: ${(error as Error).message}`);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Workflow file "${path}" must contain a JSON object`);
  }
  return parsed as WorkflowDefinition;
}
