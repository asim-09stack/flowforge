import type { RetryPolicy, TaskFailure } from './types.js';

/** Injectable randomness keeps jittered backoff reproducible under test. */
export type Random = () => number;

export const defaultRandom: Random = Math.random;

/**
 * Delay before attempt `nextAttempt` (1-based: the delay before attempt 2 is
 * computed with `nextAttempt = 2`).
 *
 * Exponential growth is capped at `maxDelayMs` *before* jitter is applied, so
 * the returned delay never exceeds the cap.
 */
export function backoffDelay(
  policy: RetryPolicy,
  nextAttempt: number,
  random: Random = defaultRandom,
): number {
  if (nextAttempt <= 1) return 0;
  const exponent = nextAttempt - 2;
  const raw = policy.initialDelayMs * Math.pow(policy.multiplier, exponent);
  const capped = Math.min(raw, policy.maxDelayMs);

  switch (policy.jitter) {
    case 'none':
      return Math.round(capped);
    case 'equal':
      // Half fixed, half random: spreads retries without collapsing to zero.
      return Math.round(capped / 2 + (capped / 2) * random());
    case 'full':
      return Math.round(capped * random());
  }
}

/**
 * Retry decision for a failed attempt.
 *
 * A task is retried when the failure is retryable *and* attempts remain.
 */
export function shouldRetry(
  policy: RetryPolicy,
  attemptsUsed: number,
  failure: TaskFailure,
): boolean {
  if (!failure.retryable) return false;
  return attemptsUsed < policy.maxAttempts;
}

/** Total worst-case delay across all retries, ignoring jitter. Useful for docs and alerting. */
export function worstCaseBackoff(policy: RetryPolicy): number {
  let total = 0;
  for (let attempt = 2; attempt <= policy.maxAttempts; attempt += 1) {
    total += backoffDelay({ ...policy, jitter: 'none' }, attempt);
  }
  return total;
}
