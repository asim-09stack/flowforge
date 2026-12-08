# FlowForge

**A distributed workflow orchestration engine — DAG scheduling, durable
event-sourced run state, lease-based workers, and a live dashboard.**

[![CI](https://github.com/asim-09stack/flowforge/actions/workflows/ci.yml/badge.svg)](https://github.com/asim-09stack/flowforge/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6)
![Node](https://img.shields.io/badge/Node-%E2%89%A520.10-5fa04e)
![Tests](https://img.shields.io/badge/tests-210%20passing-37d399)
![License](https://img.shields.io/badge/license-MIT-blue)

FlowForge runs directed acyclic graphs of tasks across a pool of workers. It
handles the parts that make orchestration genuinely hard: retrying only what
should be retried, surviving a worker that dies mid-task, refusing writes from
a process that no longer owns the work, and reconstructing exactly what
happened after the fact.

![FlowForge dashboard following a live run](docs/screenshots/dashboard-live-run.png)

---

## Contents

- [Why this exists](#why-this-exists)
- [Feature overview](#feature-overview)
- [Quick start](#quick-start)
- [Defining a workflow](#defining-a-workflow)
- [How it works](#how-it-works)
- [Project layout](#project-layout)
- [Tech stack](#tech-stack)
- [Testing](#testing)
- [Deployment](#deployment)
- [Documentation](#documentation)

---

## Why this exists

A task queue runs jobs. An orchestrator has to answer harder questions:

- A task fails. Was it a transient outage, or will it fail identically forever?
- A worker vanishes mid-task. Who notices, and when is it safe to retry?
- That worker was not dead, only slow, and now reports success for work that
  has already been re-run. Which result wins?
- A task is deliberately allowed to fail. Does the run fail with it?
- Two hours later, someone asks why stage 4 was skipped. Can you prove it?

FlowForge answers each of these with an explicit, tested mechanism rather than
a convention — see [failure modes](#failure-modes).

---

## Feature overview

**Graph correctness, before anything runs**

- Cycle detection reporting the concrete cycle, not just "invalid"
- Every validation issue reported at once, not just the first
- Topological ordering with stable tie-breaking, dependency levels, critical
  path length
- Data references (`${{ tasks.x.output.y }}`) checked against declared
  dependencies at registration time

**Execution semantics**

- Exponential backoff with `none` / `equal` / `full` jitter, capped before
  jitter so the delay never exceeds the ceiling
- `NonRetryableError` to distinguish a 4xx from a 503
- Per-attempt timeouts that abort the handler through an `AbortSignal`
- `continueOnFailure` for non-critical tasks: the run survives, dependents skip
- Per-workflow concurrency caps enforced atomically at dispatch

**Distribution**

- Lease-based dispatch: workers are stateless and interchangeable
- Heartbeats extend leases; expired leases are reclaimed and retried
- Attempt identity checks reject late writes from reclaimed attempts
- Idempotency keys make submission safe to retry

**Operability**

- Event-sourced run state — the log _is_ the truth, state is its fold
- Resumable SSE stream: reconnect with `afterSeq` and miss nothing
- Live dashboard with the task graph, per-attempt detail, and the event log
- CLI for validating, running locally, submitting and following runs
- Structured JSON logs, graceful shutdown, health endpoint

---

## Quick start

```bash
git clone https://github.com/asim-09stack/flowforge.git
cd flowforge
pnpm install
pnpm test
```

### Run the demo workflows with no server at all

```bash
pnpm demo
```

Executes the bundled examples in-process and prints each transition:

```
▶ configure attempt 1
✓ configure
▶ fetchPage1 attempt 1
▶ fetchPage2 attempt 1
▶ fetchPage3 attempt 1
✓ fetchPage1
✓ fetchPage2
✗ fetchPage3 Simulated transient failure on attempt 1
↻ fetchPage3 retrying in 0.2s
▶ fetchPage3 attempt 2
✓ fetchPage3
```

### Validate a definition before shipping it

```bash
pnpm flowforge validate examples/etl-pipeline.json
```

```
✓ orders.nightly-etl is valid
property           value
─────────────────  ─────────
tasks              7
stages             5
max parallelism    3
concurrency limit  4
roots              configure
stage 1  configure
stage 2  fetchPage1, fetchPage2, fetchPage3
stage 3  merge
stage 4  publish
stage 5  notify
```

An invalid graph exits non-zero and explains itself:

```
✗ broken.cycle is invalid
  • dependency cycle detected: build -> test -> build
  • task "deploy" depends on unknown task "ghost"
```

### Run the API and dashboard

```bash
pnpm dev:server      # http://localhost:8080
pnpm dev:dashboard   # http://localhost:5173
```

```bash
curl -X POST localhost:8080/api/runs \
  -H 'content-type: application/json' \
  -d '{"workflow":"demo.fan-out"}'
```

---

## Defining a workflow

A workflow is plain JSON — no DSL, no decorators:

```json
{
  "name": "orders.nightly-etl",
  "description": "Fetch pages in parallel, merge, then publish.",
  "concurrency": 4,
  "tasks": [
    { "id": "configure", "handler": "util.echo", "input": { "region": "${{ run.input.region }}" } },

    {
      "id": "fetchPage1",
      "handler": "http.get",
      "dependsOn": ["configure"],
      "input": { "url": "https://example.com/orders?page=1" },
      "retry": { "maxAttempts": 3, "initialDelayMs": 250, "jitter": "equal" }
    },

    {
      "id": "fetchPage2",
      "handler": "http.get",
      "dependsOn": ["configure"],
      "input": { "url": "https://example.com/orders?page=2" }
    },

    {
      "id": "merge",
      "handler": "util.sum",
      "dependsOn": ["fetchPage1", "fetchPage2"],
      "input": {
        "values": ["${{ tasks.fetchPage1.output.bytes }}", "${{ tasks.fetchPage2.output.bytes }}"]
      },
      "timeoutMs": 5000
    },

    {
      "id": "notify",
      "handler": "util.fail",
      "dependsOn": ["merge"],
      "continueOnFailure": true,
      "input": { "message": "webhook unreachable", "retryable": false }
    }
  ]
}
```

`fetchPage1` and `fetchPage2` run in parallel because they share one
dependency. `merge` waits for both and consumes their outputs. `notify` is
allowed to fail without failing the run.

Handlers are ordinary functions:

```ts
import { HandlerRegistry, NonRetryableError } from '@flowforge/core';

const registry = new HandlerRegistry().registerAll({
  'orders.fetch': async (ctx) => {
    const { page } = ctx.input as { page: number };
    const response = await fetch(`https://api.example.com/orders?page=${page}`, {
      signal: ctx.signal, // aborted on timeout or shutdown
    });
    if (response.status === 422) {
      throw new NonRetryableError('schema rejected by upstream'); // never retried
    }
    if (!response.ok) {
      throw new Error(`upstream ${response.status}`); // retried with backoff
    }
    return await response.json();
  },
});
```

### Failure modes

A run where a payment step exhausts its retries — the two dependent stages skip
with the reason recorded, while the independent branch still completes:

![A failed run with a cascading skip](docs/screenshots/run-failure-cascade.png)

| Failure                     | What FlowForge does                         |
| --------------------------- | ------------------------------------------- |
| Transient handler error     | retries with exponential backoff and jitter |
| `NonRetryableError`         | fails immediately, no retry                 |
| Handler hangs               | per-attempt timeout, `AbortSignal` fired    |
| Worker crashes mid-task     | lease expires, task reclaimed and retried   |
| Zombie worker reports late  | rejected as `stale`, fresh result preserved |
| Duplicate submission        | idempotency key returns the original run    |
| Upstream task fails         | dependents skipped, cascading transitively  |
| Non-critical task fails     | `continueOnFailure` keeps the run alive     |
| Client reconnects to stream | backlog replayed from `afterSeq`            |

---

## How it works

```
            submit / query                       lease / report
   client ───────────────▶  WorkflowEngine  ◀──────────────────  Worker(s)
                                 │                                  │
                      append     │  read                            │ execute
                                 ▼                                  ▼
                            RunStore (SQLite │ memory)        HandlerRegistry
```

**Run state is derived, never stored.** The engine only ever appends events;
state is their left fold:

```
state = events.reduce(applyEvent, initialState(graph))
```

Replaying a run after a crash is therefore the ordinary read path, the
dashboard applies the same transitions the engine does, and every decision —
which worker took which attempt, why a retry was scheduled — is on the record.

**Scheduling is a pure function.** `planAdvance(graph, state)` returns the
events to append and touches no I/O, so the rules are tested directly instead
of through timing:

- a task becomes ready when every dependency has succeeded
- a task is skipped as soon as any dependency terminates without success, and
  the skip cascades transitively
- a run completes when every task is terminal, failing only if a task failed
  without `continueOnFailure`

**Dispatch is lease-based.** Workers do not receive assignments; they claim
them. The candidate select, the per-run in-flight count, and the conditional
update all happen inside one transaction, so two workers polling at the same
instant can never get the same attempt. A worker that stops heartbeating has
its lease reclaimed — and because every report carries `(runId, taskId,
attempt)` and is accepted only for the attempt currently running, the original
worker coming back to life cannot overwrite the replacement's result.

**Time is injected.** Everything that reads a clock takes one as a dependency,
so backoff, timeouts and lease expiry are tested by advancing a `ManualClock`
rather than by sleeping. The suite runs in about three seconds.

Full detail in [docs/architecture.md](docs/architecture.md).

---

## Project layout

```
flowforge/
├── packages/
│   ├── core/              # engine — no I/O beyond the store
│   │   ├── src/
│   │   │   ├── dag.ts            # validation, cycles, topology, levels
│   │   │   ├── scheduler.ts      # pure next-state planner
│   │   │   ├── events.ts         # event types + reducer
│   │   │   ├── engine.ts         # orchestration, the only event writer
│   │   │   ├── worker.ts         # leasing, timeouts, heartbeats
│   │   │   ├── retry.ts          # backoff + jitter
│   │   │   ├── expr.ts           # ${{ ... }} resolution
│   │   │   ├── clock.ts          # injectable time
│   │   │   └── store/            # RunStore: memory + SQLite
│   │   └── tests/                # 160 tests
│   ├── server/            # Fastify API, Zod validation, SSE
│   │   └── tests/                # 31 tests, incl. real-socket SSE
│   ├── cli/               # validate / run / demo / submit / watch
│   │   └── tests/                # 19 tests
│   └── dashboard/         # React + Vite operational UI
├── examples/              # workflow definitions, valid and invalid
├── docs/                  # architecture, API reference, screenshots
└── .github/workflows/     # CI
```

---

## Tech stack

| Area       | Choice                                              | Why                                                  |
| ---------- | --------------------------------------------------- | ---------------------------------------------------- |
| Language   | TypeScript 5.7, strict + `noUncheckedIndexedAccess` | the state machine is where types earn their keep     |
| Runtime    | Node 20+, ESM                                       | native `fetch`, `AbortSignal`, web streams           |
| Monorepo   | pnpm workspaces, TS project references              | enforced package boundaries, incremental builds      |
| API        | Fastify 5                                           | fast, typed, first-class `reply.hijack()` for SSE    |
| Validation | Zod                                                 | one schema for parsing and types, strict object mode |
| Storage    | better-sqlite3 (WAL)                                | synchronous transactions make atomic claims simple   |
| UI         | React 18 + Vite                                     | no component library — the CSS is hand-written       |
| Tests      | Vitest + v8 coverage                                | fast, ESM-native, built-in coverage thresholds       |

No Redis, no broker, no cloud dependency: `pnpm install && pnpm test` works
offline on a laptop.

---

## Testing

```bash
pnpm test              # 210 tests
pnpm coverage          # thresholds enforced in CI
pnpm typecheck
pnpm lint
```

```
 ✓ packages/core/tests/dag.test.ts        (15 tests)
 ✓ packages/core/tests/retry.test.ts      (14 tests)
 ✓ packages/core/tests/expr.test.ts       (19 tests)
 ✓ packages/core/tests/events.test.ts     (14 tests)
 ✓ packages/core/tests/scheduler.test.ts  (13 tests)
 ✓ packages/core/tests/store.test.ts      (53 tests)
 ✓ packages/core/tests/engine.test.ts     (32 tests)
 ✓ packages/server/tests/api.test.ts      (23 tests)
 ✓ packages/server/tests/stream.test.ts   ( 3 tests)
 ✓ packages/server/tests/config.test.ts   ( 5 tests)
 ✓ packages/cli/tests/cli.test.ts         (19 tests)

 Test Files  11 passed (11)
      Tests  210 passed (210)
```

Three things the suite does deliberately:

- **One contract, two stores.** `store.test.ts` runs the same 26 assertions
  against `MemoryRunStore` and `SqliteRunStore`, which is what makes them
  substitutable rather than merely similar.
- **Crash scenarios, not just happy paths.** Lease expiry, reclamation, and a
  zombie worker reporting success for a superseded attempt are explicit tests.
- **No sleeping.** Backoff and timeout tests advance a `ManualClock`, so they
  are deterministic and finish in milliseconds.

Coverage of the engine core sits at ~95% of statements, with thresholds
enforced in CI rather than merely reported.

---

## Deployment

```bash
docker compose up --build        # API + dashboard on :8080 and :5173
```

Or build the image directly:

```bash
docker build -t flowforge .
docker run -p 8080:8080 -v "$PWD/data:/app/data" flowforge
```

To separate the control plane from execution, run the API with
`EMBEDDED_WORKER=` and start workers as their own processes against the same
database — leases make horizontal scaling a matter of adding processes.

---

## Documentation

- [Architecture](docs/architecture.md) — layering, event sourcing, leases, retry maths
- [HTTP API](docs/api.md) — endpoints, SSE protocol, configuration
- [Example workflows](examples/) — a valid pipeline and a deliberately broken one

---

## License

MIT — see [LICENSE](LICENSE).
