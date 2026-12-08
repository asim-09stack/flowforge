import {
  ConcurrencyError,
  FlowForgeError,
  RunNotFoundError,
  WorkflowValidationError,
} from '@flowforge/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

/** Map a thrown value onto an HTTP status and a stable error body. */
export function toErrorResponse(error: unknown): { status: number; body: ErrorBody } {
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request payload failed validation',
          details: error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      },
    };
  }

  if (error instanceof WorkflowValidationError) {
    return {
      status: 400,
      body: { error: { code: error.code, message: error.message, details: error.issues } },
    };
  }
  if (error instanceof RunNotFoundError) {
    return { status: 404, body: { error: { code: error.code, message: error.message } } };
  }
  if (error instanceof ConcurrencyError) {
    return { status: 409, body: { error: { code: error.code, message: error.message } } };
  }
  if (error instanceof FlowForgeError) {
    return { status: 400, body: { error: { code: error.code, message: error.message } } };
  }

  return {
    status: 500,
    body: { error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' } },
  };
}

/** Install a single error handler so every route reports failures identically. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const { status, body } = toErrorResponse(error);
    if (status >= 500) {
      request.log.error({ err: error }, 'request failed');
    } else {
      request.log.debug({ code: body.error.code }, 'request rejected');
    }
    return reply.status(status).send(body);
  });

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) =>
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: `No route for ${request.method} ${request.url}` },
    } satisfies ErrorBody),
  );
}
