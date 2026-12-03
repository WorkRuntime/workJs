<!--
Author: Admilson B. F. Cossa
SPDX-License-Identifier: Apache-2.0
-->

# Vercel AI SDK incident brief starter

Turn incident notes into a brief for an on-call handoff. Vercel AI SDK calls
the selected model. WorkIt owns the request deadline, retries, cancellation,
and attempt evidence. The result includes the brief and a small lifecycle
summary that contains no input text or provider diagnostics.

The starter is a private Node.js package with its own lockfile. It installs
`@workit/core@1.0.2` from npm and pins `ai@7.0.118`. It needs Node.js 22 or
later and does not require a WorkIt source build.

```sh
git clone https://github.com/WorkRuntime/workit.git
cd workit/examples/vercel-ai-sdk-starter
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

`npm test` calls the real SDK and installed WorkIt package with local model
and Gateway HTTP fixtures. It needs no credentials or provider connection.
The same suite runs in the repository's normal PR verification job. To copy
the starter into another repository, carry its lockfile and the [license](../../LICENSE).

## Run against AI Gateway

Set `AI_GATEWAY_API_KEY` in your environment and set `AI_GATEWAY_MODEL` to an
available [Gateway model ID](https://vercel.com/ai-gateway/models) in the form
`provider/model`. Then pass a UTF-8 incident note to stdin. A live run sends
the note to the selected provider and may incur charges.

```sh
printf '%s\n' 'At 09:12 UTC, queue lag rose after a deploy. Rollback restored normal lag at 09:20 UTC. Cause still under investigation.' | node src/cli.mjs
```

In PowerShell, use:

```powershell
'At 09:12 UTC, queue lag rose after a deploy. Rollback restored normal lag at 09:20 UTC. Cause still under investigation.' | node src/cli.mjs
```

The CLI writes one JSON result with `text` and `evidence`. On failure it
writes a JSON `code` and, when available, lifecycle evidence to stderr.
The CLI disables the SDK's raw warning output in its own process.
Ctrl+C cancels input reading or an active generation. Lifecycle evidence
starts when WorkIt opens its scope, after the CLI reads the input. The
composition function in [`src/incident-brief.mjs`](src/incident-brief.mjs)
also accepts an `AbortSignal` from a server route or job.

| Exit code | Meaning |
| --- | --- |
| 0 | Brief produced |
| 1 | Provider, output, or internal failure |
| 2 | Invalid input or configuration |
| 124 | WorkIt generation deadline exceeded |
| 130 | Cancelled by Ctrl+C |

## Execution contract

- Input must be nonblank UTF-8 text of at most 8,192 bytes. The SDK requests
  a maximum of 300 output tokens and accepts a nonempty response that
  finishes normally. The brief is model output and needs operator review.
- One WorkIt scope enforces a 15-second default deadline across the model
  call, any retry delay, and the second attempt. Cancellation is cooperative.
  WorkIt passes its signal through the SDK to the provider transport.
- The SDK runs one generation step with its own retries disabled. WorkIt
  retries once when the SDK's error or its immediate cause reports a typed,
  retryable HTTP 5xx. Authentication errors, rate limits, and unusable output
  stop the run. The starter does not implement `Retry-After`.
- `evidence.attempts` counts WorkIt task attempts and `evidence.retries`
  counts retry events. These are application-side observations. Provider
  routing and billing remain outside the scope of those counters.
- The scope and receipt cover one in-process invocation. There are no tools,
  external writes, or recovery across process restarts. Use a Node.js server
  runtime when adapting the example to a route.

The boundaries are visible in two files: `src/cli.mjs` owns stdin, Gateway
credentials, and process exit behavior. `src/incident-brief.mjs` is the
provider-independent composition and error contract. The only retry loop
is WorkIt's `run.retry`.
