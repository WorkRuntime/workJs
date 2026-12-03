/**
 * Incident brief integration contracts for WorkIt and the Vercel AI SDK.
 *
 * @author Admilson B. F. Cossa
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createIncidentBrief, IncidentBriefError } from "../src/incident-brief.mjs";

const INCIDENT = "Payment API returned elevated 5xx rates after deploy.";

function textOutput(text) {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: undefined },
    usage: {
      inputTokens: { total: 1 },
      outputTokens: { total: 1 },
    },
    warnings: [],
  };
}

function retryable503() {
  return new APICallError({
    message: "Temporary upstream failure",
    url: "https://provider.invalid/generate",
    requestBodyValues: {},
    statusCode: 503,
    isRetryable: true,
  });
}

function permanentProviderError() {
  return new APICallError({
    message: "Provider rejected request; raw marker: secret-provider-payload",
    url: "https://provider.invalid/generate",
    requestBodyValues: { privateField: "secret-provider-payload" },
    statusCode: 400,
    isRetryable: false,
  });
}

async function expectIncidentError(promise, code) {
  const error = await promise.then(
    () => assert.fail(`Expected IncidentBriefError with code ${code}`),
    (reason) => reason,
  );
  assert.ok(error instanceof IncidentBriefError);
  assert.equal(error.code, code);
  return error;
}

function waitForAbort(signal) {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }

    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

test("createIncidentBrief returns trimmed text and completed evidence", { timeout: 1_000 }, async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      return textOutput("  Elevated 5xx rates began after deploy.  ");
    },
  });

  const result = await createIncidentBrief({
    model,
    incident: `  ${INCIDENT}  `,
  });

  assert.equal(calls, 1);
  assert.equal(result.text, "Elevated 5xx rates began after deploy.");
  assert.deepEqual(result.evidence, {
    attempts: 1,
    retries: 0,
    outcome: "completed",
  });
});

test("createIncidentBrief retries one retryable HTTP 503 exactly once", { timeout: 1_000 }, async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      if (calls === 1) throw retryable503();
      return textOutput("The incident is limited to the payment API.");
    },
  });

  const result = await createIncidentBrief({ model, incident: INCIDENT });

  assert.equal(calls, 2);
  assert.equal(result.evidence.attempts, 2);
  assert.equal(result.evidence.retries, 1);
  assert.equal(result.evidence.outcome, "completed");
});

test("retry exhaustion returns a safe failure after exactly two model calls", { timeout: 3_000 }, async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      throw retryable503();
    },
  });
  const error = await expectIncidentError(createIncidentBrief({ model, incident: INCIDENT }), "provider_failed");

  assert.equal(calls, 2);
  assert.deepEqual(error.evidence, { attempts: 2, retries: 1, outcome: "failed" });
});

test("the request deadline stops a pending retry before a second model call", { timeout: 3_000 }, async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      throw retryable503();
    },
  });
  const error = await expectIncidentError(
    createIncidentBrief({ model, incident: INCIDENT, timeoutMs: 100 }),
    "deadline_exceeded",
  );

  assert.equal(calls, 1);
  assert.deepEqual(error.evidence, { attempts: 1, retries: 1, outcome: "cancelled" });
});

test("createIncidentBrief fails permanently without exposing provider payloads", { timeout: 1_000 }, async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      throw permanentProviderError();
    },
  });

  const error = await expectIncidentError(
    createIncidentBrief({ model, incident: INCIDENT }),
    "provider_failed",
  );

  assert.equal(calls, 1);
  assert.ok(error.evidence);
  assert.doesNotMatch(error.message, /secret-provider-payload/u);
  assert.doesNotMatch(JSON.stringify(error.evidence), /secret-provider-payload/u);
});

test("createIncidentBrief treats empty model output as terminal", { timeout: 1_000 }, async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      return textOutput(" \t\n ");
    },
  });

  const error = await expectIncidentError(
    createIncidentBrief({ model, incident: INCIDENT }),
    "invalid_output",
  );

  assert.equal(calls, 1);
  assert.ok(error.evidence);
});

test("createIncidentBrief rejects a pre-aborted caller before invoking the model", { timeout: 1_000 }, async () => {
  const controller = new AbortController();
  controller.abort(new Error("caller disconnected"));
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      return textOutput("must not run");
    },
  });

  await expectIncidentError(
    createIncidentBrief({ model, incident: INCIDENT, signal: controller.signal }),
    "cancelled",
  );

  assert.equal(calls, 0);
});

test("createIncidentBrief propagates abort when another listener stops the event", { timeout: 3_000 }, async () => {
  const controller = new AbortController();
  const stopEvent = (event) => event.stopImmediatePropagation();
  controller.signal.addEventListener("abort", stopEvent);
  let calls = 0;
  let notifyStarted;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  const model = new MockLanguageModelV4({
    doGenerate: async ({ abortSignal }) => {
      calls++;
      notifyStarted();
      return await waitForAbort(abortSignal);
    },
  });

  const pending = createIncidentBrief({ model, incident: INCIDENT, signal: controller.signal, timeoutMs: 500 });
  await started;
  assert.equal(getEventListeners(controller.signal, "abort").length, 2);
  controller.abort(new Error("caller disconnected"));

  await expectIncidentError(pending, "cancelled");
  assert.equal(calls, 1);
  assert.deepEqual(getEventListeners(controller.signal, "abort"), [stopEvent]);
});

test("createIncidentBrief shares its deadline with cooperative provider work", { timeout: 1_000 }, async () => {
  let notifyStarted;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  let providerSignal;
  const model = new MockLanguageModelV4({
    doGenerate: async ({ abortSignal }) => {
      providerSignal = abortSignal;
      notifyStarted();
      return await waitForAbort(abortSignal);
    },
  });

  const pending = createIncidentBrief({ model, incident: INCIDENT, timeoutMs: 25 });
  await started;
  const error = await expectIncidentError(pending, "deadline_exceeded");

  assert.equal(providerSignal.aborted, true);
  assert.ok(error.evidence);
});

test("createIncidentBrief rejects blank and oversized incidents before provider calls", { timeout: 1_000 }, async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls++;
      return textOutput("must not run");
    },
  });

  await expectIncidentError(
    createIncidentBrief({ model, incident: " \t\n " }),
    "invalid_input",
  );
  await expectIncidentError(
    createIncidentBrief({ model, incident: "x".repeat(8_193) }),
    "invalid_input",
  );
  await expectIncidentError(
    createIncidentBrief({ model, incident: INCIDENT, timeoutMs: 0 }),
    "invalid_input",
  );

  assert.equal(calls, 0);
});
