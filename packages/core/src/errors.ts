/** Error types that carry orchestration semantics. */

/** Base class so callers can distinguish engine errors from handler errors. */
export class FlowForgeError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * A workflow definition failed structural validation.
 *
 * Every issue found is reported at once, and the message embeds them so that
 * the reason is visible wherever the error surfaces (logs, HTTP body, CLI).
 */
export class WorkflowValidationError extends FlowForgeError {
  constructor(
    summary: string,
    readonly issues: string[],
  ) {
    super(issues.length > 0 ? `${summary}: ${issues.join('; ')}` : summary, 'WORKFLOW_INVALID');
  }
}

/** Thrown by a handler to signal that retrying cannot help. */
export class NonRetryableError extends FlowForgeError {
  constructor(message: string, code = 'NON_RETRYABLE') {
    super(message, code);
  }
}

/** A single attempt exceeded its `timeoutMs` budget. */
export class TaskTimeoutError extends FlowForgeError {
  constructor(readonly timeoutMs: number) {
    super(`Task attempt exceeded its ${timeoutMs}ms timeout`, 'TASK_TIMEOUT');
  }
}

/** No handler is registered under the name a task referenced. */
export class HandlerNotFoundError extends NonRetryableError {
  constructor(readonly handler: string) {
    super(`No handler registered under name "${handler}"`, 'HANDLER_NOT_FOUND');
  }
}

/** A `${{ ... }}` expression could not be resolved. */
export class ExpressionError extends NonRetryableError {
  constructor(message: string) {
    super(message, 'EXPRESSION_ERROR');
  }
}

export class RunNotFoundError extends FlowForgeError {
  constructor(readonly runId: string) {
    super(`Run "${runId}" does not exist`, 'RUN_NOT_FOUND');
  }
}

/** Optimistic-concurrency violation when appending to a run's event log. */
export class ConcurrencyError extends FlowForgeError {
  constructor(message: string) {
    super(message, 'CONCURRENCY_CONFLICT');
  }
}
