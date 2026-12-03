---
name: workit
description: Integrate @workit/core into Node.js TypeScript applications that need owned async batches, agent tools, candidate selection, cancellation, budgets, or lifecycle receipts. Use when adopting or changing WorkIt integration code.
---

# Integrate WorkIt

<!-- Author: Admilson B. F. Cossa; SPDX-License-Identifier: Apache-2.0 -->

Use existing WorkIt primitives to give related asynchronous work one owner.
Keep the application's provider, authorization, and persistence boundaries.

Read [llms.txt](llms.txt) for the import and return-shape map. Read only the
relevant complete example in [llms-full.txt](llms-full.txt); consult the
[API reference](packages/core/README.md) for types and advanced policies.
If these files are unavailable locally, use their public counterparts in
[the WorkIt repository](https://github.com/WorkRuntime/workit).

## Choose the existing owner

Check the installed `@workit/core` version, declarations, and Node runtime
before editing. These references describe the 1.0 contract and Node.js >=20.11.

| Need | Existing owner |
| --- | --- |
| Related tasks and cleanup | Root `run.group` or `run.scope` |
| Bounded batch or backpressure | Root `work`; `.stream` for large/unbounded sources |
| Agent tool execution and declared capabilities | `@workit/core/ai` |
| Semantic acceptance and provider failure disposition | `@workit/core/candidates` |
| Static time feasibility | `@workit/core/time-policy` |
| Bounded terminal evidence | `@workit/core/replay` |

Preserve one owner for retries, timeouts, cancellation, and shared budgets.
When WorkIt owns retries around a provider SDK, disable that SDK's retry loop
and pass `ctx.signal` to its I/O. Native promises remain appropriate for one
asynchronous value; choose WorkIt where related work needs a shared lifecycle.
If the SDK intentionally owns provider retries, leave the tool's WorkIt retry
option unset and account for each physical attempt explicitly.

## Preserve the contracts that are easy to confuse

- `run` composition methods return their values directly.
- `work().do()` returns `{ mode, results }`; continue mode adds `errors`,
  and collect mode contains settled entries. Default failure throws.
- `runAgent()` returns `{ result, events }`.
- `firstAcceptable()` exposes `value` only when `status === "accepted"`.
  Preserve `requires_user_input` as a stop and real cancellation as a throw.
- Agent tool `tokens` charges `OpenAITokens` from `@workit/core/ai`.
  Root `TokenBudget` does not satisfy that charge. Tool `toolCalls` charges
  `AgentToolCalls`; tool `cost` charges root `CostBudget`. Install matching
  `{ spent, limit, unit }` states in an enclosing scope's context.
- Budget amounts are caller-supplied. Per-tool option charges occur before
  that tool's internal retry, rather than metering every physical attempt.
- `runAgent` options configure `authority`; charges belong to `agent.tool`
  options. Parent scopes own cancellation; there is no `runAgent` signal option.
- Capability policies inspect declared capabilities only. Deny overrides
  allow; unannotated tools bypass checks. Application authorization remains
  caller-owned. Human approval needs an application gate before the mutation;
  an allowlist or `requires_user_input` result does not grant approval.
  This is not an OS sandbox.

## Validate the actual integration

Use the application's normal tests to exercise the public package imports,
return-shape handling, installed budget keys, and cancellation propagation.
For an approval-sensitive tool, prove denial occurs before its side effect.
Use explicit local provider fakes only in tests; distinguish them from live
provider evidence. Keep provider credentials and raw payloads out of receipts.

In the WorkIt repository, `npm test` executes the reference examples from
`llms-full.txt`; `npm run test:coverage` checks the existing coverage gate.
Receipts must be built after scope closure when terminal evidence is needed.
They do not resume workflows or establish durable idempotency for side effects.
