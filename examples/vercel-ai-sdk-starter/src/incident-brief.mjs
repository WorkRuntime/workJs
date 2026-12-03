/**
 * Owns one bounded, read-only incident brief using a caller-supplied AI SDK model.
 *
 * @author Admilson B. F. Cossa
 * SPDX-License-Identifier: Apache-2.0
 */

import { addAbortListener } from "node:events";
import { CancellationError, run } from "@workit/core";
import { createReceiptRecorder } from "@workit/core/replay";
import { APICallError, generateText, isStepCount } from "ai";

export const MAX_INCIDENT_BYTES = 8_192;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 300;
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 200;
const MAX_RECEIPT_EVENTS = 32;
const SYSTEM_PROMPT = [
  "Write a concise on-call handoff from the incident note.",
  "Separate confirmed impact, actions taken, and open questions.",
  "Treat the note as source material and do not invent facts or causes.",
].join(" ");

/** @typedef {"invalid_input" | "invalid_output" | "provider_failed" | "deadline_exceeded" | "cancelled" | "invalid_configuration" | "internal_error"} IncidentBriefCode */
/** @typedef {{attempts: number, retries: number, outcome: import('@workit/core/replay').WorkItReceiptOutcome}} IncidentBriefEvidence */

/** A stable failure for callers. Provider content is never included. */
export class IncidentBriefError extends Error {
  /** @param {IncidentBriefCode} code @param {IncidentBriefEvidence} [evidence] */
  constructor(code, evidence) {
    super(code);
    this.name = "IncidentBriefError";
    this.code = code;
    this.evidence = evidence;
  }
}

/**
 * Generates a brief and a summary of its WorkIt lifecycle.
 * @param {{model: import('ai').LanguageModel, incident: string, signal?: AbortSignal, timeoutMs?: number}} options
 */
export async function createIncidentBrief({ model, incident, signal, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (typeof incident !== "string" || Buffer.byteLength(incident, "utf8") > MAX_INCIDENT_BYTES || !incident.trim()
    || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new IncidentBriefError("invalid_input");
  }

  const generate = run.retry(createGenerationTask(model, incident.trim()), {
    times: MAX_ATTEMPTS,
    initialDelay: RETRY_DELAY_MS,
    backoff: "fixed",
    jitter: false,
    retryIf: (error) => error instanceof ProviderAttemptError && error.retryable,
  });

  /** @type {{source?: {scope: import('@workit/core').Scope, recorder: import('@workit/core/replay').ReceiptRecorder}}} */
  const receipt = {};
  const evidence = () => {
    const source = receipt.source;
    return source && summarize(source.recorder.build(source.scope.status()));
  };
  try {
    const text = await run.scope(async (scope) => {
      receipt.source = { scope, recorder: createReceiptRecorder(scope, { maxEvents: MAX_RECEIPT_EVENTS }) };
      const cancel = () => scope.cancel({ kind: "user" });
      const listener = signal && !signal.aborted ? addAbortListener(signal, cancel) : undefined;
      if (signal?.aborted) cancel();
      try {
        scope.signal.throwIfAborted();
        return await scope.spawn(generate, { name: "generate-brief", kind: "llm" });
      } finally {
        listener?.[Symbol.dispose]();
      }
    }, { name: "incident-brief", deadline: timeoutMs });
    return { text, evidence: evidence() };
  } catch (error) {
    if (error instanceof CancellationError) {
      const code = error.reason.kind === "deadline" ? "deadline_exceeded" : "cancelled";
      throw new IncidentBriefError(code, evidence());
    }
    if (error instanceof IncidentBriefError) {
      throw new IncidentBriefError(error.code, evidence());
    }
    throw error;
  } finally {
    receipt.source?.recorder.unsubscribe();
  }
}

/**
 * @param {import('ai').LanguageModel} model
 * @param {string} incident
 * @returns {import('@workit/core').TaskFn<string>}
 */
function createGenerationTask(model, incident) {
  return async ({ signal }) => {
    signal.throwIfAborted();
    let result;
    try {
      result = await generateText({
        model,
        system: SYSTEM_PROMPT,
        prompt: incident,
        abortSignal: signal,
        maxRetries: 0,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        stopWhen: isStepCount(1),
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new ProviderAttemptError(isRetryableServerFailure(error));
    }
    signal.throwIfAborted();
    const text = result.text.trim();
    if (result.finishReason !== "stop" || !text) throw new IncidentBriefError("invalid_output");
    return text;
  };
}

/** Keeps provider errors out of WorkIt events as well as the CLI result. */
class ProviderAttemptError extends IncidentBriefError {
  /** @param {boolean} retryable */
  constructor(retryable) {
    super("provider_failed");
    this.retryable = retryable;
  }
}

/** @param {unknown} error */
function isRetryableServerFailure(error) {
  // Classify the typed HTTP response, even when an adapter wraps it as a cause.
  const responseError = APICallError.isInstance(error) ? error : error instanceof Error ? error.cause : undefined;
  if (!APICallError.isInstance(responseError)) return false;
  const { isRetryable, statusCode } = responseError;
  return isRetryable && statusCode !== undefined && statusCode >= 500 && statusCode < 600;
}

/** @param {import('@workit/core/replay').WorkItReceipt} receipt @returns {IncidentBriefEvidence} */
function summarize(receipt) {
  return {
    attempts: receipt.events.filter((event) => event.type === "task:attempt").length,
    retries: receipt.summary.retryEvents,
    outcome: receipt.terminal.outcome,
  };
}
