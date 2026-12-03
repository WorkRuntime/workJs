/**
 * Exercises the production Gateway transport and CLI without a remote service.
 *
 * @author Admilson B. F. Cossa
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createGateway } from "@ai-sdk/gateway";
import { createIncidentBrief, IncidentBriefError } from "../src/incident-brief.mjs";

const INCIDENT = "Queue lag recovered after rollback. The cause is unconfirmed.";
const BRIEF = "Queue lag recovered after rollback. Investigate the cause.";
const WIRE_OUTPUT = {
  content: [{ type: "text", text: BRIEF }],
  finishReason: { unified: "stop" },
  usage: { inputTokens: { total: 8 }, outputTokens: { total: 12 } },
};
const WIRE_WARNING = { type: "other", message: "Fixture provider diagnostic" };
const cliFile = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

test("the pinned Gateway transport sends exactly two HTTP requests after one 503", { timeout: 3_000 }, async () => {
  const calls = [];
  const gateway = createGateway({
    apiKey: "fixture-key",
    baseURL: "https://gateway.invalid/v4/ai",
    fetch: async (url, options) => {
      calls.push({ url, method: options.method, body: JSON.parse(options.body), signal: options.signal });
      return calls.length === 1
        ? Response.json({ error: { message: "Internal failure", type: "internal_server_error" } }, { status: 503 })
        : Response.json(WIRE_OUTPUT);
    },
  });
  const result = await createIncidentBrief({ model: gateway("fixture/brief"), incident: INCIDENT });

  assert.deepEqual(result, { text: BRIEF, evidence: { attempts: 2, retries: 1, outcome: "completed" } });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(String(call.url), "https://gateway.invalid/v4/ai/language-model");
    assert.equal(call.method, "POST");
    assert.equal(call.body.maxOutputTokens, 300);
    assert.ok(call.signal instanceof AbortSignal);
  }
});

test("a Gateway rate limit is reported after one HTTP request", { timeout: 3_000 }, async () => {
  let calls = 0;
  const gateway = createGateway({
    apiKey: "fixture-key",
    fetch: async () => {
      calls++;
      return Response.json({ error: { message: "Fixture quota detail", type: "rate_limit_exceeded" } }, {
        status: 429,
        headers: { "retry-after": "10" },
      });
    },
  });
  await assert.rejects(createIncidentBrief({ model: gateway("fixture/brief"), incident: INCIDENT }), (error) => {
    assert.ok(error instanceof IncidentBriefError);
    assert.equal(error.code, "provider_failed");
    assert.equal(error.evidence.retries, 0);
    assert.doesNotMatch(JSON.stringify(error), /Fixture quota detail/u);
    return true;
  });
  assert.equal(calls, 1);
});

test("a Gateway transport failure without an HTTP status is terminal", { timeout: 3_000 }, async () => {
  let calls = 0;
  const gateway = createGateway({
    apiKey: "fixture-key",
    fetch: async () => {
      calls++;
      throw new TypeError("Fixture transport detail");
    },
  });
  await assert.rejects(createIncidentBrief({ model: gateway("fixture/brief"), incident: INCIDENT }), (error) => {
    assert.ok(error instanceof IncidentBriefError);
    assert.equal(error.code, "provider_failed");
    assert.deepEqual(error.evidence, { attempts: 1, retries: 0, outcome: "failed" });
    assert.doesNotMatch(JSON.stringify(error), /Fixture transport detail/u);
    return true;
  });
  assert.equal(calls, 1);
});

test("the CLI consumes stdin and emits only one JSON result with a provider warning", { timeout: 5_000 }, () => {
  const child = runCli({ reply: { ...WIRE_OUTPUT, warnings: [WIRE_WARNING] } });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, "");
  assert.deepEqual(JSON.parse(child.stdout), { text: BRIEF, evidence: { attempts: 1, retries: 0, outcome: "completed" } });
});

test("the CLI emits only its JSON error when an incomplete response carries a warning", { timeout: 5_000 }, () => {
  const child = runCli({ reply: { ...WIRE_OUTPUT, finishReason: { unified: "length" }, warnings: [WIRE_WARNING] } });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.deepEqual(JSON.parse(child.stderr), {
    code: "invalid_output",
    evidence: { attempts: 1, retries: 0, outcome: "failed" },
  });
});

for (const fixture of [
  { name: "missing model", model: "", code: "invalid_configuration" },
  { name: "invalid UTF-8", input: Buffer.from([0xc3, 0x28]), code: "invalid_input" },
  { name: "oversized stdin", input: "x".repeat(8_193), code: "invalid_input" },
]) {
  test(`the CLI rejects ${fixture.name} before generation`, { timeout: 5_000 }, () => {
    const child = runCli(fixture);
    assert.equal(child.status, 2, child.stderr);
    assert.equal(child.stdout, "");
    assert.deepEqual(JSON.parse(child.stderr), { code: fixture.code });
  });
}

test("the CLI cancels while waiting for EOF without contacting the provider", { timeout: 5_000 }, async () => {
  await assertCliCancellation("stdin", { code: "cancelled" });
});

test("the CLI cancels an active Gateway request and reports its attempt", { timeout: 5_000 }, async () => {
  await assertCliCancellation("provider", {
    code: "cancelled",
    evidence: { attempts: 1, retries: 0, outcome: "cancelled" },
  });
});

async function assertCliCancellation(stage, expected) {
  const source = `
    let announced = false;
    const ready = () => {
      if (!announced) {
        announced = true;
        process.send(${JSON.stringify(stage)});
      }
    };
    if (${JSON.stringify(stage)} === 'stdin') {
      process.stdin.on('newListener', (event) => {
        if (event === 'readable') queueMicrotask(ready);
      });
    }
    globalThis.fetch = async (_url, { signal }) => {
      if (${JSON.stringify(stage)} !== 'provider') throw new Error('Unexpected fixture request');
      ready();
      return new Promise((resolve, reject) => {
        const connection = setInterval(() => {}, 1_000);
        signal.addEventListener('abort', () => {
          clearInterval(connection);
          reject(signal.reason);
        }, { once: true });
      });
    };
    if (process.platform === 'win32') {
      process.once('message', () => {
        process.disconnect();
        process.emit('SIGINT');
      });
    }
  `;
  const child = spawn(process.execPath, cliArgs(source), {
    env: cliEnv(),
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  const closed = once(child, "close");
  const timeout = AbortSignal.timeout(4_000);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  try {
    const ready = once(child, "message", { signal: timeout });
    child.stdin.write(INCIDENT);
    if (stage === "provider") child.stdin.end();
    const [observedStage] = await ready;
    assert.equal(observedStage, stage);
    // Windows translates child.kill("SIGINT") into termination. Exercise the
    // Node handler there. POSIX delivers an operating-system signal here.
    if (process.platform === "win32") child.send("interrupt");
    else assert.ok(child.kill("SIGINT"));
    await once(child, "exit", { signal: timeout });
    assert.deepEqual(await closed, [130, null]);
    assert.equal(stdout, "");
    assert.deepEqual(JSON.parse(stderr), expected);
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

function runCli({ reply = WIRE_OUTPUT, input = INCIDENT, model = "fixture/brief" } = {}) {
  // Override only the HTTP port in the child process. The CLI, Gateway SDK,
  // published WorkIt package, and response handling all run normally.
  const fetchFixture = `globalThis.fetch = async (url, options) => {
    if (!String(url).endsWith('/language-model') || options.method !== 'POST'
        || !options.body.includes(${JSON.stringify(INCIDENT)})) throw new Error('Unexpected fixture request');
    return Response.json(${JSON.stringify(reply)});
  };`;
  const child = spawnSync(process.execPath, cliArgs(fetchFixture), {
    env: cliEnv(model),
    input,
    encoding: "utf8",
    timeout: 4_000,
    windowsHide: true,
  });
  assert.ifError(child.error);
  return child;
}

function cliArgs(preload) {
  return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, cliFile];
}

function cliEnv(model = "fixture/brief") {
  return { ...process.env, NODE_OPTIONS: "", AI_GATEWAY_API_KEY: "fixture-key", AI_GATEWAY_MODEL: model };
}
