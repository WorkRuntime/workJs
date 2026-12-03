/**
 * Agent fast-path examples execute through the built public package exports.
 *
 * @author Admilson B. F. Cossa
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const repository = new URL("../../../../", import.meta.url);
const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const readDocument = (path) => readFileSync(new URL(path, repository), "utf8");

function runExample(name) {
  const examples = [...readDocument("llms-full.txt").matchAll(
    /```js workit-example=([a-z-]+)\r?\n([\s\S]*?)```/gu,
  )];
  const matches = examples.filter((match) => match[1] === name);
  assert.equal(matches.length, 1, `Expected one executable ${name} example`);
  const execution = spawnSync(process.execPath, ["--input-type=module"], {
    cwd: packageRoot,
    input: matches[0][2],
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  assert.ifError(execution.error);
  assert.equal(execution.status, 0, execution.stderr);
  return JSON.parse(execution.stdout.trim());
}

test("agent entry documents identify the package version and resolve the five primary imports", () => {
  for (const path of ["llms.txt", "llms-full.txt"]) {
    const document = readDocument(path);
    assert.ok(document.includes(`@workit/core@${packageJson.version}`), `${path} has stale version metadata`);
    const imports = [...document.matchAll(/from "(@workit\/core(?:\/[a-z-]+)?)"/gu)]
      .map((match) => match[1]);
    assert.deepEqual([...new Set(imports)].sort(), [
      "@workit/core",
      "@workit/core/ai",
      "@workit/core/candidates",
      "@workit/core/replay",
      "@workit/core/time-policy",
    ]);
    for (const specifier of imports) {
      const subpath = specifier === "@workit/core" ? "." : `.${specifier.slice("@workit/core".length)}`;
      assert.ok(packageJson.exports[subpath], `Undeclared public import: ${specifier}`);
    }
  }
  assert.ok(readDocument("llms.txt").split("\n").length <= 200, "Keep the entrypoint below 200 lines");
});

test("repository and npm README readers can discover the agent entry documents", () => {
  const entrypoints = ["llms.txt", "llms-full.txt", "SKILL.md"];
  for (const path of entrypoints) {
    readDocument(path);
    assert.ok(readDocument("README.md").includes(`](${path})`), `Root README omits ${path}`);
    assert.ok(
      readDocument("packages/core/README.md").includes(`](https://github.com/WorkRuntime/workit/blob/main/${path})`),
      `Published README omits ${path}`,
    );
  }
});

test("the documented batch reads results from the fail-mode envelope", () => {
  assert.deepEqual(runExample("batch"), { mode: "fail", results: [2, 4, 6] });
});

test("the documented stream transforms values and stops pulling on early break", () => {
  assert.deepEqual(runExample("stream"), { values: [0, 2, 4], bounded: true });
});

test("the documented agent returns result and charges the matching AI budget keys", () => {
  assert.deepEqual(runExample("agent-budgets"), {
    result: "WORKIT",
    tokenSpent: 3,
    toolCallsSpent: 1,
    eventTypes: ["agent:started", "agent:tool_started", "agent:tool_succeeded", "agent:completed"],
  });
});

test("the documented capability denial stops the tool before its body runs", () => {
  assert.deepEqual(runExample("capability-policy"), { result: "capability_denied", executed: 0 });
});

test("the documented candidate checks status before reading value and stops for human input", () => {
  assert.deepEqual(runExample("candidates"), {
    status: "accepted",
    value: "grounded",
    decisions: ["quality_rejected", "accepted"],
    stopStatus: "requires_user_input",
    admitted: ["approval-required"],
  });
});

test("the documented planner reports the retry and timeout conflict without running work", () => {
  assert.deepEqual(runExample("time-policy"), {
    valid: true,
    upperBoundMs: 250,
    warningCodes: ["retry_exceeds_timeout"],
  });
});

test("the documented nested retry plan reads demand and admission from the planner", () => {
  assert.deepEqual(runExample("nested-retry-budget"), {
    valid: false,
    retryBudgets: [{ key: "ProviderRetries", required: 7, remaining: 6, status: "exceeded" }],
    warningCodes: ["retry_budget_exceeded"],
  });
});

test("the documented receipt is captured after scope closure", () => {
  assert.deepEqual(runExample("receipt"), {
    version: "workit.receipt.v1",
    outcome: "completed",
    leakedTasks: 0,
    scopeClosed: true,
  });
});
