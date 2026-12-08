import { HandlerRegistry, NonRetryableError, type JsonValue } from '@flowforge/core';

/**
 * Handlers bundled with the server.
 *
 * They are deliberately generic: `http.get` covers the common real case, the
 * `util.*` family exists so that a workflow can be demonstrated — including
 * retries, timeouts and cascading skips — without any external dependency.
 */

function asObject(input: JsonValue): Record<string, JsonValue> {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, JsonValue>)
    : {};
}

function requireNumber(input: JsonValue, key: string, fallback?: number): number {
  const value = asObject(input)[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (fallback !== undefined) return fallback;
  throw new NonRetryableError(`Expected numeric input "${key}"`, 'INVALID_INPUT');
}

export function createDefaultRegistry(): HandlerRegistry {
  return new HandlerRegistry().registerAll({
    /** Return the input unchanged; useful as a graph placeholder. */
    'util.echo': (ctx) => ctx.input,

    /** Wait for `ms`, aborting early if the attempt is cancelled. */
    'util.sleep': async (ctx) => {
      const ms = requireNumber(ctx.input, 'ms', 100);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        ctx.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      });
      return { sleptMs: ms };
    },

    /** Sum `values`, demonstrating how a fan-in task consumes upstream output. */
    'util.sum': (ctx) => {
      const values = asObject(ctx.input).values;
      if (!Array.isArray(values)) {
        throw new NonRetryableError('Expected input.values to be an array', 'INVALID_INPUT');
      }
      const numbers = values.map((value) => {
        if (typeof value !== 'number') {
          throw new NonRetryableError(
            `Expected numeric array element, got ${typeof value}`,
            'INVALID_INPUT',
          );
        }
        return value;
      });
      return { sum: numbers.reduce((total, value) => total + value, 0), count: numbers.length };
    },

    /**
     * Fail until `succeedOnAttempt` is reached. Lets a demo show backoff and
     * recovery deterministically rather than relying on chance.
     */
    'util.flaky': (ctx) => {
      const succeedOnAttempt = requireNumber(ctx.input, 'succeedOnAttempt', 2);
      if (ctx.attempt < succeedOnAttempt) {
        throw new Error(`Simulated transient failure on attempt ${ctx.attempt}`);
      }
      return { attempt: ctx.attempt, recovered: true };
    },

    /** Always fail. `retryable: false` exercises the non-retryable path. */
    'util.fail': (ctx) => {
      const { message, retryable } = asObject(ctx.input);
      const text = typeof message === 'string' ? message : 'Simulated failure';
      if (retryable === false) throw new NonRetryableError(text, 'SIMULATED');
      throw new Error(text);
    },

    /** Fetch a URL and return status, headers and a truncated body. */
    'http.get': async (ctx) => {
      const { url } = asObject(ctx.input);
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
        throw new NonRetryableError('Expected input.url to be an http(s) URL', 'INVALID_INPUT');
      }
      const maxBytes = requireNumber(ctx.input, 'maxBytes', 64 * 1024);
      const response = await fetch(url, { signal: ctx.signal, redirect: 'follow' });
      const body = (await response.text()).slice(0, maxBytes);

      // 4xx responses will not change on retry; 5xx and network errors will.
      if (response.status >= 400 && response.status < 500) {
        throw new NonRetryableError(
          `GET ${url} responded ${response.status}`,
          `HTTP_${response.status}`,
        );
      }
      if (!response.ok) {
        throw new Error(`GET ${url} responded ${response.status}`);
      }
      return {
        status: response.status,
        contentType: response.headers.get('content-type') ?? null,
        bytes: body.length,
        body,
      };
    },
  });
}
