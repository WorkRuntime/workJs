/**
 * Runs a single incident brief from stdin using Vercel AI Gateway.
 *
 * @author Admilson B. F. Cossa
 * SPDX-License-Identifier: Apache-2.0
 */

import { addAbortSignal } from "node:stream";
import { createGateway } from "@ai-sdk/gateway";
import { createIncidentBrief, IncidentBriefError, MAX_INCIDENT_BYTES } from "./incident-brief.mjs";

// This executable owns stderr. SDK warnings can contain provider diagnostics.
globalThis.AI_SDK_LOG_WARNINGS = false;

/** @type {Partial<Record<import('./incident-brief.mjs').IncidentBriefCode, number>>} */
const exits = {
  invalid_input: 2,
  invalid_configuration: 2,
  deadline_exceeded: 124,
  cancelled: 130,
};

const cancellation = new AbortController();
const interrupt = () => cancellation.abort();
process.once("SIGINT", interrupt);
try {
  const apiKey = process.env.AI_GATEWAY_API_KEY?.trim();
  const modelId = process.env.AI_GATEWAY_MODEL?.trim();
  if (!apiKey || !modelId) {
    throw new IncidentBriefError("invalid_configuration");
  }
  if (process.stdin.isTTY) throw new IncidentBriefError("invalid_input");

  const incident = await readIncident(addAbortSignal(cancellation.signal, process.stdin));
  const gateway = createGateway({ apiKey });
  const result = await createIncidentBrief({ model: gateway(modelId), incident, signal: cancellation.signal });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const failure = error instanceof IncidentBriefError
    ? error
    : new IncidentBriefError(cancellation.signal.aborted ? "cancelled" : "internal_error");
  const { code, evidence } = failure;
  process.stderr.write(`${JSON.stringify({ code, evidence })}\n`);
  process.exitCode = exits[code] ?? 1;
} finally {
  process.off("SIGINT", interrupt);
}

/**
 * Reads at most one bounded UTF-8 incident from a pipe or redirected file.
 * @param {import('node:stream').Readable} input
 */
async function readIncident(input) {
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > MAX_INCIDENT_BYTES) throw new IncidentBriefError("invalid_input");
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
  } catch {
    throw new IncidentBriefError("invalid_input");
  }
}
