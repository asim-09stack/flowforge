import { ExpressionError } from './errors.js';
import type { JsonValue } from './types.js';

const EXPRESSION = /\$\{\{\s*([^}]+?)\s*\}\}/g;
const FULL_EXPRESSION = /^\$\{\{\s*([^}]+?)\s*\}\}$/;

export interface ExpressionScope {
  /** The run-level input payload. */
  run: { input: JsonValue };
  /** Outputs of tasks that have already succeeded, keyed by task id. */
  tasks: Record<string, { output: JsonValue }>;
}

/**
 * Resolve `${{ ... }}` references inside a task input payload.
 *
 * Two forms are supported:
 *   - whole-value: `"${{ tasks.fetch.output.rows }}"` yields the referenced
 *     value with its original type (array, object, number, ...)
 *   - interpolated: `"page-${{ run.input.page }}.csv"` yields a string
 *
 * Paths are plain dotted property access with optional `[n]` indexing. There is
 * deliberately no arbitrary code evaluation: definitions arrive over HTTP, so
 * the expression surface stays narrow and auditable.
 */
export function resolveExpressions(
  value: JsonValue | undefined,
  scope: ExpressionScope,
): JsonValue {
  if (value === undefined) return null;
  return walk(value, scope);
}

function walk(value: JsonValue, scope: ExpressionScope): JsonValue {
  if (typeof value === 'string') return resolveString(value, scope);
  if (Array.isArray(value)) return value.map((item) => walk(item, scope));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = walk(item, scope);
    }
    return out;
  }
  return value;
}

function resolveString(value: string, scope: ExpressionScope): JsonValue {
  const whole = FULL_EXPRESSION.exec(value);
  if (whole) {
    return lookup(whole[1]!, scope);
  }
  if (!value.includes('${{')) return value;

  return value.replace(EXPRESSION, (_match, path: string) => {
    const resolved = lookup(path, scope);
    if (resolved === null || resolved === undefined) return '';
    if (typeof resolved === 'object') return JSON.stringify(resolved);
    return String(resolved);
  });
}

/** Tokenise `a.b[0].c` into `['a', 'b', '0', 'c']`. */
export function parsePath(path: string): string[] {
  const segments: string[] = [];
  for (const part of path.trim().split('.')) {
    if (part.length === 0) {
      throw new ExpressionError(`Malformed expression path "${path}"`);
    }
    const match = /^([a-zA-Z_][a-zA-Z0-9_-]*)((?:\[\d+\])*)$/.exec(part);
    if (!match) {
      throw new ExpressionError(`Malformed expression segment "${part}" in "${path}"`);
    }
    segments.push(match[1]!);
    for (const index of match[2]!.matchAll(/\[(\d+)\]/g)) {
      segments.push(index[1]!);
    }
  }
  return segments;
}

function lookup(path: string, scope: ExpressionScope): JsonValue {
  const segments = parsePath(path);
  const root = segments[0];
  if (root !== 'run' && root !== 'tasks') {
    throw new ExpressionError(
      `Expression root must be "run" or "tasks", received "${root}" in "${path}"`,
    );
  }

  let cursor: unknown = scope;
  for (const [depth, segment] of segments.entries()) {
    if (cursor === null || cursor === undefined) {
      throw new ExpressionError(
        `Expression "${path}" could not be resolved: "${segments.slice(0, depth).join('.')}" is ${String(cursor)}`,
      );
    }
    if (Array.isArray(cursor)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) {
        throw new ExpressionError(
          `Expression "${path}" indexes an array with non-numeric "${segment}"`,
        );
      }
      cursor = cursor[index];
      continue;
    }
    if (typeof cursor !== 'object') {
      throw new ExpressionError(`Expression "${path}" traverses into a non-object at "${segment}"`);
    }
    // Own-property check only: inherited members such as `constructor` or
    // `__proto__` must not be reachable from a user-supplied definition.
    if (!Object.prototype.hasOwnProperty.call(cursor, segment)) {
      throw new ExpressionError(`Expression "${path}" references missing key "${segment}"`);
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }

  return (cursor ?? null) as JsonValue;
}

/** Collect every task id an input payload depends on, for static validation. */
export function referencedTaskIds(value: JsonValue | undefined): string[] {
  const found = new Set<string>();
  const visit = (node: JsonValue | undefined): void => {
    if (typeof node === 'string') {
      for (const match of node.matchAll(EXPRESSION)) {
        const segments = parsePath(match[1]!);
        if (segments[0] === 'tasks' && segments[1]) found.add(segments[1]);
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node !== null && typeof node === 'object') {
      Object.values(node).forEach(visit);
    }
  };
  visit(value);
  return [...found];
}
