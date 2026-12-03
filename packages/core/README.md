<!--
Author: Admilson B. F. Cossa
SPDX-License-Identifier: Apache-2.0
-->

# WorkIt

[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20.11-brightgreen)](package.json)
[![Runtime deps](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)](package.json)
[![Verification](https://img.shields.io/badge/verify-green-brightgreen)](#verified-evidence)
[![Article benches](https://img.shields.io/badge/article%20benches-19%2F19-brightgreen)](benchmarks/articles/)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/12807/badge)](https://www.bestpractices.dev/projects/12807)

Structured concurrency for TypeScript systems that need owned async work:
bounded parallelism, cancellation, cleanup, retries, timeouts, budgets,
backpressure, worker offload, and observable task lifecycles.

Native `Promise` is still the right tool for one asynchronous value. WorkIt is
for the next step: a request, batch, agent run, provider race, stream, or
background operation where related async tasks must live, fail, cancel, and
clean up together.

## Install

```sh
npm install @workit/core
```

WorkIt targets Node.js server runtimes today. Browser and edge runtimes resolve
to an explicit unsupported-runtime boundary.

Live examples: <https://workruntime.github.io/workit/>
npm package: <https://www.npmjs.com/package/@workit/core>
Changelog: <https://github.com/WorkRuntime/workit/blob/main/CHANGELOG.md>

For AI agents: [compact API map](https://github.com/WorkRuntime/workit/blob/main/llms.txt) ·
[executable fast path](https://github.com/WorkRuntime/workit/blob/main/llms-full.txt) ·
[integration skill](https://github.com/WorkRuntime/workit/blob/main/SKILL.md).

## Quick Start

```ts
import { work } from "@workit/core";

const output = await work([1, 2, 3])
  .inParallel(2)
  .do(async (value, _ctx) => value * 2);

const doubled = output.results;
```

The context parameter is available when the task needs cancellation, progress,
budgets, or scoped resources. It can be ignored for plain transformations.

> [!IMPORTANT]
> `work().do()` defaults to fail-fast mode. If any item fails, the call throws
> and cancels sibling work. On success it returns `{ mode: "fail", results }`,
> not a bare array. Use `.onError("continue")` or `.onError("collect")` when
> callers need per-item failures in the returned value. `work().do()` buffers
> the source before execution; use `.stream()` for unbounded or very large
> async iterables.

## Why Ownership Matters

Consider this batch helper:

```ts
type BatchEvent<T> =
  | { type: "item:started"; item: T; attempt: number }
  | { type: "item:retried"; item: T; attempt: number; error: unknown }
  | { type: "item:completed"; item: T };

type BatchOptions<T, R> = {
  concurrency: number;
  retries: number;
  timeoutMs: number;
  signal: AbortSignal;
  events: { emit(event: BatchEvent<T>): void };
  run: (item: T, options: { signal: AbortSignal }) => Promise<R>;
};

function backoffMs(attempt: number): number {
  return Math.min(1000 * 2 ** (attempt - 1), 10_000);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);

  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      resolve();
    };

    const abort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(signal?.reason);
    };

    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function runBatch<T, R>(
  items: readonly T[],
  options: BatchOptions<T, R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (!options.signal.aborted) {
      const index = nextIndex++;
      if (index >= items.length) return;

      const item = items[index];
      for (let attempt = 1; attempt <= options.retries + 1; attempt++) {
        const timeout = AbortSignal.timeout(options.timeoutMs);
        const signal = AbortSignal.any([options.signal, timeout]);

        try {
          options.events.emit({ type: "item:started", item, attempt });
          results[index] = await options.run(item, { signal });
          options.events.emit({ type: "item:completed", item });
          break;
        } catch (error) {
          if (attempt > options.retries || options.signal.aborted) throw error;
          options.events.emit({ type: "item:retried", item, attempt, error });
          await sleep(backoffMs(attempt), options.signal);
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: options.concurrency }, () => worker())
  );

  return results;
}
```

It covers bounded parallelism, timeout, parent cancellation, ordered results,
typed events, and retry backoff. The lifecycle is still split across the queue,
timeout signals, retry loop, event sink, and caller. Adding sibling
cancellation, cleanup, budgets, partial results, or diagnostics extends the
same ownership protocol in several places.

With WorkIt, the ownership boundary is the API:

```ts
import { work } from "@workit/core";

const results = await work(items)
  .inParallel(8)
  .withRetry(3)
  .withTimeout("5s")
  .do(async (item, ctx) => {
    ctx.report({ message: `processing ${item.id}` });
    return apiCall(item, { signal: ctx.signal });
  });
```

This gives the batch one lifecycle contract:

- at most 8 items run at once
- transient failures retry with cancel-aware backoff
- each item has a 5 second timeout
- every task receives the same cancellation model through `ctx.signal`
- progress is a typed runtime event
- queued and active work stop together when the owner is cancelled

## What WorkIt Replaces

WorkIt does not replace promises as values. It replaces repeated lifecycle
orchestration around promises.

| Existing pattern | Real limitation | Ownership contract | WorkIt primitive |
|---|---|---:|---|
| Hand-written concurrency queue | Queue, retry, timeout, and caller cancellation each own part of the lifecycle | no single owner | `work().inParallel()` / `run.pool()` |
| Manual scope object with cancellation tokens | Works until every new feature must reimplement the same lifecycle rules | local convention | `group()` / `run.*` |
| Provider race with `Promise.race()` | Losing calls keep running unless each branch is wired to cancellation | no | `run.race()` |
| Retry loop with delayed backoff | Cancellation has to be remembered in every sleep and retry branch | no | `run.retry()` |
| Request fan-out with `Promise.all()` | Sibling cancellation and cleanup are not part of the value contract | no | `group()` / `run.all()` |
| Manual `try/finally` cleanup | Cleanup can hang or obscure the original failure without an explicit policy | partial | `run.bracket()` |
| Async iterator prefetch | Producer control and consumer demand are easy to separate accidentally | partial | `work().stream()` |
| Ad hoc token or cost counters | Nested work can charge the wrong owner without a shared context contract | partial | context budgets |
| CPU loop with `AbortController` | Cooperative signals cannot preempt the main thread | no | `offload()` |

WorkIt's ownership contract is the combination of scope, cancellation reason,
child task set, defer stack, context, and event stream.

## Mental Model

WorkIt creates a scope tree. A scope owns its tasks. When a foreground task
fails, times out, or is cancelled, the scope cancels sibling work, waits for
owned children, runs cleanup, emits lifecycle events, and then settles.

```mermaid
flowchart TD
  A[scope created] --> B[foreground tasks start]
  A --> C[background tasks start]
  B --> D{failure, timeout, or cancel}
  D -- no --> E[foreground values settle]
  D -- yes --> F[cancel siblings with typed reason]
  E --> G[await owned background tasks]
  F --> G
  G --> H[run defer stack and bracket cleanup]
  H --> I[scope closes]
  A -. explicit escape .-> J[detached task]
  J -. not awaited by scope .-> K[external owner required]
```

Rules:

1. Every task runs inside exactly one scope.
2. A scope owns cancellation, cleanup, context, child tasks, and events.
3. Cancelling a scope aborts its signal and propagates a typed reason.
4. A scope cannot close while non-detached children are still pending.
5. `background` is owned and delays closure.
6. `detached` is explicit and transfers ownership to the caller.

## Core API

| Need | Use |
|---|---|
| One owned operation with child tasks | `group(async (task) => ...)` |
| Batch work over items | `work(items)` |
| Bounded parallel task functions | `run.pool(concurrency, tasks)` |
| Safer `Promise.all` / `race` / `any` | `run.all()`, `run.race()`, `run.any()` |
| Retry, timeout, fallback, hedge | `run.retry()`, `run.timeout()`, `run.fallback()`, `run.hedge()` |
| Resource safety | `run.bracket()` |
| Critical sections | `run.uncancellable()` |
| Backpressured streams | `work(items).stream()` |
| Producer-consumer coordination | `@workit/core/channel` |
| Worker-thread hard boundary | `@workit/core/worker` |
| Diagnostics and snapshots | `@workit/core/diagnostics` |
| OpenTelemetry bridge | `@workit/core/otel` |
| Agent helper and declared tool authority contracts | `@workit/core/ai` |

### Task Functions And Invocation

The resilience helpers `run.timeout()`, `run.retry()`, `run.fallback()`,
`run.deadline()`, `run.hedge()`, `run.bracket()`, `run.circuitBreaker()`, and
`run.uncancellable()` return a `TaskFn<T>`. A `TaskFn` is a description of owned
work; run it through `group()`/`task(...)` or `scope.spawn(...)`.

```ts
import { group, run } from "@workit/core";

const chargeWithRetry = run.retry(
  run.timeout(
    (ctx) => chargeCustomer(invoice, { signal: ctx.signal }),
    "5s"
  ),
  { times: 3 }
);

const receipt = await group(async (task) => task(chargeWithRetry));
```

### Runtime Deadlines And Retry Budgets

`ctx.deadlineAt` reports the earliest absolute deadline inherited from the
owning scope tree and active timeout/deadline wrappers. It is introspection over
the runtime contract; it does not make a task cooperative. Task bodies and
providers must still observe `ctx.signal`.

`RetryOpts.retryBudget` accepts an existing scope budget key. WorkIt charges one
unit before admitting each additional attempt; the initial attempt is not
charged. Sharing the same key across retry wrappers creates one aggregate retry
limit without introducing a second budget system.

```ts
import { createBudget, group, run } from "@workit/core";

const RetryBudget = createBudget("CheckoutRetryBudget", { unit: "retries" });

await run.context.with(
  RetryBudget,
  { limit: 4, spent: 0, unit: "retries" },
  () => group(async (task) => task(run.retry(
    async (ctx) => callProvider({ signal: ctx.signal, deadlineAt: ctx.deadlineAt }),
    { times: 3, retryBudget: RetryBudget }
  )))
);
```

The budget must be installed in the visible scope context. Exceeding it uses the
existing atomic budget charge and typed budget cancellation path.

`renderTree()` takes a scope snapshot, not a live scope. Use
`renderTree(scope.status())`.

```ts
import { renderTree, run } from "@workit/core";

await run.scope(async (scope) => {
  const handle = scope.spawn((ctx) => fetchProfile({ signal: ctx.signal }));

  console.log(renderTree(scope.status()));

  return handle;
});
```

## Evidence And Ownership Subpaths

The root import remains focused on the runtime primitives. Evidence and
ownership helpers live behind explicit subpaths.

| Need | Subpath | Boundary |
|---|---|---|
| Build lifecycle receipts from scope events and snapshots | `@workit/core/replay` | audit evidence, not deterministic scheduler replay |
| Persist receipts in caller-owned stores | `@workit/core/ledger` | memory, file, and caller-owned SQL receipt ledgers, not a database framework |
| Verify receipts and caller-provided protocol specs | `@workit/core/analysis` | bounded verification over supplied evidence, not whole-program analysis |
| Select the first semantically acceptable candidate | `@workit/core/candidates` | sequential candidate policy, not implicit racing or durable idempotency |
| Record explicit terminal activity boundaries | `@workit/core/activity` | completed activity replay, not in-flight workflow recovery |
| Compose lazy, shared, and scope-owned resources | `@workit/core/resources` | cleanup ownership through WorkIt scopes, not automatic resource detection |
| Plan declared retry, hedge, timeout, deadline, series, and parallel time bounds | `@workit/core/time-policy` | conservative planning over declared policies, not wall-clock execution proof |
| Declare cancellable and shielded task intent | `@workit/core/contracts` | compile-time composition contract, not proof of task-body cooperation |
| Run bounded lifecycle fault scenarios | `@workit/core/fault` | in-process evidence harness, not OS/process/network fault injection |

### Public Stability Contract

The `1.0.0` release freezes all currently published paths. Stability covers
their documented public declarations and runtime exports; it does not expand
the explicit boundaries below. Patch releases preserve this public contract,
minor releases add backward-compatible capabilities, and breaking public API
changes require a new major release.

| Public path | 1.0 classification | Explicit boundary |
|---|---|---|
| `@workit/core` | stable | Node server runtime; cooperative task cancellation |
| `@workit/core/activity` | stable | terminal replay, not in-flight workflow recovery |
| `@workit/core/ai` | stable | adapters and authority contracts, not provider SDK ownership |
| `@workit/core/analysis` | stable | supplied evidence, not whole-program proof |
| `@workit/core/candidates` | stable | deterministic sequential selection; caller-owned side-effect idempotency |
| `@workit/core/channel` | stable | in-process bounded channel |
| `@workit/core/contracts` | stable | declared intent, not runtime proof of cooperation |
| `@workit/core/diagnostics` | stable | bounded snapshot diagnostics |
| `@workit/core/fault` | stable | in-process scenarios, not OS or network fault injection |
| `@workit/core/ledger` | stable | caller-owned stores, not a database framework |
| `@workit/core/observability` | stable | bounded telemetry exporters |
| `@workit/core/otel` | stable | optional `@opentelemetry/api` peer |
| `@workit/core/replay` | stable | receipt evidence, not deterministic scheduler replay |
| `@workit/core/resources` | stable | explicit scope ownership, not automatic discovery |
| `@workit/core/time-policy` | stable | conservative declared bounds, not wall-clock proof |
| `@workit/core/worker` | stable | Node ESM worker offload |

The 1.0 freeze deliberately does not promise multi-channel `select`, unbounded
channels, worker pooling, browser or edge execution, durable in-flight scope
resume, a workflow DSL, or a distributed job queue. Channels remain bounded;
callers can compose cancellable receives with the existing runtime when they
need a small local selection policy. Each `offload()` invocation creates and
owns one fresh worker. These omissions are explicit product boundaries, not
hidden implementation claims, and none is required to preserve the frozen 1.0
surface above.

### Idempotency Boundaries

`TaskOpts.idempotencyKey` coalesces concurrent tasks with the same key inside
one live scope. The entry is removed when that task settles; it is not a durable
deduplication record. Use `@workit/core/activity` with a caller-owned store for
terminal replay across process restarts, and `@workit/core/ledger` when lifecycle
receipts must be persisted independently.

### Context API Stability

`ContextBagImpl` remains a supported public constructor for callers that need
to create an initial immutable context bag before opening a scope. Prefer the
`ContextBag` interface in public type annotations and `ctx.context` or
`scope.context` after a scope starts. The implementation does not provide a
mutable service container or process-global registry.

### Declared Agent Tool Authority

`runAgent()` can evaluate a capability declared by an `agent.tool()` call
against `allowedCapabilities` and `deniedCapabilities`. A denied declared
capability emits `agent:tool_denied` and throws `AgentCapabilityError` before
the tool body starts.

```ts
import { runAgent } from "@workit/core/ai";

await runAgent(async (agent) => {
  await agent.tool(
    "read_repository",
    undefined,
    async () => readRepository(),
    { capability: "repo:read" },
  );
}, {
  authority: { allowedCapabilities: ["repo:read"] },
});
```

The 1.0 contract is opt-in per tool call: when `AgentToolOptions.capability` is
omitted, the authority policy is not evaluated and the tool is admitted. An
allowlist therefore does not make unannotated tools fail closed. Applications
that require fail-closed behavior must ensure every governed tool declares a
capability before it reaches `agent.tool()`.

This contract is a cooperative application policy. It is not authentication,
human approval, rollback, or an operating-system sandbox. A tool body can still
perform behavior broader than the capability string it declares.

### Candidate Selection

> Available since `0.6.0`. Its release evidence includes a redacted external-
> consumer provider and durable-idempotency boundary canary recorded by claim
> `REL-011`; the consumer identity and implementation details are not published.

`@workit/core/candidates` separates transport success, semantic quality, and
failure policy. Candidates run sequentially in caller order. WorkIt's built-in
taxonomy handles its own cancellation, timeout, and retry-budget errors first.
The caller classifier owns unknown failures such as provider responses and
decides whether to retry the same candidate, advance, stop terminally, or
require user input. Real WorkIt cancellation always throws and cannot be
converted into fallback.

```ts
import {
  classifyWorkItFailure,
  firstAcceptable,
} from "@workit/core/candidates";
import { TimeoutError } from "@workit/core";

const result = await firstAcceptable([primaryModel, fallbackModel], {
  execute: (model, ctx) => model.generate({ signal: ctx.signal }),
  accept: (value) => value.confidence >= 0.8
    ? { accepted: true }
    : { accepted: false, reasonCode: "confidence_too_low" },
  classifyFailure: (error) => isTransient(error)
    ? { disposition: "retry_same_candidate", reasonCode: "transient_provider_failure" }
    : { disposition: "try_next_candidate", reasonCode: "candidate_unavailable" },
  retry: { times: 2, initialDelay: "100ms" },
  maxCandidates: 2,
  evidence: { maxAttempts: 8 },
  candidateMetadata: (_model, candidateIndex) => ({ candidateIndex }),
});

if (result.status === "accepted") {
  useResult(result.value);
}

// The same conservative taxonomy is available for policy inspection.
const knownFailure = classifyWorkItFailure(new TimeoutError(1_000));
```

`classifyWorkItFailure()` returns these stable built-in decisions:

| Error | Decision | `reasonCode` | `firstAcceptable()` behavior |
|---|---|---|---|
| `CancellationError` | `cancelled` | `workit_cancelled` | rethrows the original cancellation; no fallback is admitted |
| `TimeoutError` | `terminal` | `workit_timeout` | returns a terminal result; no fallback is admitted |
| `BudgetExceededError` | `terminal` | `workit_budget_exhausted` | returns a terminal result; no fallback is admitted |
| unknown/provider error | `undefined` | caller-defined | invokes `classifyFailure` exactly once for the normalized decision |

The result is an exhaustive discriminated union:

| `status` | Meaning | Additional fields |
|---|---|---|
| `accepted` | first transport-successful value accepted by the quality predicate | `candidate`, `candidateIndex`, `value` |
| `exhausted` | no candidate produced an acceptable value and no policy stop occurred | none |
| `terminal` | a built-in or caller terminal decision stopped the chain | `reasonCode`, original `error` |
| `requires_user_input` | caller policy stopped for approval or missing input | `reasonCode` |

Every result includes bounded `evidence` and `droppedEvidence`. Each evidence
entry records candidate index, attempt, outcome, decision, optional reason code,
timing, normalized error, and redacted metadata. Candidate evidence and receipts
mask fields such as `credential`, `credentials`, and `apiKey` by exact name,
ignoring case, including in nested metadata. Use safe diagnostic fields when
supplying metadata.

`deadlineAt` is one absolute aggregate deadline for the entire candidate chain,
not a fresh timeout per candidate. Every admitted task context observes the same
effective deadline. When it expires, the result is terminal and later candidates
are not admitted.

Quality rejection is recorded as a successful transport attempt with the
separate `quality_rejected` decision. Evidence uses the existing attempt
recorder, validates lowercase bounded reason codes, bounds and redacts metadata,
truncates error text, and reports dropped attempts. Defaults admit at most 16
candidates and retain at most 256 evidence entries; larger candidate lists must
raise `maxCandidates` explicitly, up to the hard cap of 1,000. Configuration is
rejected when `candidateCount * retry.times` exceeds 10,000 admitted attempts.

The helper does not race candidates and does not make side effects idempotent.
Use caller-owned idempotency for operations that may be repeated by retries or
fallback. `retryIf` is intentionally not accepted in the retry option because
`classifyFailure` is the single retry admission policy.

Exceptions thrown by `accept`, `classifyFailure`, or `candidateMetadata` are
configuration/callback failures and are not silently converted into fallback.
WorkIt cancellation thrown by a callback remains authoritative.

### Attempt Evidence

For a scheduled task wrapped by `run.retry()`, the outer retry boundary emits
one terminal `task:attempt` event for every attempt it admits. Nested retry
wrappers remain internal to that task attempt. Receipts built from the scope
event stream derive attempt number, start/end timing, duration, and outcome
automatically.

When upgrading from `0.4.x`, exhaustive `TaskEvent` switches must add the new
variant. Keep the exhaustive `never` check so future event additions continue
to fail at compile time:

```ts
import type { TaskEvent } from "@workit/core";

const attempts: Array<{
  attempt: number;
  outcome: "succeeded" | "failed" | "cancelled";
  durationMs: number;
}> = [];

function handleEvent(event: TaskEvent): void {
  switch (event.type) {
    case "task:attempt":
      attempts.push({
        attempt: event.attempt,
        outcome: event.outcome,
        durationMs: event.durationMs,
      });
      return;
    // Keep existing TaskEvent cases here.
    default: {
      const unhandled: never = event;
      throw new Error(`Unhandled WorkIt event: ${JSON.stringify(unhandled)}`);
    }
  }
}
```

`createAttemptRecorder()` is the explicit enrichment layer for caller-owned
metadata, stable reason codes, and provider/activity-level attempts. Place it
inside the relevant `run.retry()` boundary so each recorded invocation receives
that boundary's actual `ctx.attempt` value.

```ts
import { run } from "@workit/core";
import { createAttemptRecorder, createReceiptRecorder } from "@workit/core/replay";

const attempts = createAttemptRecorder({ maxAttempts: 20 });
const operation = run.retry(attempts.wrap(callProvider, {
  metadata: { provider: "primary" },
  reasonCode: classifyProviderFailure,
}), { times: 3 });

let observedScope;
let receiptRecorder;
await run.scope(async (scope) => {
  observedScope = scope;
  receiptRecorder = createReceiptRecorder(scope);
  await scope.spawn(operation);
});

const receipt = receiptRecorder.build(observedScope.status(), {
  attempts: attempts.attempts,
});
receiptRecorder.unsubscribe();
```

Attempt metadata must be JSON-serializable, is bounded by UTF-8 byte length,
and applies default secret-field redaction. Reason classifiers are
caller-owned, isolated from task failure, and accepted only when they return a
bounded lowercase code. This records observed attempts; it does not infer
provider policy or provide deterministic replay.

### Time Policy Planning

`@workit/core/time-policy` lets callers inspect declared time policies before
running task bodies. It is useful for admission checks, review tools, and
receipt analysis that need a conservative bound for composed retry, hedge,
timeout, and deadline policies.

```ts
import { planTimePolicy } from "@workit/core/time-policy";

const plan = planTimePolicy({
  type: "timeout",
  timeout: "250ms",
  policy: {
    type: "retry",
    attempt: { type: "attempt", duration: "100ms" },
    retry: { times: 4, initialDelay: "50ms", backoff: "fixed", jitter: false },
  },
});

if (plan.warnings.some((warning) => warning.code === "retry_exceeds_timeout")) {
  reviewTimeBudget(plan);
}
```

Retry policies may reference the same budget key used at runtime. Supply an
explicit point-in-time snapshot to verify aggregate admission across series,
parallel, hedge, and nested retry compositions:

```ts
import { createBudget } from "@workit/core";
import { planTimePolicy } from "@workit/core/time-policy";

const RetryBudget = createBudget("ProviderRetryBudget", { unit: "retries" });
const plan = planTimePolicy({
  type: "retry",
  attempt: { type: "attempt", duration: "100ms" },
  retry: { times: 4, retryBudget: RetryBudget },
}, {
  retryBudgets: [{
    key: RetryBudget,
    state: { limit: 5, spent: 2, unit: "retries" },
  }],
});

if (plan.retryBudgets[0]?.status !== "admissible") {
  rejectAdmission(plan);
}
```

Budget demand is conservative: retries nested under retry or hedge policies are
multiplied by the maximum declared invocations. A missing snapshot is reported
as unverified, and a snapshot with insufficient remaining capacity makes the
plan invalid. Runtime consumption after planning can still change availability.

The nested retry example in [llms-full.txt](https://github.com/WorkRuntime/workit/blob/main/llms-full.txt)
shares one `ContextKey` across the outer retry, inner retry, and snapshot.
It uses `plan.valid`, `plan.retryBudgets`, and `plan.warnings` for admission
and reporting. Each budget row contains the string key name, required retries,
remaining capacity when a snapshot is supplied, and admission status.

The planner does not execute JavaScript, inspect provider latency, or guarantee
operating-system timer precision. Runtime cancellation still depends on task
bodies and providers observing `ctx.signal`.

### Typed Cancellation Contracts

`@workit/core/contracts` adds typed composition boundaries for codebases that
want task cancellation intent to be explicit at review time.

```ts
import { cancellable, shielded, typedGroup } from "@workit/core/contracts";

const value = await typedGroup(async (task) => {
  const child = task(cancellable(async (ctx) => {
    ctx.signal.throwIfAborted();
    return "value";
  }));
  const flush = task.shielded(shielded(async () => undefined, { timeout: "250ms" }));
  await flush;
  return await child;
});
```

This is a TypeScript contract over declared task intent. It does not prove that
an arbitrary task body checks `ctx.signal` or that a provider stops after the
signal is aborted.

### Bounded Fault Evidence

`@workit/core/fault` runs explicit lifecycle scenarios through the real WorkIt
scope engine and returns receipts plus verifier output.

```ts
import { cleanupHang, runFaultScenario } from "@workit/core/fault";

const report = await runFaultScenario(cleanupHang({ cleanupTimeout: "10ms" }));

if (report.status !== "pass") {
  throw new Error(JSON.stringify(report.findings));
}
```

The harness is for in-process lifecycle evidence such as cancellation storms,
cleanup timeouts, provider timeouts, and retry exhaustion. It is not an OS
chaos tool, process supervisor, distributed fault injector, or security sandbox.

## Common Use Cases

These are short entry points. The full narrative and benchmark discussion live
in the repository [`articles/`](https://github.com/WorkRuntime/workit/tree/main/articles).

### Owned Request Fan-Out

```ts
import { group } from "@workit/core";

const response = await group(async (task) => {
  const profile = task((ctx) => fetchProfile({ signal: ctx.signal }));
  const account = task((ctx) => fetchAccount({ signal: ctx.signal }));

  task.background(async (ctx) => {
    ctx.defer(() => flushAuditBuffer());
    await writeAuditEvent({ signal: ctx.signal });
  });

  return { profile: await profile, account: await account };
});
```

If `profile` fails, the account and audit tasks are cancelled. The audit cleanup
runs before the scope closes.

### Provider Race

```ts
import { run } from "@workit/core";

const result = await run.any([
  run.timeout((ctx) => primary.generate({ signal: ctx.signal }), "5s"),
  run.timeout((ctx) => backup.generate({ signal: ctx.signal }), "5s"),
]);
```

`run.any` returns the first successful value. `run.race` settles on the first
value or error.

After a successful selection, a still-running loser's `ctx.signal.reason`
is a `CancellationError`. Its `reason.kind` is `"race_lost"`.

### Retry With Timeout

```ts
import { group, run } from "@workit/core";

const chargeWithRetry = run.retry(
  run.timeout(
    (ctx) => chargeCustomer(invoice, { signal: ctx.signal }),
    "5s"
  ),
  { times: 3 }
);

const receipt = await group(async (task) => task(chargeWithRetry));
```

The retry policy, timeout, and caller cancellation share one owned execution
path instead of living in separate helper layers.

### Hedged Work

`run.hedge(task, policy)` starts delayed duplicate attempts and returns the
first successful attempt. Non-winning attempts receive an aborted `ctx.signal`.
Task bodies and any resources they acquire must observe that signal or install
their own bounded cleanup; JavaScript cannot preempt non-cooperative work that
ignores cancellation.

```ts
import { group, run } from "@workit/core";

const rerank = run.hedge(
  (ctx) => reranker.score(candidates, { signal: ctx.signal }),
  { after: "75ms", max: 2 }
);

const scores = await group(async (task) => task(rerank));
```

### Backpressured Stream

```ts
import { work } from "@workit/core";

for await (const summary of work(documents())
  .inParallel(8)
  .map((doc, ctx) => summarize(doc, { signal: ctx.signal }))
  .stream()) {
  if (summary.enough) break;
}
```

Breaking the loop cancels remaining in-flight work and stops pulling from the
producer.

### Budgeted Agent Work

```ts
import { CostBudget, TokenBudget, run, work } from "@workit/core";

await run.context.with(CostBudget, { spent: 0, limit: 0.50, unit: "USD" }, () =>
  run.context.with(TokenBudget, { spent: 0, limit: 100_000, unit: "tokens" }, () =>
    work(chunks).inParallel(8).do(async (chunk, ctx) => {
      ctx.consume(TokenBudget, chunk.estimatedTokens);
      ctx.consume(CostBudget, chunk.estimatedCost);
      return embed(chunk, { signal: ctx.signal });
    })
  )
);
```

Budget overrun cancels the scope that installed the budget.

### Worker Boundary

```ts
import { offload } from "@workit/core/worker";

const result = await offload(
  new URL("./cpu-worker.js", import.meta.url),
  "compute",
  input,
  { timeout: "2s" }
);
```

`AbortController` cannot preempt a tight CPU loop on the main thread. Worker
offload gives CPU-bound or plugin-like work a hard timeout boundary.

## Worker Offload Boundary

`offload()` is an execution boundary and a structured-clone boundary.

Accepted worker inputs include primitives, arrays, plain objects, `Map`, `Set`,
dates, regexps, buffers, and typed arrays.

Rejected worker inputs include class instances, functions, symbols, custom
prototype objects, inline or remote module URLs, and parent directory segments
in worker paths.

When `timeout` fires, WorkIt terminates the worker thread. This is different
from cooperative `AbortSignal` cancellation inside the main JavaScript thread.

## Runnable Samples

| Sample | What it demonstrates |
|---|---|
| [`samples/progress-parallel.sample.js`](samples/progress-parallel.sample.js) | progress events during bounded parallel work |
| [`samples/race-providers.sample.js`](samples/race-providers.sample.js) | provider race with loser cancellation |
| [`samples/no-orphan.sample.js`](samples/no-orphan.sample.js) | owned background work waits before scope close |
| [`samples/streaming-summarizer.sample.js`](samples/streaming-summarizer.sample.js) | streaming summarization with early stop |
| [`samples/embed-bisection.sample.js`](samples/embed-bisection.sample.js) | bad-batch bisection for embedding pipelines |
| [`samples/supervision.sample.js`](samples/supervision.sample.js) | supervised long-lived work |
| [`samples/worker-offload.sample.js`](samples/worker-offload.sample.js) | worker timeout against non-cooperative CPU work |
| [`samples/budget-rag.sample.js`](samples/budget-rag.sample.js) | request-scoped cost budget |
| [`samples/logging-otel-bridge.sample.js`](samples/logging-otel-bridge.sample.js) | local events bridged to telemetry |

## Verified Evidence

WorkIt claims are tied to executable gates. The benchmark timings below are
representative captured runs; the gates assert semantic invariants and budget
thresholds, not exact milliseconds.

| Evidence | Current result |
|---|---:|
| Unit and property tests | 417 passing in the 1.0.0 release verification |
| Coverage gate | 100% statements (2,960/2,960), branches (1,869/1,869), functions (702/702), lines (2,849/2,849) |
| Claim ledger | 61 proven claims / 2 recorded product decisions |
| Runtime dependencies | 0 |
| Article benchmark suite | 19/19 passing |
| Core group import | 13,807 B minified / 4,842 B gzip |
| Public bundle | 28,608 B minified / 9,688 B gzip |
| Stream gate | 1,000,000 logical items with bounded producer growth |
| Soak gate | 100,000 logical tasks with bounded concurrency |
| Exporter stress | 100,000 events with bounded queue |

Representative article-benchmark results:

| Benchmark | Baseline | WorkIt |
|---|---:|---:|
| Provider race losers after winner | losers continue until their sleeps finish | losers cancelled in scope close |
| Retry after cancellation | 7 extra attempts, 622 ms latency | 0 extra attempts, 1 ms latency |
| Context `.with()` over 5,000 keys | 31.253 ms | 0.011 ms |
| 1B-row source, take 25 | 281 items pulled | 40 items pulled |
| Sampling volume | 1,300 events | 36 events |

The article-suite baseline rows are local behavioral models implemented in the
repository, not performance measurements of named third-party packages. They
support ownership-invariant comparisons only. WorkIt does not claim that these
fixtures establish performance superiority over `p-limit`, `p-map`, `p-retry`,
Effection, Effect, or any other external implementation.

Run the main verification gate:

```sh
npm run verify
```

`npm run verify` runs type-checking, header and test hygiene, unit tests,
manifest-driven evidence proofs, source-digest ledger validation, security
checks, vulnerability audit, SBOM validation, runtime and declaration API locks,
runtime benchmarks, stream and soak gates, exporter stress, package-consumer
fixtures, previous-release compatibility, public-proof validation,
worker-contract checks, release-policy checks, deterministic package builds,
and `npm pack --dry-run`.

A scheduled deep property workflow raises all nine properties from 35 to 1,000
generated runs each and rotates their seed by workflow run number. Pull requests
retain the bounded fixed-seed 35-run profile for fast deterministic feedback;
failed nightly runs retain Fast Check's seed and path for reproduction. The
nightly workflow is additional exploration, not a substitute for release gates
or bounded executable models.

Run the article benchmark suite:

```sh
npm run bench:articles
```

Run the curated publication evidence suite:

```sh
npm run test:evidence
```

Run verification commands sequentially when they depend on `dist/`. Some gates,
including `npm run test:coverage` and `npm run verify`, rebuild or clean the
compiled artifacts. Running them in parallel with `npm run bench:articles` can
delete `dist/` while benchmark processes are importing it.

Machine-readable reviewer evidence lives in
[`benchmarks/public-proof.json`](benchmarks/public-proof.json), the article
benchmark capture lives in
[`benchmarks/results/articles.latest.json`](benchmarks/results/articles.latest.json),
and the public claim ledger lives in
[`evidence/claims.json`](evidence/claims.json).

## Security And Release Integrity

| Guarantee | Enforcement |
|---|---|
| Runtime core has no production dependencies | package metadata and security gate |
| Core does not import networking modules | static no-network gate |
| Published package includes an SBOM | CycloneDX SBOM generation and validation |
| Release workflow uses provenance controls | release-policy gate |
| Public API and bundle size are locked | API and size gates |
| Consumer fixtures install the package artifact | package-consumer gate |

Additional repository controls include pinned dev dependencies, vulnerability
audit, SHA-pinned GitHub Actions, OSSF Scorecard workflow, CODEOWNERS,
Dependabot, and signed release tag policy.

Security reports should follow [`SECURITY.md`](SECURITY.md).

## Runtime Support

Supported and exercised by the release compatibility matrix:

- Node.js `20.11+`, 22, and 24 (`engines.node` remains `>=20.11`)
- ESM consumers
- CommonJS consumers
- strict TypeScript consumers
- AWS Lambda-shaped handlers
- Azure Functions-shaped handlers
- Next.js route-shaped handlers
- Express, Fastify, tRPC, and Vercel AI SDK fixtures

Compatibility-tested, but outside the primary Node.js support commitment:

- Bun `1.3.13` installed-package fixture
- Deno `2.2.7` installed-package fixture

These fixtures prove the tested package surface on the pinned versions. They do
not broaden the documented primary runtime target beyond Node.js server
runtimes.

Unsupported today:

- browser client runtime
- Cloudflare Workers
- Next.js Edge / Vercel Edge

Unsupported runtimes resolve to an explicit unsupported boundary. An edge-safe
context runtime is future work.

## When To Use Alternatives

| Tool | Prefer it when | Prefer WorkIt when |
|---|---|---|
| Native `Promise` | One async value is enough | Work needs ownership, cancellation, cleanup, or diagnostics |
| Manual scope object | The lifecycle is local and small enough to audit in one file | The lifecycle becomes a reusable cross-module contract |
| `p-limit` | You only need a tiny semaphore | Bounded work also needs lifecycle semantics |
| `p-map` | You need a focused concurrent map | Mapping needs retry, timeout, stream policy, or partial results |
| RxJS | You are modelling rich event streams | You are modelling owned async task lifecycles |
| Bottleneck | You need distributed reservoirs or rate limits | You need local structured concurrency |
| Effection | You want structured concurrency via operations/generators | You want plain `async`/`await` task functions |
| Effect-TS | You want a full effect system | You want owned async work without migrating to a DSL |

These comparisons are about ownership and composition. Some libraries expose
cancellation hooks or queue controls; WorkIt's claim is that cancellation,
cleanup, retry, timeout, budgets, backpressure, and diagnostics compose under
one owner.

## Migration Notes

These are orientation notes, not codemods. Keep the old tool when it owns the
problem better.

### From p-limit

Use `run.pool()` or `work(items).inParallel(n)` when the semaphore also needs
sibling cancellation, retry, timeout, cleanup, progress, or partial-result
policy under one owner.

### From p-map

Use `work(items).inParallel(n).do(fn)` for concurrent maps that need the same
lifecycle semantics as the caller. Keep `p-map` for a small one-file map where
concurrency is the only concern.

### From RxJS

Keep RxJS for rich observable graphs. Use WorkIt when the problem is owned task
lifecycle: request fan-out, provider racing, agent tools, bounded streams, or
cleanup around async work.

### From Bottleneck

Keep Bottleneck for distributed reservoirs and external rate-limit state. Use
WorkIt for local process ownership where bounded concurrency must compose with
cancel, retry, timeout, budgets, and diagnostics.

## Documentation

| Resource | Purpose |
|---|---|
| [`articles/`](https://github.com/WorkRuntime/workit/tree/main/articles) | Narrative articles with examples and benchmark discussion |
| [`benchmarks/articles/`](benchmarks/articles/) | Reproducible article benchmark suite |
| [`evidence/`](evidence/) | Machine-readable claim ledger and evidence policy |
| [`tests/evidence/`](tests/evidence/) | Curated publication evidence proofs |
| [`samples/`](samples/) | Runnable examples against the compiled package |
| [`SECURITY.md`](SECURITY.md) | Security reporting and release integrity policy |

## Versioning

WorkIt follows semver with a stricter release discipline:

- Patch releases, such as `0.1.x`, are for fixes, build/release hardening,
  layout migrations, documentation, and evidence updates. They must not add new
  public runtime APIs.
- Minor releases, such as `0.2.0`, may add new subpaths or feature families when
  they are backed by tests, evidence, package-consumer checks, and
  documentation.
- The root `@workit/core` import remains size-disciplined. New heavier
  capabilities should live in subpaths or companion packages.
- `1.0.0` freezes the documented public API. Patch releases preserve the public
  contract, minor releases add backward-compatible capabilities, and breaking
  public API changes require a new major release.

## Citation

If you use WorkIt in research, benchmarks, or reproducible artifacts, please
cite the software release you used:

```bibtex
@software{workit2026,
  author = {Admilson B. F. Cossa},
  title = {WorkIt: A TypeScript Structured Concurrency Runtime for Node.js Server Runtimes},
  year = {2026},
  url = {https://github.com/WorkRuntime/workit},
  version = {1.0.0},
  license = {Apache-2.0}
}
```

## Contributing

Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening a pull request.

Before submitting code:

```sh
npm run verify
npm run test:coverage
npm run bench:articles
npm run test:evidence
```

Run these commands sequentially. Several verification commands clean and rebuild
`dist/`, while article benchmarks import the compiled package artifact.

Bug reports should include the WorkIt version, Node.js version, reproduction
code, and whether the failure occurs from source or the installed package.

## License

Apache-2.0. See [`LICENSE`](LICENSE).
