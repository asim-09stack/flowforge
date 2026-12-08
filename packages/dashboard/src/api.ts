import type { RunDetail, RunEvent, RunRecord, Stats, WorkflowSummary } from './types';

/** Thrown for any non-2xx response, carrying the server's error code. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });

  if (!response.ok) {
    let code = 'HTTP_ERROR';
    let message = `${response.status} ${response.statusText}`;
    let details: unknown;
    try {
      const body = (await response.json()) as {
        error?: { code: string; message: string; details?: unknown };
      };
      if (body.error) {
        code = body.error.code;
        message = body.error.message;
        details = body.error.details;
      }
    } catch {
      // Non-JSON error body; keep the status line as the message.
    }
    throw new ApiError(message, response.status, code, details);
  }

  return (await response.json()) as T;
}

export const api = {
  stats: () => request<Stats>('/api/stats'),
  workflows: () => request<WorkflowSummary[]>('/api/workflows'),
  runs: (params: { status?: string; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.status) query.set('status', params.status);
    query.set('limit', String(params.limit ?? 25));
    return request<{ runs: RunRecord[] }>(`/api/runs?${query.toString()}`);
  },
  run: (runId: string) => request<RunDetail>(`/api/runs/${runId}`),
  events: (runId: string, afterSeq = 0) =>
    request<{ events: RunEvent[]; lastSeq: number }>(
      `/api/runs/${runId}/events?afterSeq=${afterSeq}`,
    ),
  submit: (body: { workflow: string; input?: unknown; idempotencyKey?: string }) =>
    request<RunRecord>('/api/runs', { method: 'POST', body: JSON.stringify(body) }),
  cancel: (runId: string, reason?: string) =>
    request<{ state: RunDetail['state'] }>(`/api/runs/${runId}/cancel`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    }),
};

/** URL of the live event stream for a run, resumable from `afterSeq`. */
export function streamUrl(runId: string, afterSeq = 0): string {
  return `/api/runs/${runId}/stream?afterSeq=${afterSeq}`;
}
