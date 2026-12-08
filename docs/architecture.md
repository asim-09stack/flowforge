# Architecture

FlowForge separates three concerns that are usually tangled together in
workflow engines: **what the graph means**, **what should happen next**, and
**who runs the work**. Each lives in its own layer with an explicit boundary,
which is what makes the scheduling rules unit-testable and the workers
disposable.

```
            submit / query                       lease / report
   client ───────────────▶  WorkflowEngine  ◀──────────────────  Worker(s)
                                 │                                  │
                      append     │  read                            │ execute
                                 ▼                                  ▼
                            RunStore (SQLite │ memory)        HandlerRegistry
                         ┌──────────┬──────────────┐
                         │  runs    │  run_events  │  task_queue
                         └──────────┴──────────────┘
```

## Layers

| Layer         | Module         | Responsibility                                         | I/O             |
| ------------- | -------------- | ------------------------------------------------------ | --------------- |
| Graph         | `dag.ts`       | Validation, cycle detection, topological order, levels | none            |
| Planning      | `scheduler.ts` | Decide the next transitions from current state         | none            |
| State         | `events.ts`    | Fold an event log into `RunState`                      | none            |
| Orchestration | `engine.ts`    | Persist events, enqueue work, enforce attempt identity | via `RunStore`  |
| Execution     | `worker.ts`    | Lease, run, time out, heartbeat, report                | via engine      |
| Storage       | `store/`       | Durable runs, event log, dispatch queue                | SQLite / memory |

The first three layers are pure functions and classes with no clock, no
database and no network. `ManualClock` is injected everywhere time is read, so
retry backoff and lease expiry are tested by advancing time rather than by
sleeping.

## Run state is derived, never stored

The engine never writes a task's status directly. It appends events, and state
is the left fold of those events:

```
state = events.reduce(applyEvent, initialState(graph))
```

This has three practical consequences:

1. **Crash recovery is free.** A process that dies mid-run leaves a complete
   event log; the next read replays it.
2. **The dashboard and the engine agree by construction.** The SSE stream ships
   the same events the engine folds, and the browser applies the same
   transitions — so there is no second source of truth to drift.
3. **Every state change is auditable.** `GET /api/runs/:id/events` is the
   full history: which worker took which attempt, why a retry was scheduled,
   what the backoff was.

Sequence numbers are gap-free per run and assigned inside the same transaction
as the insert, so a client that has seen `seq = N` can resume from exactly
there.

## Scheduling rules

`planAdvance` is a pure function of `(graph, state)` and returns the events to
append. The rules are small enough to state in full:

- a task becomes **ready** when every dependency has **succeeded**
- a task is **skipped** as soon as any dependency reaches a non-success
  terminal state, and the skip cascades transitively in the same pass
- a run **completes** when every task is terminal; it **fails** if any task
  failed without `continueOnFailure`

Because the planner is pure, the test suite asserts on the plan itself rather
than on timing, and the same function drives both the in-process CLI runner and
the HTTP server.

## Dispatch: leases, not assignments

Workers are stateless and interchangeable. Work is not pushed to a worker; a
worker **leases** it:

1. `claimTasks` atomically marks due rows with a `worker_id` and a
   `lease_expires_at`, honouring the run's concurrency cap.
2. The worker heartbeats to extend the lease while the handler runs.
3. If the lease elapses without a heartbeat, `reclaimExpiredLeases` returns the
   task to the queue as a retryable failure.

The claim is a single transaction containing the candidate select, the
in-flight count per run, and the conditional update, so two workers polling
simultaneously can never receive the same attempt.

### Attempt identity stops zombie writes

A worker whose lease expired may still be alive and may still finish its work.
Every report therefore carries `(runId, taskId, attempt)` and is accepted only
when that exact attempt is currently `running`, optionally matched against the
reporting worker. A late report from a reclaimed attempt is rejected as
`stale` — it never overwrites the result of the attempt that replaced it.

## Retry semantics

Backoff is `initialDelayMs × multiplier^(attempt−2)`, clamped to `maxDelayMs`
**before** jitter is applied, so the delay never exceeds the cap:

| jitter  | delay                          |
| ------- | ------------------------------ |
| `none`  | `capped`                       |
| `equal` | `capped/2 + random × capped/2` |
| `full`  | `random × capped`              |

`full` jitter is the default: it is the strategy that best avoids retry storms
when many tasks fail at the same moment. A handler can opt out of retrying
entirely by throwing `NonRetryableError`, which is how a 4xx HTTP response or a
schema violation is distinguished from a transient outage.

## Data flow between tasks

Task inputs may reference run input and upstream outputs:

```json
{ "values": ["${{ tasks.fetch.output.total }}", "${{ run.input.page }}"] }
```

The resolver is deliberately not an expression evaluator. It supports dotted
paths with array indexing, nothing else — no function calls, no operators, and
property lookups use own-property checks so `constructor` and `__proto__` are
unreachable. Definitions arrive over HTTP, so the surface stays narrow enough
to audit in one sitting.

References are also checked **at registration time**: naming a task that is not
a declared dependency is a validation error, not a runtime surprise halfway
through a run.

## Storage

Both stores implement one `RunStore` interface and are verified by the same
contract suite, so they are genuinely substitutable.

|             | `MemoryRunStore`           | `SqliteRunStore`                     |
| ----------- | -------------------------- | ------------------------------------ |
| Use         | tests, CLI, embedding      | single node, demos, small production |
| Atomicity   | single-threaded event loop | `BEGIN IMMEDIATE` transactions       |
| Concurrency | one process                | several processes via WAL            |

The schema is intentionally portable — three tables, no SQLite-specific types —
so moving to Postgres means swapping the driver and the `claimTasks`
transaction for `SELECT … FOR UPDATE SKIP LOCKED`.

## Failure modes handled

| Failure                     | Mechanism                                           |
| --------------------------- | --------------------------------------------------- |
| Handler throws transiently  | retry with exponential backoff + jitter             |
| Handler throws fatally      | `NonRetryableError`, no retry                       |
| Handler hangs               | per-attempt `timeoutMs`, `AbortSignal` cancellation |
| Worker crashes mid-task     | lease expiry + reclamation                          |
| Zombie worker reports late  | attempt identity check, report rejected as stale    |
| Duplicate submission        | idempotency key returns the original run            |
| Upstream task fails         | dependents skipped, cascading transitively          |
| Non-critical task fails     | `continueOnFailure` keeps the run alive             |
| Client reconnects to stream | SSE backlog replay from `afterSeq`                  |
