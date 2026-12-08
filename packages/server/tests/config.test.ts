import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { toErrorResponse } from '../src/errors.js';

describe('loadConfig', () => {
  it('applies defaults when the environment is empty', () => {
    expect(loadConfig({})).toEqual({
      host: '0.0.0.0',
      port: 8080,
      databaseUrl: 'data/flowforge.db',
      logLevel: 'info',
      embeddedWorker: true,
      workerConcurrency: 4,
      leaseMs: 30_000,
      pollIntervalMs: 250,
      corsOrigin: '*',
      maxPageSize: 100,
    });
  });

  it('coerces numeric and boolean environment values', () => {
    const config = loadConfig({ PORT: '3000', WORKER_CONCURRENCY: '16', EMBEDDED_WORKER: '' });
    expect(config.port).toBe(3000);
    expect(config.workerConcurrency).toBe(16);
    expect(config.embeddedWorker).toBe(false);
  });

  it('rejects an out-of-range port with an actionable message', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow(/port/);
    expect(() => loadConfig({ LOG_LEVEL: 'chatty' })).toThrow(/logLevel/);
    expect(() => loadConfig({ LEASE_MS: '10' })).toThrow(/leaseMs/);
  });
});

describe('toErrorResponse', () => {
  it('falls back to a 500 without leaking internals', () => {
    const { status, body } = toErrorResponse(new Error('connection string: secret'));
    expect(status).toBe(500);
    expect(body.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Unexpected server error' });
  });

  it('maps unknown thrown values', () => {
    expect(toErrorResponse('nope').status).toBe(500);
  });
});
