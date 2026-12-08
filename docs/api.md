# HTTP API

Base URL defaults to `http://localhost:8080`. All request and response bodies
are JSON. Errors share one envelope:

```json
{ "error": { "code": "WORKFLOW_INVALID", "message": "...", "details": ["..."] } }
```

| Status | When                                                      |
| ------ | --------------------------------------------------------- |
| `400`  | payload failed schema validation, or the graph is invalid |
| `404`  | run or workflow does not exist                            |
| `409`  | idempotency key or run id already in use                  |
| `500`  | unexpected server error (details are never leaked)        |

## System

### `GET /health`

```json
{ "status": "ok", "version": "0.1.0", "uptimeSeconds": 42 }
```

### `GET /api/stats`

```json
{
  "workflows": 3,
  "runs": {
    "total": 128,
    "byStatus": { "running": 2, "succeeded": 120, "failed": 6, "cancelled": 0, "queued": 0 }
  }
}
```

## Workflows

### `GET /api/workflows`

Returns the registry with topology metadata (`taskCount`, `criticalPathLength`,
`concurrency`).

### `GET /api/workflows/:name`

Returns the resolved definition plus its topology:

```json
{
  "definition": { "name": "orders.nightly-etl", "version": 1, "tasks": [] },
  "topology": {
    "order": ["configure", "fetchPage1", "merge"],
    "levels": [["configure"], ["fetchPage1", "fetchPage2"], ["merge"]],
    "roots": ["configure"],
    "criticalPathLength": 3
  }
}
```

### `POST /api/workflows`

Registers a definition. Unknown fields are rejected rather than ignored.

```bash
curl -X POST localhost:8080/api/workflows \
  -H 'content-type: application/json' \
  -d @examples/etl-pipeline.json
```

A structurally invalid graph returns `400` with every issue listed:

```json
{
  "error": {
    "code": "WORKFLOW_INVALID",
    "message": "Workflow definition is invalid: task \"b\" depends on unknown task \"ghost\"",
    "details": ["task \"b\" depends on unknown task \"ghost\""]
  }
}
```

## Runs

### `POST /api/runs`

```jsonc
{
  "workflow": "orders.nightly-etl", // registered name, or an inline definition
  "input": { "region": "eu-west-1" },
  "idempotencyKey": "nightly-2025-06-01",
}
```

Returns `201` with the run record. Re-submitting the same `idempotencyKey`
returns the original run instead of creating a second one.

### `GET /api/runs`

Query: `status`, `workflowName`, `limit` (capped at `MAX_PAGE_SIZE`), `offset`.

```json
{ "runs": [], "page": { "limit": 25, "offset": 0, "returned": 25 } }
```

### `GET /api/runs/:runId`

Returns the record, the folded state, per-status counts, and the task levels
used to lay out the graph.

### `GET /api/runs/:runId/events`

The full event log, optionally tailed with `?afterSeq=N`.

### `POST /api/runs/:runId/cancel`

Body is optional: `{ "reason": "superseded by manual export" }`. Clears the
queue and marks every unfinished task `cancelled`. Cancelling a finished run is
a no-op.

### `GET /api/runs/:runId/stream`

Server-sent events for one run. On connect the server replays the backlog from
`?afterSeq=N`, then streams live — a reconnecting client never misses an event.

```
id: 7
event: task.succeeded
data: {"seq":7,"runId":"run_...","at":1717243210123,"payload":{...}}
```

Frames are **named** (`event: <type>`), so a browser client must use
`addEventListener(type, ...)`; `onmessage` only fires for unnamed events. Idle
connections receive a `: keep-alive` comment every 15 seconds.

```js
const source = new EventSource('/api/runs/run_abc/stream?afterSeq=0');
source.addEventListener('task.failed', (e) => console.log(JSON.parse(e.data)));
```

## Configuration

| Variable             | Default             | Meaning                                |
| -------------------- | ------------------- | -------------------------------------- |
| `HOST`               | `0.0.0.0`           | bind address                           |
| `PORT`               | `8080`              | listen port                            |
| `DATABASE_URL`       | `data/flowforge.db` | SQLite path, or `memory`               |
| `LOG_LEVEL`          | `info`              | `debug` \| `info` \| `warn` \| `error` |
| `EMBEDDED_WORKER`    | `true`              | run a worker in the API process        |
| `WORKER_CONCURRENCY` | `4`                 | tasks executed in parallel per worker  |
| `LEASE_MS`           | `30000`             | lease duration handed to workers       |
| `POLL_INTERVAL_MS`   | `250`               | idle delay between polls               |
| `CORS_ORIGIN`        | `*`                 | comma-separated origins                |
| `MAX_PAGE_SIZE`      | `100`               | upper bound on `limit`                 |

Set `EMBEDDED_WORKER=` (empty) to run the API as a pure control plane and scale
workers as separate processes against the same database.
