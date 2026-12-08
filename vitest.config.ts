import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['packages/core/src/**', 'packages/server/src/**'],
      exclude: ['**/index.ts', '**/types.ts'],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
    },
  },
  resolve: {
    alias: {
      // Tests always run against source, never a stale build artefact.
      '@flowforge/core': new URL('./packages/core/src/index.ts', import.meta.url).pathname,
      '@flowforge/server': new URL('./packages/server/src/index.ts', import.meta.url).pathname,
    },
  },
});
