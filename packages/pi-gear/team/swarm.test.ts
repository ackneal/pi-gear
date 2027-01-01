import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RetainedMemberSession, TeamRun } from "pi-rostrix";
import { SessionSwarm } from "./swarm.ts";
import { parseTeammateRole, type TeammateRole } from "./workflows.ts";

function createFakePi() {
  const handlers = new Map<string, Array<() => void>>();
  const sent: Array<{ message: { customType: string; content: string; details?: unknown }; options: unknown }> = [];
  const pi = {
    on(event: string, fn: () => void) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {
        const index = list.indexOf(fn);
        if (index !== -1) list.splice(index, 1);
      };
    },
    sendMessage(message: { customType: string; content: string; details?: unknown }, options: unknown) {
      sent.push({ message, options });
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    sent,
    emit(event: string) {
      for (const fn of handlers.get(event) ?? []) fn();
    },
  };
}

test("parseTeammateRole maps role and role-slug IDs and rejects unknown roles", () => {
  const cases = [
    ["coordinator", "coordinator"],
    ["researcher", "researcher"],
    ["researcher-1", "researcher"],
    ["worker", "worker"],
    ["worker-auth-api", "worker"],
    ["reviewer", "reviewer"],
    ["reviewer-2", "reviewer"],
    ["workre-1", undefined],
    ["worker_", undefined],
    ["", undefined],
  ] as const;
  for (const [id, expected] of cases) {
    assert.equal(parseTeammateRole(id), expected, id);
  }
});

test("SessionSwarm lazily provisions parallel teammates, reuses retained sessions across handoffs, and wakes coordinator", async () => {
  const fakePi = createFakePi();
  const opened: Array<{ member: string; role: TeammateRole }> = [];
  const closed: string[] = [];
  const promptCounts = new Map<string, number>();

  const swarm = new SessionSwarm({
    pi: fakePi.pi,
    async openMember(member, role, run: TeamRun): Promise<RetainedMemberSession> {
      opened.push({ member, role });
      return {
        async prompt(_text: string) {
          const count = (promptCounts.get(member) ?? 0) + 1;
          promptCounts.set(member, count);

          if (member === "worker-1" && count === 1) {
            run.post("worker-1", { summary: "Implemented v1", assign: ["reviewer"] });
          } else if (member === "reviewer" && count === 1) {
            run.post("reviewer", { summary: "Fix edge case", assign: ["worker-1"] });
          } else if (member === "worker-1" && count === 2) {
            run.post("worker-1", { summary: "Fixed edge case", assign: ["coordinator"] });
          } else if (member === "worker-2") {
            run.post("worker-2", { summary: "Parallel task done", assign: ["coordinator"] });
          }
        },
        async abort() {},
        async close() {
          closed.push(member);
        },
      };
    },
  });

  // Coordinator starts busy, posts to two parallel workers without explicit team start
  fakePi.emit("agent_start");
  swarm.currentRun().post("coordinator", { summary: "Implement A", assign: ["worker-1"] });
  swarm.currentRun().post("coordinator", { summary: "Implement B", assign: ["worker-2"] });

  // Wait for multi-hop handoffs to finish
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));

  // Both parallel workers and reviewer opened once each; worker-1 reused its retained session for round 2!
  assert.deepEqual(opened.map((o) => `${o.member}:${o.role}`).sort(), ["reviewer:reviewer", "worker-1:worker", "worker-2:worker"]);
  assert.equal(promptCounts.get("worker-1"), 2);
  assert.equal(promptCounts.get("worker-2"), 1);
  assert.equal(promptCounts.get("reviewer"), 1);

  // Coordinator-assigned turns are indexed by (post.sequence, member) for inline board rendering;
  // only peer-to-peer handoffs (worker-1 -> reviewer -> worker-1) emit standalone gear:member_turn cards at start.
  const turnCards = () => fakePi.sent.filter((item) => item.message.customType === "gear:member_turn");
  const notifications = () => fakePi.sent.filter((item) => item.message.customType === "gear:team_notifications");
  assert.equal(turnCards().length, 2);
  assert.equal((turnCards()[0]!.message.details as { run: { status: string } }).run.status, "running");
  assert.equal(swarm.getTurn((turnCards()[0]!.message.details as { turnId: string }).turnId)?.run.status, "success");
  assert.equal(swarm.getTurnForPost(1, "worker-1")?.run.status, "success");
  assert.equal(swarm.getTurnForPost(2, "worker-2")?.run.status, "success");
  assert.equal(notifications().length, 0);
  fakePi.emit("agent_settled");
  assert.equal(notifications().length, 1);
  const payload = JSON.parse(notifications()[0]!.message.content) as { deliveries: Array<{ author: string; summary: string }> };
  assert.equal(payload.deliveries.length, 2);

  // Retiring worker-1 closes only worker-1
  swarm.retire(["worker-1"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closed, ["worker-1"]);
  assert.equal(swarm.currentRun().memberState("worker-1"), "retired");

  // Reset closes remaining sessions and starts a fresh open run
  const afterReset = await swarm.reset("Next task");
  assert.equal(afterReset.goal, "Next task");
  assert.deepEqual(afterReset.members.map((m) => m.id), ["coordinator"]);
  assert.deepEqual(closed.sort(), ["reviewer", "worker-1", "worker-2"]);

  await swarm.dispose();
});

test("SessionSwarm enforces workflow allowedHandoffs, programmatic gates, listener safety, and disposed guards", async () => {
  let gatePasses = false;
  const emissions: Array<string | null | undefined> = [];
  const swarm = new SessionSwarm({
    async openMember(): Promise<RetainedMemberSession> {
      return { async prompt() {}, async abort() {}, async close() {} };
    },
  });
  swarm.subscribe((snapshot) => emissions.push(snapshot.workflow?.currentStage));

  const wf = swarm.startWorkflow("fix-verify", {
    goal: "Fix bug",
    gate: async () => (gatePasses ? { passed: true } : { passed: false, reason: "Checks failing" }),
  });
  assert.equal(wf.currentStage, "fix");

  // Failed startWorkflow must NOT detach the current workflow's listener
  assert.throws(() => swarm.startWorkflow("nonexistent", { goal: "Bad" }), /Unknown workflow/);

  // fix stage rejects researcher handoff
  assert.throws(
    () => swarm.currentRun().post("coordinator", { summary: "Ask researcher", assign: ["researcher"] }),
    /does not allow handoff to "researcher"/,
  );

  // Advance to verify stage emits once (not twice)
  const beforeAdvanceCount = emissions.length;
  const toVerify = await swarm.advanceWorkflow();
  assert.equal(toVerify.advanced, true);
  assert.equal(toVerify.snapshot.currentStage, "verify");
  assert.equal(emissions.length, beforeAdvanceCount + 1);

  // Final stage gate blocks completion while failing
  const blocked = await swarm.advanceWorkflow();
  assert.equal(blocked.advanced, false);
  if (!blocked.advanced) assert.match(blocked.reason, /Checks failing/);

  // Passes once gate succeeds
  gatePasses = true;
  const done = await swarm.advanceWorkflow();
  assert.equal(done.advanced, true);
  assert.equal(done.snapshot.status, "completed");

  await swarm.dispose();
  assert.throws(() => swarm.startWorkflow("fix-verify", { goal: "After dispose" }), /disposed/);
  await assert.rejects(() => swarm.reset(), /disposed/);
});

test("SessionSwarm truncates oversized detail in host notifications while preserving detailRef", async () => {
  const notifications: Array<{ deliveries: Array<{ detail?: string; detailTruncated?: boolean; detailRef?: string }> }> = [];
  const fakePi = {
    on() { return () => {}; },
    sendMessage(message: { details?: unknown }) {
      notifications.push(message.details as (typeof notifications)[number]);
    },
  } as unknown as ExtensionAPI;

  const swarm = new SessionSwarm({
    pi: fakePi,
    async openMember(): Promise<RetainedMemberSession> {
      return { async prompt() {}, async abort() {}, async close() {} };
    },
  });

  const longDetail = "x".repeat(2_000);
  const posted = swarm.currentRun().post("coordinator", { summary: "Short", detail: "brief", assign: ["coordinator"] });
  assert.ok(posted.detailRef);
  const longPosted = swarm.currentRun().post("coordinator", { summary: "Long", detail: longDetail, assign: ["coordinator"] });
  assert.ok(longPosted.detailRef);

  assert.equal(notifications.length, 2);
  assert.equal(notifications[0]!.deliveries[0]!.detail, "brief");
  assert.equal(notifications[0]!.deliveries[0]!.detailTruncated, undefined);
  assert.equal(notifications[1]!.deliveries[0]!.detailTruncated, true);
  assert.equal(notifications[1]!.deliveries[0]!.detailRef, longPosted.detailRef);
  assert.ok((notifications[1]!.deliveries[0]!.detail?.length ?? 0) < longDetail.length);
  assert.equal(swarm.currentRun().readDetail(longPosted.detailRef), longDetail);

  await swarm.dispose();
});

test("SessionSwarm rejects overlapping declared worker targetFiles scopes until released", async () => {
  const releases = new Map<string, () => void>();
  const swarm = new SessionSwarm({
    cwd: () => "/repo",
    async openMember(member): Promise<RetainedMemberSession> {
      return {
        async prompt() {
          await new Promise<void>((resolve) => { releases.set(member, resolve); });
        },
        async abort() {
          releases.get(member)?.();
        },
        async close() {},
      };
    },
  });

  // Assign worker-1 to src/auth/login.ts
  swarm.currentRun().post("coordinator", {
    summary: "Edit login",
    assign: ["worker-1"],
    targetFiles: ["src/auth/login.ts"],
  });

  // Immediately (even before microtask dispatch) reject overlapping file or parent dir for worker-2
  assert.throws(
    () => swarm.currentRun().post("coordinator", {
      summary: "Edit same file",
      assign: ["worker-2"],
      targetFiles: ["src/auth/../auth/login.ts"],
    }),
    /Target files overlap with active worker worker-1/,
  );
  assert.throws(
    () => swarm.currentRun().post("coordinator", {
      summary: "Edit parent dir",
      assign: ["worker-2"],
      targetFiles: ["src/auth"],
    }),
    /Target files overlap with active worker worker-1/,
  );

  // Reject assigning the same targetFiles to multiple workers in a single post
  assert.throws(
    () => swarm.currentRun().post("coordinator", {
      summary: "Shared write",
      assign: ["worker-2", "worker-3"],
      targetFiles: ["src/other.ts"],
    }),
    /Cannot assign overlapping targetFiles to multiple workers/,
  );

  // Non-overlapping worker-2 is allowed in parallel
  assert.doesNotThrow(() => swarm.currentRun().post("coordinator", {
    summary: "Edit billing",
    assign: ["worker-2"],
    targetFiles: ["src/billing/invoice.ts"],
  }));

  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  // Complete worker-1 and verify its scope is released for worker-3
  releases.get("worker-1")?.();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  assert.doesNotThrow(() => swarm.currentRun().post("coordinator", {
    summary: "Follow-up on login",
    assign: ["worker-3"],
    targetFiles: ["src/auth/login.ts"],
  }));

  releases.get("worker-2")?.();
  releases.get("worker-3")?.();
  await swarm.dispose();
});

test("SessionSwarm notifies coordinator when a member turn stalls under configured stallTimeoutMs", async () => {
  const fakePi = createFakePi();
  let releaseWorker!: () => void;
  let emitEvent: ((event: unknown) => void) | undefined;

  const swarm = new SessionSwarm({
    pi: fakePi.pi,
    stallTimeoutMs: 40,
    async openMember(_member, _role, _run, _signal, onEvent): Promise<RetainedMemberSession> {
      emitEvent = onEvent as ((event: unknown) => void) | undefined;
      return {
        async prompt() {
          await new Promise<void>((resolve) => { releaseWorker = resolve; });
        },
        async abort() {
          releaseWorker?.();
        },
        async close() {},
      };
    },
  });

  swarm.currentRun().post("coordinator", { summary: "Long work", assign: ["worker-1"] });

  // Emit activity at 20ms to push the stall window forward
  await new Promise((resolve) => setTimeout(resolve, 20));
  emitEvent?.({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: {} });

  const notifications = () => fakePi.sent.filter((item) => item.message.customType === "gear:team_notifications");
  assert.equal(notifications().length, 0);

  // Wait past the stall timeout with no further activity
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(notifications().length, 1);
  const payload = JSON.parse(notifications()[0]!.message.content) as {
    deliveries: Array<{ author: string; summary: string; detail?: string }>;
  };
  assert.equal(payload.deliveries[0]!.author, "worker-1");
  assert.match(payload.deliveries[0]!.summary, /turn stalled/);

  releaseWorker();
  await swarm.dispose();
});

function assistantMessageEvent(
  type: "message_start" | "message_end",
  text: string | undefined,
  stopReason: "stop" | "toolUse" = "stop",
) {
  return {
    type,
    message: {
      role: "assistant" as const,
      content: text ? [{ type: "text" as const, text }] : [],
      api: "anthropic-messages" as const,
      provider: "anthropic",
      model: "test",
      usage: {
        input: 4, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 9,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: 1,
    },
  };
}

test("SessionSwarm delivers final text without duplicating peer handoffs or losing passive board updates", async (t) => {
  const cases = [
    {
      name: "plain final text without passive update",
      preToolText: undefined,
      passivePost: undefined,
      finalText: "Final review: tests failed",
      expectedExact: "Final review: tests failed",
      expectedMatches: [] as RegExp[],
      forbiddenMatches: [] as RegExp[],
    },
    {
      name: "passive progress update followed by final text",
      preToolText: undefined,
      passivePost: { summary: "Starting verification" },
      finalText: "Final review: tests failed",
      expectedExact: undefined,
      expectedMatches: [/^Final review: tests failed\n\nLatest passive board post \(#3\):\nStarting verification$/],
      forbiddenMatches: [],
    },
    {
      name: "pre-tool narration before passive report and silent final stop",
      preToolText: "Let me inspect src/auth.ts first.",
      passivePost: { summary: "Audit complete: 2 critical bugs found", detail: "1. Missing auth check" },
      finalText: undefined,
      expectedExact: "Audit complete: 2 critical bugs found\n\n1. Missing auth check",
      expectedMatches: [],
      forbiddenMatches: [/Let me inspect src\/auth\.ts first/],
    },
    {
      name: "passive board report followed by brief final acknowledgment",
      preToolText: "Checking diff now.",
      passivePost: { summary: "Audit complete: 2 critical bugs found", detail: "1. Missing auth check" },
      finalText: "Done.",
      expectedExact: undefined,
      expectedMatches: [/^Done\.\n\nLatest passive board post \(#3, ref .+\):\nAudit complete: 2 critical bugs found\n\n1\. Missing auth check$/],
      forbiddenMatches: [/Checking diff now/],
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async (t) => {
      const fakePi = createFakePi();
      const swarm = new SessionSwarm({
        pi: fakePi.pi,
        async openMember(member, _role, run, _signal, onEvent) {
          return {
            async prompt() {
              if (member === "worker-1") {
                run.post(member, { summary: "Handing off to reviewer", assign: ["reviewer"] });
                return;
              }
              if (tc.preToolText) {
                onEvent?.(assistantMessageEvent("message_start", undefined, "toolUse"));
                onEvent?.(assistantMessageEvent("message_end", tc.preToolText, "toolUse"));
              }
              if (tc.passivePost) run.post(member, tc.passivePost);
              onEvent?.(assistantMessageEvent("message_start", undefined, "stop"));
              onEvent?.(assistantMessageEvent("message_end", tc.finalText, "stop"));
            },
            async abort() {},
            async close() {},
          };
        },
      });
      t.after(() => swarm.dispose());

      swarm.currentRun().post("coordinator", { summary: "Implement and review", assign: ["worker-1"] });
      await new Promise(setImmediate);

      const notifications = fakePi.sent.filter(({ message }) => message.customType === "gear:team_notifications");
      assert.equal(notifications.length, 1);
      const { deliveries } = JSON.parse(notifications[0]!.message.content);
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0].author, "reviewer");
      assert.match(deliveries[0].summary, /turn settled.*(?:no handoff|without a board handoff)/);
      if (tc.expectedExact !== undefined) assert.equal(deliveries[0].detail, tc.expectedExact);
      for (const pattern of tc.expectedMatches) assert.match(deliveries[0].detail ?? "", pattern);
      for (const pattern of tc.forbiddenMatches) assert.doesNotMatch(deliveries[0].detail ?? "", pattern);
    });
  }
});

test("SessionSwarm keeps the board closed during reset until the old worker drains", async (t) => {
  let release!: () => void;
  let promptStarted!: () => void;
  const drain = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { promptStarted = resolve; });
  const prompted: string[] = [];
  const swarm = new SessionSwarm({
    async openMember(member) {
      return {
        async prompt() {
          prompted.push(member);
          if (member !== "worker-old") return;
          promptStarted();
          await drain;
        },
        async abort() {},
        async close() { if (member === "worker-old") await drain; },
      };
    },
  });
  t.after(async () => { release(); await swarm.dispose(); });

  const post = (member: string) => swarm.currentRun().post("coordinator", {
    summary: "Edit shared path", assign: [member], targetFiles: ["src/shared.ts"],
  });
  post("worker-old");
  await started;

  const resetting = swarm.reset("Next run");
  const overlappingReset = swarm.reset("Latest run");
  assert.throws(() => post("worker-new"), /team run is closed/);
  assert.throws(() => swarm.startWorkflow("fix-verify", { goal: "Should fail while resetting" }), /resetting/);
  assert.deepEqual(prompted, ["worker-old"]);

  release();
  const [firstResult, secondResult] = await Promise.all([resetting, overlappingReset]);
  assert.equal(firstResult.goal, "Latest run");
  assert.equal(secondResult.goal, "Latest run");
  assert.equal(firstResult.workflow, undefined);
  post("worker-new");
  await new Promise(setImmediate);
  assert.deepEqual(prompted, ["worker-old", "worker-new"]);
});

test("SessionSwarm requests abort at the turn deadline but holds the write scope until execution drains", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fakePi = createFakePi();
  let release!: () => void;
  const drain = new Promise<void>((resolve) => { release = resolve; });
  let aborted = false;
  const swarm = new SessionSwarm({
    pi: fakePi.pi,
    resolveTurnPolicy: () => ({ id: "worker", maxConcurrent: 4, maxDurationSeconds: 1 }),
    async openMember(member) {
      return {
        async prompt() { if (member === "worker-old") await drain; },
        async abort() { aborted = true; },
        async close() {},
      };
    },
  });
  t.after(async () => { release(); await swarm.dispose(); });

  const post = (member: string) => swarm.currentRun().post("coordinator", {
    summary: "Edit shared path", assign: [member], targetFiles: ["src/shared.ts"],
  });
  post("worker-old");
  await new Promise(setImmediate);
  t.mock.timers.tick(1_000);
  await new Promise(setImmediate);

  assert.equal(aborted, true);
  assert.throws(() => post("worker-new"), /Target files overlap/);
  release();
  await new Promise(setImmediate);

  const notifications = fakePi.sent.filter(({ message }) => message.customType === "gear:team_notifications");
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]!.message.content, /Turn timed out after 1s/);
  assert.doesNotThrow(() => post("worker-new"));
});

test("SessionSwarm still delivers member failure notifications when the board is at capacity", async () => {
  const fakePi = createFakePi();
  let failWorker!: (error: Error) => void;

  const swarm = new SessionSwarm({
    pi: fakePi.pi,
    async openMember(): Promise<RetainedMemberSession> {
      return {
        async prompt() {
          await new Promise<void>((_resolve, reject) => { failWorker = reject; });
        },
        async abort() {},
        async close() {},
      };
    },
  });

  // Post #1 assigns worker-1
  swarm.currentRun().post("coordinator", { summary: "Run task", assign: ["worker-1"] });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  // Fill the remaining 499 board slots with passive posts (total = 500)
  for (let i = 2; i <= 500; i++) {
    swarm.currentRun().post("coordinator", { summary: `Filler ${i}` });
  }
  assert.throws(() => swarm.currentRun().post("coordinator", { summary: "Overflow" }), /board is full/);

  // Fail worker-1 while board is full
  failWorker(new Error("Upstream provider crashed"));
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  const notifications = fakePi.sent.filter((item) => item.message.customType === "gear:team_notifications");
  assert.equal(notifications.length, 1);
  const payload = JSON.parse(notifications[0]!.message.content) as {
    deliveries: Array<{ author: string; summary: string; detail?: string; sequence?: number }>;
  };
  assert.equal(payload.deliveries[0]!.author, "worker-1");
  assert.equal(payload.deliveries[0]!.summary, "worker-1 turn failed");
  assert.match(payload.deliveries[0]!.detail ?? "", /Upstream provider crashed/);
  assert.equal(payload.deliveries[0]!.sequence, undefined);

  await swarm.dispose();
});

test("SessionSwarm retains active write scope across retire until prompt drains while releasing queued scopes immediately", async () => {
  const releases = new Map<string, () => void>();
  let worker1CloseFinished = false;
  let releaseWorker1Close!: () => void;

  const swarm = new SessionSwarm({
    cwd: () => "/workspace/repo",
    async openMember(member): Promise<RetainedMemberSession> {
      return {
        async prompt() {
          await new Promise<void>((resolve) => {
            releases.set(member, resolve);
          });
        },
        async abort() {
          // Deliberately do not settle prompt immediately; simulate in-flight tool draining asynchronously.
        },
        async close() {
          if (member === "worker-1") {
            await new Promise<void>((resolve) => { releaseWorker1Close = resolve; });
            worker1CloseFinished = true;
          }
        },
      };
    },
  });

  // Start worker-1 actively working on src/auth/login.ts
  swarm.currentRun().post("coordinator", {
    summary: "Edit login",
    assign: ["worker-1"],
    targetFiles: ["src/auth/login.ts"],
  });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  // Queue a second assignment for worker-1 on src/billing/invoice.ts while the first turn is still running
  swarm.currentRun().post("coordinator", {
    summary: "Edit billing next",
    assign: ["worker-1"],
    targetFiles: ["src/billing/invoice.ts"],
  });

  // Retire worker-1 before its active prompt has drained
  swarm.retire(["worker-1"]);

  // Active turn scope must remain reserved until worker-1 drains
  assert.throws(
    () => swarm.currentRun().post("coordinator", {
      summary: "Take over login immediately",
      assign: ["worker-2"],
      targetFiles: ["src/auth/login.ts"],
    }),
    /Target files overlap with active worker worker-1/,
  );

  // Dropped queued assignment scope is released immediately
  assert.doesNotThrow(() => swarm.currentRun().post("coordinator", {
    summary: "Take over billing",
    assign: ["worker-2"],
    targetFiles: ["src/billing/invoice.ts"],
  }));

  // Drain worker-1's active prompt; its active write scope is now released
  releases.get("worker-1")?.();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  assert.doesNotThrow(() => swarm.currentRun().post("coordinator", {
    summary: "Take over login after drain",
    assign: ["worker-3"],
    targetFiles: ["src/auth/login.ts"],
  }));

  releases.get("worker-2")?.();
  releases.get("worker-3")?.();

  // dispose() waits for retired session cleanup to complete
  let disposed = false;
  const disposePromise = swarm.dispose().then(() => { disposed = true; });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disposed, false);
  assert.equal(worker1CloseFinished, false);

  releaseWorker1Close();
  await disposePromise;
  assert.equal(disposed, true);
  assert.equal(worker1CloseFinished, true);
});

test("SessionSwarm preserves long direct fallback detail without fake board refs when the board is at capacity", async () => {
  const fakePi = createFakePi();
  let failWorker!: (error: Error) => void;

  const swarm = new SessionSwarm({
    pi: fakePi.pi,
    async openMember(): Promise<RetainedMemberSession> {
      return {
        async prompt() {
          await new Promise<void>((_resolve, reject) => { failWorker = reject; });
        },
        async abort() {},
        async close() {},
      };
    },
  });

  swarm.currentRun().post("coordinator", { summary: "Run task", assign: ["worker-1"] });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  for (let i = 2; i <= 500; i++) {
    swarm.currentRun().post("coordinator", { summary: `Filler ${i}` });
  }

  const longReason = `Detailed failure: ${"x".repeat(1_600)} [end-marker]`;
  failWorker(new Error(longReason));
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  const notifications = fakePi.sent.filter((item) => item.message.customType === "gear:team_notifications");
  assert.equal(notifications.length, 1);
  const payload = JSON.parse(notifications[0]!.message.content) as {
    deliveries: Array<{
      author: string;
      summary: string;
      detail?: string;
      detailRef?: string;
      detailTruncated?: boolean;
    }>;
  };
  const delivery = payload.deliveries[0]!;
  assert.equal(delivery.author, "worker-1");
  assert.equal(delivery.detailRef, undefined);
  assert.equal(delivery.detailTruncated, undefined);
  assert.ok(delivery.detail?.includes(longReason), "expected full bounded fallback detail to be preserved");
  assert.doesNotMatch(delivery.detail ?? "", /team_board_read/);

  await swarm.dispose();
});

test("declared worker scopes include aliases for existing and future files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "gear-scopes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "Source"));
  symlinkSync("Source", join(root, "alias"));
  symlinkSync("Source/future", join(root, "dangling"));
  writeFileSync(join(root, "Source/file"), "");
  mkdirSync(join(root, "Source/nested"));
  symlinkSync("Source/nested", join(root, "nested-alias"));
  symlinkSync("../next", join(root, "Source/nested/link"));
  symlinkSync("nested-alias/../file", join(root, "via-parent"));
  symlinkSync("nested-alias/../future", join(root, "via-parent-new"));
  symlinkSync("unknown/../future", join(root, "ambiguous"));
  const swarm = new SessionSwarm({
    cwd: () => root,
    async openMember() { throw new Error("unexpected startup"); },
  });
  t.after(() => swarm.dispose());
  const assign = (worker: string, ...targetFiles: string[]) =>
    swarm.currentRun().post("coordinator", { summary: "Edit", assign: [worker], targetFiles });
  assign("worker-a", "alias/new/file", "Source/file", "dangling", "Source/other", "nested-alias/link");
  linkSync(join(root, "Source/file"), join(root, "hardlink"));
  for (const file of ["/", "via-parent", "via-parent-new", "Source/next", "Source/new", "alias/file", "hardlink", "Source/future", "@Source/other"]) {
    assert.throws(() => assign("worker-b", file), /Target files overlap/, file);
  }
  assert.throws(() => assign("worker-b", "ambiguous"), /Cannot resolve target file/);
  assert.throws(() => assign("worker-b", "Source/file/child"), { code: "ENOTDIR" });
  if (existsSync(join(root, "SOURCE"))) {
    assert.throws(() => assign("worker-b", "source/NEW/FILE"), /Target files overlap/);
  } else {
    assert.doesNotThrow(() => assign("worker-b", "Source/NEW/FILE"));
  }
});

test("invalid batch retire preserves active and queued assignments", async (t) => {
  let finish!: () => void;
  const prompts: string[] = [];
  const swarm = new SessionSwarm({
    async openMember() {
      return {
        async prompt(text) {
          prompts.push(text);
          if (prompts.length === 1) await new Promise<void>((resolve) => { finish = resolve; });
        },
        async abort() { finish(); },
        async close() {},
      };
    },
  });
  t.after(() => swarm.dispose());
  const run = swarm.currentRun();
  run.post("coordinator", { summary: "First", assign: ["worker"] });
  await new Promise((resolve) => setImmediate(resolve));
  run.post("coordinator", { summary: "Second", assign: ["worker"] });
  assert.throws(() => swarm.retire(["worker", "typo"]), /Unknown team member/);
  assert.throws(() => swarm.retire(["worker", "coordinator"]), /Cannot retire host/);
  assert.equal(run.memberState("worker"), "active");
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /Second/);
});
