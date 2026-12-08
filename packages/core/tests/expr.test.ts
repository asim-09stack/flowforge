import { describe, expect, it } from 'vitest';

import { ExpressionError, parsePath, referencedTaskIds, resolveExpressions } from '../src/index.js';
import type { ExpressionScope } from '../src/expr.js';

const scope: ExpressionScope = {
  run: { input: { page: 3, tags: ['a', 'b'], nested: { flag: true } } },
  tasks: {
    fetch: { output: { rows: [{ id: 1 }, { id: 2 }], total: 2 } },
    empty: { output: null },
  },
};

describe('parsePath', () => {
  it('splits dotted paths', () => {
    expect(parsePath('run.input.page')).toEqual(['run', 'input', 'page']);
  });

  it('expands array indices into segments', () => {
    expect(parsePath('tasks.fetch.output.rows[1].id')).toEqual([
      'tasks',
      'fetch',
      'output',
      'rows',
      '1',
      'id',
    ]);
  });

  it('rejects malformed segments', () => {
    expect(() => parsePath('run..page')).toThrow(ExpressionError);
    expect(() => parsePath('run.9bad')).toThrow(ExpressionError);
    expect(() => parsePath('run.page[x]')).toThrow(ExpressionError);
  });
});

describe('resolveExpressions', () => {
  it('returns null for an absent payload', () => {
    expect(resolveExpressions(undefined, scope)).toBeNull();
  });

  it('passes through values with no expressions', () => {
    expect(resolveExpressions({ a: 1, b: ['x', null, false] }, scope)).toEqual({
      a: 1,
      b: ['x', null, false],
    });
  });

  it('preserves the referenced type for whole-value expressions', () => {
    expect(resolveExpressions('${{ tasks.fetch.output.rows }}', scope)).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
    expect(resolveExpressions('${{ run.input.page }}', scope)).toBe(3);
    expect(resolveExpressions('${{ run.input.nested.flag }}', scope)).toBe(true);
    expect(resolveExpressions('${{ tasks.empty.output }}', scope)).toBeNull();
  });

  it('stringifies interpolated expressions', () => {
    expect(resolveExpressions('page-${{ run.input.page }}.csv', scope)).toBe('page-3.csv');
    expect(resolveExpressions('${{ run.input.page }}/${{ tasks.fetch.output.total }}', scope)).toBe(
      '3/2',
    );
  });

  it('json-encodes objects used inside interpolation', () => {
    expect(resolveExpressions('rows=${{ tasks.fetch.output.rows }}', scope)).toBe(
      'rows=[{"id":1},{"id":2}]',
    );
  });

  it('renders null and undefined lookups as an empty string when interpolated', () => {
    expect(resolveExpressions('v=${{ tasks.empty.output }}', scope)).toBe('v=');
  });

  it('resolves inside nested objects and arrays', () => {
    expect(
      resolveExpressions(
        { ids: ['${{ tasks.fetch.output.rows[0].id }}'], meta: { page: '${{ run.input.page }}' } },
        scope,
      ),
    ).toEqual({ ids: [1], meta: { page: 3 } });
  });

  it('indexes arrays', () => {
    expect(resolveExpressions('${{ run.input.tags[1] }}', scope)).toBe('b');
  });

  it('rejects roots other than run and tasks', () => {
    expect(() => resolveExpressions('${{ env.SECRET }}', scope)).toThrow(/root must be/);
  });

  it('reports missing keys rather than resolving to undefined', () => {
    expect(() => resolveExpressions('${{ run.input.missing }}', scope)).toThrow(
      /missing key "missing"/,
    );
    expect(() => resolveExpressions('${{ tasks.unknown.output }}', scope)).toThrow(
      /missing key "unknown"/,
    );
  });

  it('reports traversal into a primitive', () => {
    expect(() => resolveExpressions('${{ run.input.page.deeper }}', scope)).toThrow(/non-object/);
  });

  it('reports traversal through null', () => {
    expect(() => resolveExpressions('${{ tasks.empty.output.rows }}', scope)).toThrow(
      /could not be resolved/,
    );
  });

  it('rejects non-numeric array indexing', () => {
    expect(() => resolveExpressions('${{ run.input.tags.first }}', scope)).toThrow(/non-numeric/);
  });

  it('does not evaluate arbitrary code', () => {
    expect(() => resolveExpressions('${{ run.input.constructor }}', scope)).toThrow(
      ExpressionError,
    );
  });
});

describe('referencedTaskIds', () => {
  it('finds every task referenced anywhere in a payload', () => {
    const ids = referencedTaskIds({
      a: '${{ tasks.fetch.output.total }}',
      b: ['${{ tasks.parse.output }}', 'literal'],
      c: { d: 'x-${{ tasks.fetch.output.total }}' },
      e: '${{ run.input.page }}',
    });
    expect(ids.sort()).toEqual(['fetch', 'parse']);
  });

  it('returns an empty list when nothing is referenced', () => {
    expect(referencedTaskIds(undefined)).toEqual([]);
    expect(referencedTaskIds({ a: 1 })).toEqual([]);
  });
});
