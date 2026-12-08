import { describe, expect, it } from 'vitest';

import {
  DEFAULT_RETRY_POLICY,
  backoffDelay,
  shouldRetry,
  worstCaseBackoff,
  type RetryPolicy,
  type TaskFailure,
} from '../src/index.js';

const policy: RetryPolicy = {
  maxAttempts: 5,
  initialDelayMs: 100,
  maxDelayMs: 1_000,
  multiplier: 2,
  jitter: 'none',
};

const retryable: TaskFailure = { message: 'boom', retryable: true };
const fatal: TaskFailure = { message: 'bad input', retryable: false };

describe('backoffDelay', () => {
  it('returns zero before the first attempt', () => {
    expect(backoffDelay(policy, 1)).toBe(0);
    expect(backoffDelay(policy, 0)).toBe(0);
  });

  it('grows geometrically without jitter', () => {
    expect([2, 3, 4, 5].map((attempt) => backoffDelay(policy, attempt))).toEqual([
      100, 200, 400, 800,
    ]);
  });

  it('caps growth at maxDelayMs', () => {
    expect(backoffDelay(policy, 9)).toBe(1_000);
    expect(backoffDelay(policy, 40)).toBe(1_000);
  });

  it('keeps full jitter inside [0, cappedDelay]', () => {
    const samples = [0, 0.25, 0.5, 0.999, 1];
    for (const sample of samples) {
      const delay = backoffDelay({ ...policy, jitter: 'full' }, 3, () => sample);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(200);
    }
    expect(backoffDelay({ ...policy, jitter: 'full' }, 3, () => 0)).toBe(0);
  });

  it('keeps equal jitter inside [half, full] of the capped delay', () => {
    const half = backoffDelay({ ...policy, jitter: 'equal' }, 3, () => 0);
    const full = backoffDelay({ ...policy, jitter: 'equal' }, 3, () => 1);
    expect(half).toBe(100);
    expect(full).toBe(200);
  });

  it('never exceeds the cap even with jitter at its maximum', () => {
    const delay = backoffDelay({ ...policy, jitter: 'full' }, 30, () => 1);
    expect(delay).toBe(1_000);
  });

  it('respects a multiplier of exactly 1 (constant backoff)', () => {
    const constant = { ...policy, multiplier: 1 };
    expect([2, 3, 4].map((attempt) => backoffDelay(constant, attempt))).toEqual([100, 100, 100]);
  });
});

describe('shouldRetry', () => {
  it('retries a retryable failure while attempts remain', () => {
    expect(shouldRetry(policy, 1, retryable)).toBe(true);
    expect(shouldRetry(policy, 4, retryable)).toBe(true);
  });

  it('stops once maxAttempts is exhausted', () => {
    expect(shouldRetry(policy, 5, retryable)).toBe(false);
    expect(shouldRetry(policy, 6, retryable)).toBe(false);
  });

  it('never retries a non-retryable failure', () => {
    expect(shouldRetry(policy, 1, fatal)).toBe(false);
  });

  it('treats maxAttempts of 1 as retries disabled', () => {
    expect(shouldRetry({ ...policy, maxAttempts: 1 }, 1, retryable)).toBe(false);
  });
});

describe('worstCaseBackoff', () => {
  it('sums the un-jittered delays of every retry', () => {
    expect(worstCaseBackoff(policy)).toBe(100 + 200 + 400 + 800);
  });

  it('is zero when retries are disabled', () => {
    expect(worstCaseBackoff({ ...policy, maxAttempts: 1 })).toBe(0);
  });

  it('accounts for the delay cap', () => {
    expect(worstCaseBackoff({ ...DEFAULT_RETRY_POLICY, maxAttempts: 3 })).toBe(500 + 1_000);
  });
});
