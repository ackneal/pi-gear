import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { TaskController } from "../src/tasks/controller.ts";
import type { ResolvedAgentDefinition } from "../src/agents/resolver.ts";
import type { SubagentTaskResult } from "../src/tasks/session-runner.ts";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

function createMockProfile(id = "worker"): ResolvedAgentDefinition {
  return {
    id,
    label: "Worker",
    description: "Test worker",
    promptGuidelines: Object.freeze([]),
    appendPrompt: "",
    deniedTools: Object.freeze([]),
    deniedSkills: Object.freeze([]),
    mcpServers: Object.freeze({}),
    subagents: Object.freeze({ maxDepth: 2, maxConcurrent: 2 }),
    supervision: Object.freeze({ wakeOn: Object.freeze(new Set<"completed" | "failed" | "needs_input" | "stalled">()) }),
  };
}

function registryFixture(t: TestContext): TaskController {
  const registry = new TaskController({
    createRunner: ({ signal }) => ({
      run: async () => new Promise<SubagentTaskResult>((resolve) => {
        assert.ok(signal);
        const finish = () => resolve({
          status: "aborted",
          error: signal.reason instanceof Error ? signal.reason.message : String(signal.reason),
          turns: 0, durationMs: 0,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cost: 0 },
        });
        if (signal.aborted) finish();
        else signal.addEventListener("abort", finish, { once: true });
      }),
    }),
  });
  t.after(() => registry.shutdown());
  return registry;
}

test("TaskController snapshots wake settings independently for the same agent", async () => {
  const wakeOn = new Set<"completed" | "failed">(["completed"]);
  const profile = { ...createMockProfile(), supervision: { wakeOn } };
  const registry = new TaskController({ createRunner: () => ({ run: async () => ({
    status: "completed", result: "done", turns: 1, durationMs: 1,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cost: 0 },
  }) }) });
  try {
    const tasks = [];
    for (const triggers of [["completed"], ["failed"], []] as const) {
      wakeOn.clear();
      for (const trigger of triggers) wakeOn.add(trigger);
      const task = registry.spawn({ agent: profile, task: "Work" });
      await registry.wait(task.id);
      tasks.push(task);
    }
    wakeOn.add("completed");
    assert.deepEqual(tasks.map((task) => task.wakeOn), [["completed"], ["failed"], []]);
    assert.ok(tasks.every((task) => Object.isFrozen(task.wakeOn) && task.result === "done"));
  } finally {
    await registry.shutdown();
  }
});

test("shutdown waits for cancellation already in progress without replacing its cause", async (t) => {
  for (const cause of ["abort", "stalled"] as const) {
    await t.test(cause, async () => {
      let release!: () => void;
      const registry = new TaskController({
        createRunner: ({ signal }) => ({
          run: async () => new Promise<SubagentTaskResult>((resolve) => {
            release = () => resolve({
              status: "aborted", error: "Original cancellation", turns: 0, durationMs: 0,
              usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cost: 0 },
            });
            assert.ok(signal);
          }),
        }),
      });
      const task = registry.spawn({ agent: createMockProfile(), task: "Wait" });
      let shutDown = false;
      const cancellation = registry.cancel(task.id, "Original cancellation", cause);
      const shutdown = registry.shutdown();
      void shutdown.then(() => { shutDown = true; });
      try {
        // Both shutdown and an explicit repeated cancel must wait for the first cleanup.
        let repeatedSettled = false;
        const repeated = registry.cancel(task.id, "Replacement reason", "abort");
        void repeated.then(() => { repeatedSettled = true; });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(shutDown, false);
        assert.equal(repeatedSettled, false);
        assert.equal(task.cancellationCause, cause);
        release();
        assert.equal(await cancellation, true);
        assert.equal(await repeated, false);
        await shutdown;
        assert.equal(shutDown, true);
        assert.equal(task.cancellationCause, cause);
        assert.equal(task.error, "Original cancellation");
      } finally {
        release();
        await cancellation;
        await shutdown;
      }
    });
  }
});

test("TaskController shutdown cancels all tasks and waits for runner cleanup", async (t) => {
  for (const count of [0, 1, 2]) {
    await t.test(`${count} active tasks`, async () => {
      const aborted: AbortSignal[] = [];
      const cleanups: Array<() => void> = [];
      const registry = new TaskController({
        createRunner: ({ signal }) => ({
          run: async () => new Promise<SubagentTaskResult>((resolve) => {
            assert.ok(signal);
            signal.addEventListener("abort", () => {
              aborted.push(signal);
              cleanups.push(() => resolve({
                status: "aborted",
                usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cost: 0 },
                turns: 0,
                durationMs: 0,
              }));
            }, { once: true });
          }),
        }),
      });
      const tasks = Array.from({ length: count }, () => registry.spawn({ agent: createMockProfile(), task: "Wait" }));
      let settled = false;

      const shutdown = registry.shutdown();
      void shutdown.then(() => { settled = true; });
      assert.strictEqual(registry.shutdown(), shutdown);
      assert.throws(() => registry.spawn({ agent: createMockProfile(), task: "Too late" }), /shut down/);
      await Promise.resolve();
      assert.equal(aborted.length, count);
      if (count > 0) assert.equal(settled, false);
      for (const cleanup of cleanups) cleanup();
      await shutdown;

      assert.equal(settled, true);
      assert.ok(tasks.every((task) => task.status === "aborted"));
      assert.equal(registry.getRunningCount(), 0);
    });
  }
});

test("TaskController spawns task and tracks status", (t) => {
  const registry = registryFixture(t);
  const profile = createMockProfile();

  const task = registry.spawn({
    agent: profile,
    task: "Say hello",
    targetFiles: ["test.txt"],
  });

  assert.equal(task.agentId, "worker");
  assert.equal(task.status, "running");
  assert.deepEqual(task.targetFiles, ["test.txt"]);

  const fetched = registry.getTask(task.id);
  assert.equal(fetched?.id, task.id);
});

test("TaskController enforces maxConcurrent limit per profile", (t) => {
  const registry = registryFixture(t);
  const profile = createMockProfile("constrained");

  registry.spawn({ agent: profile, task: "Task 1" });
  registry.spawn({ agent: profile, task: "Task 2" });

  assert.throws(
    () => {
      registry.spawn({ agent: profile, task: "Task 3" });
    },
    /concurrent limit of 2 reached/,
  );
});

test("TaskController cancels active task", async (t) => {
  const registry = registryFixture(t);
  const profile = createMockProfile();

  const task = registry.spawn({ agent: profile, task: "To be cancelled" });
  assert.equal(task.status, "running");

  const cancelled = await registry.cancel(task.id, "Stop now");
  assert.equal(cancelled, true);

  const updated = registry.getTask(task.id);
  assert.equal(updated?.status, "aborted");
  assert.equal(updated?.error, "Stop now");
});

test("TaskController prevents overlapping targetFiles write scopes across running tasks", (t) => {
  const registry = registryFixture(t);
  const profile = createMockProfile();

  registry.spawn({
    agent: profile,
    task: "Modify src/index.ts",
    targetFiles: ["/repo/src/index.ts"],
  });

  assert.throws(
    () => {
      registry.spawn({
        agent: profile,
        task: "Also modify src/index.ts",
        targetFiles: ["/repo/src/index.ts"],
      });
    },
    /Target files overlap with running task/,
  );
});

test("TaskController aborts task when caller signal fires", async (t) => {
  const registry = registryFixture(t);
  const profile = createMockProfile();
  const callerController = new AbortController();

  const task = registry.spawn({
    agent: profile,
    task: "Signal abort test",
    signal: callerController.signal,
  });

  assert.equal(task.status, "running");
  callerController.abort();

  const awaited = await registry.wait(task.id, { timeoutSeconds: 2 });
  assert.equal(awaited.status, "aborted");
});

test("TaskController wait resolves on revision update or settle", async (t) => {
  const registry = registryFixture(t);
  const profile = createMockProfile();

  const task = registry.spawn({ agent: profile, task: "Wait test" });

  // Cancel to trigger revision bump and completion
  await registry.cancel(task.id, "Completed via cancel");

  const waited = await registry.wait(task.id, { afterRevision: 1, timeoutSeconds: 2 });
  assert.equal(waited.status, "aborted");
  assert.ok(waited.revision > 1);
});

test("revision-only progress wakes observers without refreshing runner activity", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100 });
  const registry = registryFixture(t);
  const task = registry.spawn({ agent: createMockProfile(), task: "Wait for external progress" });
  const { revision, lastActivityAt } = task;
  const keepAlive = setTimeout(() => {}, 1_000);
  t.after(() => clearTimeout(keepAlive));
  const waiting = registry.wait(task.id, { afterRevision: revision, settleMs: 0 });

  t.mock.timers.setTime(200);
  assert.equal(registry.notifyRevision(task.id), true);
  let settled = false;
  const settling = registry.wait(task.id, { afterRevision: revision, settleMs: 10 }).then((record) => {
    settled = true;
    return record;
  });
  await Promise.resolve();
  assert.equal(settled, false, "settling must use the revision time, not the older activity time");

  const updated = await waiting;
  assert.equal(await settling, updated);
  assert.equal(updated.status, "running");
  assert.equal(updated.revision, revision + 1);
  assert.equal(updated.lastActivityAt, lastActivityAt);
  assert.deepEqual(updated.activities, []);

  await registry.cancel(task.id);
  const settledRevision = task.revision;
  assert.equal(registry.notifyRevision(task.id), false);
  assert.equal(task.revision, settledRevision);
});

test("TaskController bounds settled history without evicting running tasks", async (t) => {
  for (const row of [
    { name: "default limit", limit: undefined, expected: 100, status: "completed" },
    { name: "completed", limit: 2, expected: 2, status: "completed" },
    { name: "failed", limit: 2, expected: 2, status: "failed" },
    { name: "aborted", limit: 2, expected: 2, status: "aborted" },
  ] as const) {
    await t.test(row.name, async (t) => {
      const registry = new TaskController({
        maxRetainedTasks: row.limit,
        createRunner: ({ signal }) => ({
          run: async (prompt) => {
            if (prompt === "Keep running") {
              await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
            }
            return {
              status: signal?.aborted ? "aborted" : row.status,
              result: prompt, turns: 0, durationMs: 0,
              usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cost: 0 },
            };
          },
        }),
      });
      t.after(() => registry.shutdown());
      const profile = createMockProfile();
      const running = registry.spawn({ agent: profile, task: "Keep running" });
      const completed: string[] = [];
      const delivered: string[] = [];
      registry.subscribe("*", (task) => {
        if (task.status !== "running") delivered.push(task.id);
      });

      for (let i = 0; i < row.expected + 3; i++) {
        const task = registry.spawn({ agent: profile, task: `Work ${i}` });
        const waiting = registry.wait(task.id);
        assert.equal((await waiting).status, row.status);
        completed.push(task.id);
      }

      assert.equal(registry.getTask(running.id)?.status, "running");
      assert.deepEqual(registry.listTasks().map((task) => task.id), [running.id, ...completed.slice(-row.expected)]);
      assert.deepEqual(delivered, completed);
      assert.equal(registry.getTask(completed[0]!), undefined);
      await assert.rejects(registry.wait(completed[0]!), /not found/);
      assert.equal(await registry.cancel(running.id), true);
      assert.equal(running.status, "aborted");
      assert.equal(registry.listTasks().length, row.expected);
    });
  }
});

test("TaskController bounds history when runners throw", async (t) => {
  for (const stage of ["wrap factory", "runner throw", "runner rejection"] as const) {
    await t.test(stage, async (t) => {
      const diagnostic = stage === "wrap factory" ? " \t\n" : `Failure at ${stage}`;
      const error = new Error(diagnostic);
      const registry = new TaskController({
        maxRetainedTasks: 1,
        createRunner: () => ({
          run: () => {
            assert.notEqual(stage, "wrap factory", "a throwing wrapper must not run the base runner");
            if (stage === "runner throw") throw error;
            return Promise.reject(error);
          },
        }),
      });
      t.after(() => registry.shutdown());
      const records = [];

      for (let i = 0; i < 4; i++) {
        const task = registry.spawn({
          agent: createMockProfile(), task: "Fail",
          ...(stage === "wrap factory" ? { wrapRunner: () => { throw error; } } : {}),
        });
        const settled = await registry.wait(task.id);
        assert.equal(settled.status, "failed");
        assert.equal(settled.error, diagnostic);
        assert.ok(settled.finishedAt !== undefined);
        records.push(task);
      }

      assert.deepEqual(registry.listTasks(), records.slice(-1));
      assert.equal(registry.getRunningCount(), 0);
      await registry.shutdown();
      assert.deepEqual(registry.listTasks(), records.slice(-1));
    });
  }
});

test("TaskController validates the settled history limit", async (t) => {
  for (const limit of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await t.test(String(limit), () => {
      assert.throws(() => new TaskController({ maxRetainedTasks: limit }), /positive safe integer/);
    });
  }
});

test("TaskController forwards modelRuntime and extracts runtime from modelRegistry", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "rostrix-model-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const modelRegistry = new ModelRegistry(modelRuntime);

  for (const row of [
    { name: "explicit modelRuntime", options: { modelRuntime }, expected: modelRuntime },
    { name: "modelRegistry facade", options: { modelRegistry }, expected: modelRuntime },
    { name: "neither supplied", options: {}, expected: undefined },
  ] as const) {
    await t.test(row.name, async () => {
      let forwardedRuntime: ModelRuntime | undefined;
      const registry = new TaskController({
        createRunner: (options) => {
          forwardedRuntime = options.modelRuntime;
          return {
            run: async () => ({
              status: "completed",
              turns: 0,
              durationMs: 0,
              usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cost: 0 },
            }),
          };
        },
      });

      registry.spawn({
        agent: createMockProfile(),
        task: "Verify runtime forwarding",
        ...row.options,
      });

      assert.equal(forwardedRuntime, row.expected);
    });
  }
});

test("TaskController enforces supervision.maxDurationSeconds as default and ceiling", async (t) => {
  for (const row of [
    { name: "neither set uses 24h default", maxDurationSeconds: undefined, timeoutSeconds: undefined, expected: 86_400 },
    { name: "non-positive call timeout ignored when ceiling unset, uses 24h default", maxDurationSeconds: undefined, timeoutSeconds: 0, expected: 86_400 },
    { name: "definition default applies", maxDurationSeconds: 0.05, timeoutSeconds: undefined, expected: 0.05 },
    { name: "zero call timeout cannot bypass ceiling", maxDurationSeconds: 0.05, timeoutSeconds: 0, expected: 0.05 },
    { name: "negative call timeout cannot bypass ceiling", maxDurationSeconds: 0.05, timeoutSeconds: -5, expected: 0.05 },
    { name: "NaN call timeout cannot bypass ceiling", maxDurationSeconds: 0.05, timeoutSeconds: Number.NaN, expected: 0.05 },
    { name: "Infinity call timeout cannot bypass ceiling", maxDurationSeconds: 0.05, timeoutSeconds: Number.POSITIVE_INFINITY, expected: 0.05 },
    { name: "narrower call timeout wins", maxDurationSeconds: 0.2, timeoutSeconds: 0.04, expected: 0.04 },
    { name: "definition ceiling caps longer call timeout", maxDurationSeconds: 0.05, timeoutSeconds: 10, expected: 0.05 },
    { name: "zero maxDurationSeconds ignored so call timeout still applies", maxDurationSeconds: 0, timeoutSeconds: 0.04, expected: 0.04 },
    { name: "negative maxDurationSeconds ignored so call timeout still applies", maxDurationSeconds: -5, timeoutSeconds: 0.04, expected: 0.04 },
    { name: "NaN maxDurationSeconds ignored so call timeout still applies", maxDurationSeconds: Number.NaN, timeoutSeconds: 0.04, expected: 0.04 },
    { name: "Infinity maxDurationSeconds ignored, uses 24h default", maxDurationSeconds: Number.POSITIVE_INFINITY, timeoutSeconds: undefined, expected: 86_400 },
    { name: "values above 24h default are allowed", maxDurationSeconds: 2 * 86_400, timeoutSeconds: undefined, expected: 2 * 86_400 },
    { name: "oversized timeout clamped to Node timer limit", maxDurationSeconds: 30 * 86_400, timeoutSeconds: undefined, expected: 2_147_483 },
  ]) {
    await t.test(row.name, async (t) => {
      const registry = registryFixture(t);
      const profile: ResolvedAgentDefinition = {
        ...createMockProfile(),
        supervision: {
          wakeOn: Object.freeze(new Set<"completed" | "failed" | "needs_input" | "stalled">()),
          ...(row.maxDurationSeconds !== undefined ? { maxDurationSeconds: row.maxDurationSeconds } : {}),
        },
      };

      const task = registry.spawn({
        agent: profile,
        task: "Check duration limit",
        ...(row.timeoutSeconds !== undefined ? { timeoutSeconds: row.timeoutSeconds } : {}),
      });

      assert.equal(task.timeoutSeconds, row.expected);

      if (row.expected !== undefined && row.expected <= 0.05) {
        const keepAlive = setTimeout(() => {}, 2000);
        try {
          const settled = await registry.wait(task.id, { timeoutSeconds: 2 });
          assert.equal(settled.status, "aborted");
          assert.match(settled.error ?? "", new RegExp(`timed out after ${row.expected}s`));
        } finally {
          clearTimeout(keepAlive);
        }
      } else {
        await registry.cancel(task.id, "Done");
      }
    });
  }
});
