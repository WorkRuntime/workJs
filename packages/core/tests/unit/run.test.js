/**
 * Run namespace tests - verifies composition helpers against the scope engine.
 *
 * @author Admilson B. F. Cossa
 * SPDX-License-Identifier: Apache-2.0
 */

import { test } from "vitest";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
  run,
  createBudget,
  createContextKey,
  group,
  BudgetExceededError,
  CancellationError,
  TimeoutError,
  WorkAggregateError,
} from "../../dist/index.js";

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });

test("run.all preserves result order and cancels siblings on failure", async () => {
  let slowCancelled = false;

  await assert.rejects(
    run.all([
      async () => "a",
      async () => {
        await sleep(20);
        throw new Error("boom");
      },
      async (ctx) => {
        try {
          await sleep(1000, ctx.signal);
          return "never";
        } catch (err) {
          slowCancelled = err instanceof CancellationError
            && err.reason.kind === "sibling_failed";
          throw err;
        }
      },
    ]),
    /boom/
  );

  assert.equal(slowCancelled, true);
  assert.deepEqual(await run.all([async () => "x", async () => "y"]), ["x", "y"]);
});

test("run.race returns first settlement and cancels losers", async () => {
  let loserCancelled = false;

  const result = await run.race([
    async (ctx) => {
      try {
        await sleep(1000, ctx.signal);
        return "slow";
      } catch (err) {
        loserCancelled = err instanceof CancellationError
          && err.reason.kind === "race_lost";
        throw err;
      }
    },
    async () => "fast",
  ]);

  assert.equal(result, "fast");
  assert.equal(loserCancelled, true);
});

test("run.race preserves a synchronous first failure and cancels its sibling", async () => {
  const failure = new Error("first candidate failed");
  let siblingSignal;

  await assert.rejects(run.race([
    () => { throw failure; },
    (ctx) => {
      siblingSignal = ctx.signal;
      return sleep(1_000, ctx.signal);
    },
  ]), (error) => error === failure);

  assert.ok(siblingSignal?.aborted);
  assert.ok(siblingSignal.reason instanceof CancellationError);
});

test("run.any returns first success and rejects with aggregate when all fail", async () => {
  let loserCancellation;
  const result = await run.any([
    async () => { throw new Error("a"); },
    async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return "ok";
    },
    async (ctx) => {
      try {
        await sleep(1_000, ctx.signal);
        return "late";
      } catch (error) {
        loserCancellation = error;
        throw error;
      }
    },
  ]);

  assert.equal(result, "ok");
  assert.ok(loserCancellation instanceof CancellationError);
  assert.equal(loserCancellation.reason.kind, "race_lost");
  await assert.rejects(
    run.any([async () => { throw new Error("a"); }]),
    WorkAggregateError
  );
});

test("run.any preserves the parent scope cancellation reason", async () => {
  await assert.rejects(
    group(async (task) => {
      let scope;
      await task(async (ctx) => {
        scope = ctx.scope;
      });

      const handle = task(async () => run.any([
        async (ctx) => {
          await sleep(1_000, ctx.signal);
          return "late-a";
        },
        async (ctx) => {
          await sleep(1_000, ctx.signal);
          return "late-b";
        },
      ]));

      await sleep(5);
      scope.cancel("any-parent-cancel");
      await handle;
    }),
    (err) => err instanceof CancellationError
      && err.reason.kind === "manual"
      && err.reason.tag === "any-parent-cancel"
  );
});

test("run.retry retries non-cancellation failures and respects times", async () => {
  let attempts = 0;
  const flaky = run.retry(async () => {
    attempts++;
    if (attempts < 3) throw new Error("try again");
    return "done";
  }, { times: 3, initialDelay: 1, maxDelay: 1, jitter: false });

  assert.equal(await run.group(async (task) => task(flaky)), "done");
  assert.equal(attempts, 3);
});

test("run.retry rejects unsafe retry attempt counts at the policy boundary", async () => {
  assert.throws(
    () => run.retry(async () => "never", { times: 1_000_000 }),
    /retry attempts/
  );

  await assert.rejects(
    run.group(async (task) => {
      await task(async () => "never", { retry: { times: 1_000_000 } });
    }),
    /must use run.retry/
  );
});

test("run.timeout rejects with TimeoutError", async () => {
  await assert.rejects(
    run.group(async (task) => task(run.timeout(async (ctx) => {
      await sleep(1000, ctx.signal);
      return "late";
    }, 10))),
    TimeoutError
  );
});

test("run.uncancellable delays parent cancellation and rethrows it after completion", async () => {
  const events = [];

  await assert.rejects(
    run.group(async (task) => {
      await task(run.uncancellable(async (ctx) => {
        events.push("started");
        ctx.scope.cancel("outer-cancel");
        await sleep(5, ctx.signal);
        events.push("finished");
        return "done";
      }, { timeout: 100 }));
    }),
    (err) => err instanceof CancellationError
      && err.reason.kind === "manual"
      && err.reason.tag === "outer-cancel"
  );

  assert.deepEqual(events, ["started", "finished"]);
});

test("run.uncancellable returns normally without parent cancellation", async () => {
  const result = await run.group(async (task) => {
    return await task(run.uncancellable(async () => "done", { timeout: 100 }));
  });

  assert.equal(result, "done");
});

test("run.uncancellable observes pre-aborted task signals", async () => {
  const controller = new AbortController();
  controller.abort(new CancellationError({ kind: "manual", tag: "pre-start" }));
  const shielded = run.uncancellable(async () => "done", { timeout: 100 });

  await assert.rejects(
    shielded({
      signal: controller.signal,
      id: "task-pre-aborted-uncancellable",
      name: "pre-aborted-uncancellable",
      kind: "io",
      attempt: 1,
      scope: {},
      context: {},
      report() {},
      log: { info() {}, warn() {}, error() {} },
      defer() {},
      consume() {},
    }),
    (err) => err instanceof CancellationError
      && err.reason.kind === "manual"
      && err.reason.tag === "pre-start"
  );
});

test("run.uncancellable timeout bounds the shield and aborts the inner signal", async () => {
  let innerReason;

  await assert.rejects(
    run.group(async (task) => task(run.uncancellable(async (ctx) => {
      try {
        await sleep(1_000, ctx.signal);
      } catch (err) {
        innerReason = err;
        throw err;
      }
    }, { timeout: 5 }))),
    TimeoutError
  );

  assert.ok(innerReason instanceof TimeoutError);
});

test("run.uncancellable requires a positive timeout", () => {
  assert.throws(() => run.uncancellable(async () => "never"), /timeout/);
  assert.throws(() => run.uncancellable(async () => "never", { timeout: 0 }), /timeout/);
});

test("run.deadline rejects when the deadline is reached", async () => {
  await assert.rejects(
    run.group(async (task) => task(run.deadline(async (ctx) => {
      await sleep(1000, ctx.signal);
      return "late";
    }, Date.now() + 10))),
    TimeoutError
  );
});

test("run.pool enforces concurrency and preserves order", async () => {
  let active = 0;
  let maxActive = 0;
  const tasks = Array.from({ length: 6 }, (_, index) => async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(10);
    active--;
    return index;
  });

  assert.deepEqual(await run.pool(2, tasks), [0, 1, 2, 3, 4, 5]);
  assert.equal(maxActive, 2);
});

test("run.context.with binds context to nested work", async () => {
  const User = createContextKey("User");
  const value = await run.context.with(User, "Admilson", async () => {
    return await run.group(async (task) => task(async () => run.context.get(User)));
  });

  assert.equal(value, "Admilson");
});

test("run.fallback uses secondary task after primary failure", async () => {
  const wrapped = run.fallback(
    async () => { throw new Error("primary failed"); },
    async () => "secondary"
  );

  assert.equal(await run.group(async (task) => task(wrapped)), "secondary");
});

test("run.bracket releases acquired resources exactly once on success and failure", async () => {
  const released = [];

  const successful = run.bracket(
    async () => "success-resource",
    async (resource) => `used:${resource}`,
    async (resource) => {
      released.push(resource);
    }
  );

  assert.equal(await run.group(async (task) => task(successful)), "used:success-resource");
  assert.deepEqual(released, ["success-resource"]);

  const failing = run.bracket(
    async () => "failing-resource",
    async () => {
      throw new Error("use failed");
    },
    async (resource) => {
      released.push(resource);
    }
  );

  await assert.rejects(run.group(async (task) => task(failing)), /use failed/);
  assert.deepEqual(released, ["success-resource", "failing-resource"]);

  const acquireFailed = run.bracket(
    async () => {
      throw new Error("acquire failed");
    },
    async () => "never",
    async () => {
      released.push("must-not-release");
    }
  );

  await assert.rejects(run.group(async (task) => task(acquireFailed)), /acquire failed/);
  assert.deepEqual(released, ["success-resource", "failing-resource"]);
});

test("run.bracket releases on cancellation using bounded cleanup semantics", async () => {
  const events = [];
  const released = [];

  await assert.rejects(
    run.group(async (task) => {
      await task(async (ctx) => {
        ctx.scope.onEvent((event) => events.push(event));
      });
      await task(run.timeout(run.bracket(
        async () => "cancelled-resource",
        async (_resource, ctx) => {
          await sleep(1_000, ctx.signal);
          return "late";
        },
        async (resource) => {
          released.push(resource);
        }
      ), 5));
    }),
    TimeoutError
  );

  assert.deepEqual(released, ["cancelled-resource"]);
  assert.ok(!events.some((event) => event.type === "task:cleanup_failed"));
});

test("run.bracket emits cleanup timeout when release does not settle", async () => {
  const events = [];

  await run.group(async (task) => {
    await task(async (ctx) => {
      ctx.scope.onEvent((event) => events.push(event));
    });
    assert.equal(await task(run.bracket(
      async () => "resource",
      async () => "value",
      async () => {
        await new Promise(() => {});
      },
      { timeout: 5 }
    )), "value");
  });

  assert.ok(events.some((event) => event.type === "task:cleanup_timeout" && event.timeoutMs === 5));
});

test("run.hedge starts delayed attempts only while unsettled", async () => {
  let attempts = 0;

  const wrapped = run.hedge(async () => {
    attempts++;
    return "first";
  }, { after: 20, max: 3 });

  assert.equal(await run.group(async (task) => task(wrapped)), "first");
  await sleep(60);
  assert.equal(attempts, 1);
});

test("run.circuitBreaker opens after repeated failures and recovers after reset", async () => {
  let calls = 0;
  const wrapped = run.circuitBreaker(async () => {
    calls++;
    if (calls <= 2) throw new Error("backend down");
    return "ok";
  }, { failureThreshold: 2, resetAfter: 20 });

  await assert.rejects(run.group(async (task) => task(wrapped)), /backend down/);
  await assert.rejects(run.group(async (task) => task(wrapped)), /backend down/);
  await assert.rejects(run.group(async (task) => task(wrapped)), /Circuit open/);
  await sleep(30);
  assert.equal(await run.group(async (task) => task(wrapped)), "ok");
});

test("run.circuitBreaker resets closed-state failures after success", async () => {
  let calls = 0;
  const wrapped = run.circuitBreaker(async () => {
    calls++;
    if (calls === 1 || calls === 3) throw new Error(`transient ${calls}`);
    return `ok-${calls}`;
  }, { failureThreshold: 2, resetAfter: 20 });

  await assert.rejects(run.group(async (task) => task(wrapped)), /transient 1/);
  assert.equal(await run.group(async (task) => task(wrapped)), "ok-2");
  await assert.rejects(run.group(async (task) => task(wrapped)), /transient 3/);
  assert.equal(await run.group(async (task) => task(wrapped)), "ok-4");
});

test("run.circuitBreaker admits one half-open probe under concurrent pressure", async () => {
  let probes = 0;
  const wrapped = run.circuitBreaker(async (ctx) => {
    probes++;
    if (probes === 1) throw new Error("open breaker");
    await sleep(20, ctx.signal);
    return "probe-ok";
  }, { failureThreshold: 1, resetAfter: 1, halfOpenMaxCalls: 1 });

  await assert.rejects(run.group(async (task) => task(wrapped)), /open breaker/);
  await sleep(5);

  const settled = await run.allSettled(Array.from({ length: 100 }, () => wrapped));
  assert.equal(settled.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(settled.filter((item) => item.status === "rejected").length, 99);
  assert.equal(probes, 2);
});

test("run.circuitBreaker reopens when any admitted half-open probe fails", async () => {
  let calls = 0;
  const wrapped = run.circuitBreaker(async (ctx) => {
    calls++;
    if (calls <= 3) throw new Error(`opening failure ${calls}`);
    if (calls === 4) {
      await sleep(1, ctx.signal);
      return "half-open-success";
    }
    if (calls === 5) {
      await sleep(20, ctx.signal);
      throw new Error("half-open-failure");
    }
    return "must-not-pass";
  }, { failureThreshold: 3, resetAfter: 50, halfOpenMaxCalls: 2 });

  await assert.rejects(run.group(async (task) => task(wrapped)), /opening failure 1/);
  await assert.rejects(run.group(async (task) => task(wrapped)), /opening failure 2/);
  await assert.rejects(run.group(async (task) => task(wrapped)), /opening failure 3/);
  await sleep(60);

  const probes = await run.allSettled([wrapped, wrapped]);
  assert.deepEqual(probes.map((item) => item.status), ["fulfilled", "rejected"]);
  await assert.rejects(run.group(async (task) => task(wrapped)), /Circuit open/);
});

test("run.circuitBreaker ignores stale half-open success after a probe failure", async () => {
  let calls = 0;
  const wrapped = run.circuitBreaker(async (ctx) => {
    calls++;
    if (calls <= 3) throw new Error(`opening failure ${calls}`);
    if (calls === 4) {
      await sleep(1, ctx.signal);
      throw new Error("half-open-failure");
    }
    if (calls === 5) {
      await sleep(20, ctx.signal);
      return "stale-success";
    }
    return "must-not-pass";
  }, { failureThreshold: 3, resetAfter: 50, halfOpenMaxCalls: 2 });

  await assert.rejects(run.group(async (task) => task(wrapped)), /opening failure 1/);
  await assert.rejects(run.group(async (task) => task(wrapped)), /opening failure 2/);
  await assert.rejects(run.group(async (task) => task(wrapped)), /opening failure 3/);
  await sleep(60);

  const probes = await run.allSettled([wrapped, wrapped]);
  assert.deepEqual(probes.map((item) => item.status), ["rejected", "fulfilled"]);
  await assert.rejects(run.group(async (task) => task(wrapped)), /Circuit open/);
});

test("run.circuitBreaker ignores stale closed-call success after another call opens it", async () => {
  let calls = 0;
  const wrapped = run.circuitBreaker(async (ctx) => {
    calls++;
    if (calls === 1) {
      await sleep(30, ctx.signal);
      return "late-success";
    }
    throw new Error("fast-failure");
  }, { failureThreshold: 1, resetAfter: 5_000 });

  const settled = await run.allSettled([wrapped, wrapped]);
  assert.deepEqual(settled.map((item) => item.status), ["fulfilled", "rejected"]);
  await assert.rejects(run.group(async (task) => task(wrapped)), /Circuit open/);
});

test("run.circuitBreaker ignores stale closed-call failure after another call opens it", async () => {
  let calls = 0;
  const wrapped = run.circuitBreaker(async (ctx) => {
    calls++;
    if (calls === 1) await sleep(30, ctx.signal);
    throw new Error(`failure-${calls}`);
  }, { failureThreshold: 1, resetAfter: 5_000 });

  const settled = await run.allSettled([wrapped, wrapped]);
  assert.deepEqual(settled.map((item) => item.status), ["rejected", "rejected"]);
  await assert.rejects(run.group(async (task) => task(wrapped)), /Circuit open/);
});

test("run.circuitBreaker ignores stale half-open failure after a newer recovery epoch", async () => {
  let calls = 0;
  const wrapped = run.circuitBreaker(async (ctx) => {
    calls++;
    if (calls === 1) throw new Error("opening failure");
    if (calls === 2) throw new Error("fast half-open failure");
    if (calls === 3) {
      await sleep(40, ctx.signal);
      throw new Error("stale half-open failure");
    }
    return `fresh-success-${calls}`;
  }, { failureThreshold: 1, resetAfter: 5, halfOpenMaxCalls: 2 });

  await assert.rejects(run.group(async (task) => task(wrapped)), /opening failure/);
  await sleep(10);

  const fastFailure = run.group(async (task) => task(wrapped));
  const staleFailure = run.group(async (task) => task(wrapped));
  await assert.rejects(fastFailure, /fast half-open failure/);

  await sleep(10);
  assert.equal(await run.group(async (task) => task(wrapped)), "fresh-success-4");
  await assert.rejects(staleFailure, /stale half-open failure/);
  assert.equal(await run.group(async (task) => task(wrapped)), "fresh-success-5");
});

test("run.background requires a scope and keeps work owned by that scope", async () => {
  await assert.rejects(
    async () => run.background(async () => "outside"),
    /requires an active WorkIt scope/
  );

  let completed = false;
  await run.group(async () => {
    run.background(async (ctx) => {
      await sleep(20, ctx.signal);
      completed = true;
    });
  });

  assert.equal(completed, true);
});

test("run.detached does not delay the active scope", async () => {
  let completed = false;
  let handle;
  const start = Date.now();

  await run.group(async () => {
    handle = run.detached(async () => {
      await sleep(80);
      completed = true;
    });
  });

  assert.ok(Date.now() - start < 70);
  assert.equal(completed, false);
  await handle;
  assert.equal(completed, true);
});

test("run.detached can be bounded by maxLifetime for non-cooperative work", async () => {
  const handle = run.detached(async () => {
    await new Promise(() => {});
  }, { maxLifetime: 10 });

  await assert.rejects(handle, TimeoutError);
  assert.equal(handle.status, "failed");

  const unbounded = run.detached(async () => "unbounded-ok", {
    name: "unbounded-detached",
    maxLifetime: false,
    cleanupTimeout: 5,
  });
  assert.equal(await unbounded, "unbounded-ok");
  assert.equal(unbounded.name, "unbounded-detached");
});

test("background timeout is a failed background task, not scope cancellation", async () => {
  const events = [];

  const result = await run.group(async (task) => {
    await task(async (ctx) => {
      ctx.scope.onEvent((event) => events.push(event));
    });
    run.background(run.timeout(async (ctx) => {
      await sleep(1_000, ctx.signal);
      return "late";
    }, 5));
    return "scope-result";
  });

  assert.equal(result, "scope-result");
  assert.ok(events.some((event) => event.type === "task:failed" && event.error instanceof TimeoutError));
  assert.ok(!events.some((event) => event.type === "scope:closing" && event.reason === "cancelled"));
});

test("run.context.budget returns undefined when no budget is installed", () => {
  assert.equal(run.context.budget({ name: "MissingBudget" }), undefined);
});

test("run.context.budget preserves optional unit shape", async () => {
  const UnitlessBudget = createContextKey("UnitlessBudget");
  let snapshot;

  await run.context.with(UnitlessBudget, { spent: 0, limit: 2 }, async () => {
    await run.group(async (task) => {
      await task(async (ctx) => {
        ctx.consume(UnitlessBudget, 1);
      });
    });
    snapshot = run.context.budget(UnitlessBudget);
  });

  assert.deepEqual(snapshot, { spent: 1, limit: 2 });
});

test("run.supervise restarts failures within the restart window", async () => {
  let attempts = 0;
  const handle = run.supervise(async () => {
    attempts++;
    if (attempts < 3) throw new Error("restart me");
    return "stable";
  }, { maxRestarts: 3, backoff: () => 1 });

  assert.equal(await handle, "stable");
  assert.equal(attempts, 3);
});

test("task options support idempotency and reject runtime policy shortcuts", async () => {
  let idempotentExecutions = 0;

  const result = await run.group(async (task) => {
    const first = task(async () => {
      idempotentExecutions++;
      return "same-result";
    }, { name: "same-a", idempotencyKey: "upload:1" });

    const second = task(async () => {
      idempotentExecutions++;
      return "wrong-result";
    }, { name: "same-b", idempotencyKey: "upload:1" });

    return [await first, await second];
  });

  assert.deepEqual(result, ["same-result", "same-result"]);
  assert.equal(idempotentExecutions, 1);

  const afterSettlement = await taskAfterIdempotencySettlement();
  assert.deepEqual(afterSettlement, ["after-first", "after-second"]);

  await assert.rejects(
    run.group(async (task) => task(async () => "bad", { retry: 2 })),
    /must use run.retry/
  );

  await assert.rejects(
    run.group(async (task) => task(async () => "bad", { timeout: 1 })),
    /must use run.retry/
  );

  await assert.rejects(
    run.group(async (task) => task(async () => "bad", { deadline: Date.now() + 1 })),
    /must use run.retry/
  );
});

async function taskAfterIdempotencySettlement() {
  const executions = [];
  return await run.group(async (task) => {
    const first = await task(async () => {
      executions.push("after-first");
      return "first";
    }, { idempotencyKey: "upload:after-settlement" });

    const second = await task(async () => {
      executions.push("after-second");
      return "second";
    }, { idempotencyKey: "upload:after-settlement" });

    assert.deepEqual([first, second], ["first", "second"]);
    return executions;
  });
}

test("run.retry policies cover cancel-aware delay and backoff branches", async () => {
  let fixedAttempts = 0;
  assert.equal(await run.group(async (task) => task(run.retry(async () => {
    fixedAttempts++;
    if (fixedAttempts < 2) throw new Error("fixed retry");
    return "fixed";
  }, { times: 2, backoff: "fixed", initialDelay: 1, maxDelay: 1, jitter: false }))), "fixed");

  let numericAttempts = 0;
  assert.equal(await run.group(async (task) => task(run.retry(async () => {
    numericAttempts++;
    if (numericAttempts < 2) throw new Error("numeric retry");
    return "numeric";
  }, 2))), "numeric");

  let linearAttempts = 0;
  assert.equal(await run.group(async (task) => task(run.retry(async () => {
    linearAttempts++;
    if (linearAttempts < 2) throw new Error("linear retry");
    return "linear";
  }, { times: 2, backoff: "linear", initialDelay: 1, maxDelay: 1, jitter: false }))), "linear");

  let functionAttempts = 0;
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    assert.equal(await run.group(async (task) => task(run.retry(async () => {
      functionAttempts++;
      if (functionAttempts < 2) throw new Error("function retry");
      return "function";
    }, { times: 2, backoff: () => 1, initialDelay: 1, maxDelay: 1, jitter: true }))), "function");
  } finally {
    Math.random = originalRandom;
  }

  await assert.rejects(
    run.group(async (task) => {
      await task(run.retry(async (ctx) => {
        ctx.scope.cancel("already-aborted-retry-delay");
        throw new Error("delay sees aborted signal");
      }, { times: 2, initialDelay: 1, maxDelay: 1, jitter: false }));
    }),
    CancellationError
  );

  let noRetryAttempts = 0;
  await assert.rejects(
    run.group(async (task) => task(run.retry(async () => {
      noRetryAttempts++;
      throw new Error("run retryIf false");
    }, { times: 2, retryIf: () => false }))),
    /run retryIf false/
  );
  assert.equal(noRetryAttempts, 1);

  let cancellationAttempts = 0;
  await assert.rejects(
    run.group(async (task) => task(run.retry(async () => {
      cancellationAttempts++;
      throw new CancellationError({ kind: "manual", tag: "task-option-cancel" });
    }, 2))),
    CancellationError
  );
  assert.equal(cancellationAttempts, 1);

  await assert.rejects(
    run.group(async (task) => {
      const handle = task(run.retry(async () => {
        throw new Error("delay is cancelled while sleeping");
      }, { times: 2, initialDelay: 50, maxDelay: 50, jitter: false }));
      await sleep(5);
      handle.cancel("cancel-retry-delay");
      await handle;
    }),
    CancellationError
  );
});

test("task context exposes the earliest deadline inherited through nested scopes", async () => {
  let parentDeadline;
  let childDeadline;

  const observed = await run.scope(async (parent) => {
    parent.deadline(4_000);
    parentDeadline = parent.status().deadlineAt;

    const inherited = await run.scope(async (child) => {
      child.deadline(8_000);
      return child.spawn(async (ctx) => ctx.deadlineAt);
    });

    const narrowed = await run.scope(async (child) => {
      child.deadline(1_000);
      childDeadline = child.status().deadlineAt;
      return child.spawn(async (ctx) => ctx.deadlineAt);
    });

    return [inherited, narrowed];
  });

  assert.deepEqual(observed, [parentDeadline, childDeadline]);
  assert.ok(childDeadline < parentDeadline);
  assert.equal(await run.group(async (task) => task(async (ctx) => ctx.deadlineAt)), undefined);
});

test("scope deadlines can only tighten and clear their timer when the scope closes", async () => {
  const observed = await run.scope(async (scope) => {
    scope.deadline(2_000);
    const first = scope.status().deadlineAt;
    scope.deadline(4_000);
    const unchanged = scope.status().deadlineAt;
    scope.deadline(1_000);
    const tightened = scope.status().deadlineAt;
    return { first, unchanged, tightened };
  });

  assert.equal(observed.unchanged, observed.first);
  assert.ok(observed.tightened < observed.first);
});

test("deadline introspection composes through deadline, retry, fallback, and hedge", async () => {
  const deadlineAt = Date.now() + 2_000;
  const observed = [];
  let retryAttempts = 0;

  await run.group(async (task) => {
    await task(run.deadline(run.retry(async (ctx) => {
      observed.push(ctx.deadlineAt);
      retryAttempts++;
      if (retryAttempts === 1) throw new Error("retry once");
      return "retried";
    }, { times: 2, initialDelay: 0 }), deadlineAt));

    await task(run.deadline(run.fallback(
      async (ctx) => {
        observed.push(ctx.deadlineAt);
        throw new Error("use fallback");
      },
      async (ctx) => {
        observed.push(ctx.deadlineAt);
        return "fallback";
      }
    ), deadlineAt));

    await task(run.deadline(run.hedge(async (ctx) => {
      observed.push(ctx.deadlineAt);
      if (ctx.attempt === 1) await sleep(20, ctx.signal);
      return ctx.attempt;
    }, { after: 1, max: 2 }), deadlineAt));
  });

  assert.ok(observed.length >= 5);
  assert.ok(observed.every((value) => value === deadlineAt));

  let scopeDeadline;
  const inherited = await run.scope(async (scope) => {
    scope.deadline(1_000);
    scopeDeadline = scope.status().deadlineAt;
    return scope.spawn(run.deadline(async (ctx) => ctx.deadlineAt, Date.now() + 2_000));
  });
  assert.equal(inherited, scopeDeadline);
});

test("retry budget is shared and charged before each additional attempt", async () => {
  const RetryBudget = createBudget("RetryBudget", { unit: "retries" });
  let firstTaskAttempts = 0;
  let secondTaskAttempts = 0;

  await assert.rejects(
    run.context.with(RetryBudget, { limit: 1, spent: 0, unit: "retries" }, async () => {
      await run.group(async (task) => {
        await task(run.retry(async () => {
          firstTaskAttempts++;
          if (firstTaskAttempts === 1) throw new Error("retry first task");
          return "first complete";
        }, { times: 2, initialDelay: 0, retryBudget: RetryBudget }));

        await task(run.retry(async () => {
          secondTaskAttempts++;
          throw new Error("retry second task");
        }, { times: 3, initialDelay: 0, retryBudget: RetryBudget }));
      });
    }),
    (error) => error instanceof BudgetExceededError
      && error.budgetKey === "RetryBudget"
      && error.attempted === 1
  );

  assert.equal(firstTaskAttempts, 2);
  assert.equal(secondTaskAttempts, 1);
});

test("retry emits one generic terminal lifecycle event for every admitted attempt", async () => {
  const events = [];
  let calls = 0;

  await run.scope(async (scope) => {
    const unsubscribe = scope.onEvent((event) => events.push(event));
    try {
      await scope.spawn(run.retry(async () => {
        calls++;
        if (calls === 1) throw new Error("retry");
        return "ok";
      }, { times: 2, initialDelay: 0 }));
    } finally {
      unsubscribe();
    }
  });

  const attempts = events.filter((event) => event.type === "task:attempt");
  assert.deepEqual(attempts.map((event) => [event.attempt, event.outcome]), [
    [1, "failed"],
    [2, "succeeded"],
  ]);
  assert.ok(attempts.every((event) =>
    event.durationMs >= 0
    && event.durationMs <= event.at
  ));
});

test("nested retries keep generic task attempt ownership at the outer boundary", async () => {
  const events = [];
  let leafCalls = 0;

  const result = await run.scope(async (scope) => {
    const unsubscribe = scope.onEvent((event) => events.push(event));
    try {
      return await scope.spawn(run.retry(
        run.retry(async () => {
          leafCalls++;
          if (leafCalls < 4) throw new Error("retry nested task");
          return "ok";
        }, { times: 2, initialDelay: 0 }),
        { times: 2, initialDelay: 0 },
      ));
    } finally {
      unsubscribe();
    }
  });

  assert.equal(result, "ok");
  assert.equal(leafCalls, 4);
  assert.deepEqual(
    events
      .filter((event) => event.type === "task:attempt")
      .map((event) => [event.attempt, event.outcome]),
    [
      [1, "failed"],
      [2, "succeeded"],
    ],
  );
});

test("retry budget is not charged when retry policy rejects another attempt", async () => {
  const RetryBudget = createBudget("RejectedRetryBudget", { unit: "retries" });
  let attempts = 0;

  await assert.rejects(
    run.context.with(RetryBudget, { limit: 0, spent: 0, unit: "retries" }, async () =>
      run.group(async (task) => task(run.retry(async () => {
        attempts++;
        throw new Error("terminal");
      }, { times: 3, retryIf: () => false, retryBudget: RetryBudget })))
    ),
    /terminal/
  );

  assert.equal(attempts, 1);
});

test("retry budget must be installed before a retry is admitted", async () => {
  const RetryBudget = createBudget("MissingRetryBudget", { unit: "retries" });
  let attempts = 0;

  await assert.rejects(
    run.group(async (task) => task(run.retry(async () => {
      attempts++;
      throw new Error("retry");
    }, { times: 2, retryBudget: RetryBudget }))),
    /Budget "MissingRetryBudget" not set in scope/
  );

  assert.equal(attempts, 1);
});

test("run.retry snapshots its retry budget policy at construction", async () => {
  const OriginalBudget = createBudget("OriginalRetryBudget", { unit: "retries" });
  const MutatedBudget = createBudget("MutatedRetryBudget", { unit: "retries" });
  const policy = { times: 2, initialDelay: 0, retryBudget: OriginalBudget };
  let attempts = 0;
  const wrapped = run.retry(async () => {
    attempts++;
    if (attempts === 1) throw new Error("retry");
    return "ok";
  }, policy);
  policy.retryBudget = MutatedBudget;

  const result = await run.context.with(
    OriginalBudget,
    { limit: 1, spent: 0, unit: "retries" },
    async () => run.group(async (task) => task(wrapped)),
  );

  assert.equal(result, "ok");
  assert.equal(attempts, 2);
});

test("retry delay listeners are removed after completed sleeps", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const retrying = run.retry(async () => {
    attempts++;
    if (attempts === 1) throw new Error("retry with delay");
    return "ok";
  }, { times: 2, initialDelay: 1, maxDelay: 1, jitter: false });

  assert.equal(await retrying({
    signal: controller.signal,
    id: "task-listener-check",
    name: "listener-check",
    kind: "io",
    attempt: 1,
    scope: {},
    context: {},
    report() {},
    log: { info() {}, warn() {}, error() {} },
    defer() {},
    consume() {},
  }), "ok");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);

  let taskSignal;
  let taskAttempts = 0;
  await run.group(async (task) => {
    await task(run.retry(async (ctx) => {
      taskAttempts++;
      taskSignal = ctx.signal;
      if (taskAttempts === 1) throw new Error("scoped retry");
      return "task-ok";
    }, { times: 2, initialDelay: 1, maxDelay: 1, jitter: false })).catch(() => undefined);
  });
  assert.equal(getEventListeners(taskSignal, "abort").length, 0);
});

test("run.retry removes abort listeners when delay sleep is cancelled", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const retrying = run.retry(async () => {
    attempts++;
    throw new Error("wait for cancellation");
  }, { times: 2, initialDelay: 50, maxDelay: 50, jitter: false });

  setTimeout(() => controller.abort(new CancellationError({ kind: "manual", tag: "direct-retry-abort" })), 5);

  await assert.rejects(
    retrying({
      signal: controller.signal,
      id: "task-direct-retry-abort",
      name: "direct-retry-abort",
      kind: "io",
      attempt: 1,
      scope: {},
      context: {},
      report() {},
      log: { info() {}, warn() {}, error() {} },
      defer() {},
      consume() {},
    }),
    (err) => err instanceof CancellationError
      && err.reason.kind === "manual"
      && err.reason.tag === "direct-retry-abort"
  );
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(attempts, 1);
});
