import assert from "node:assert/strict";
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

test("SessionSwarm delivers fallback notification when a turn settles without handoff, without duplicating peer handoffs", async () => {
  const fakePi = createFakePi();
  const swarm = new SessionSwarm({
    pi: fakePi.pi,
    async openMember(member, _role, run, _signal, onEvent): Promise<RetainedMemberSession> {
      return {
        async prompt() {
          if (member === "worker-1") {
            // Valid peer handoff: should NOT wake coordinator
            run.post("worker-1", { summary: "Handing off to reviewer", assign: ["reviewer"] });
          } else if (member === "reviewer") {
            // Returns plain assistant text without posting to the board
            onEvent?.({
              type: "message_end",
              message: { role: "assistant", content: [{ type: "text", text: "Plain text review findings" }] },
            } as never);
          }
        },
        async abort() {},
        async close() {},
      };
    },
  });

  swarm.currentRun().post("coordinator", { summary: "Implement and review", assign: ["worker-1"] });
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));

  const notifications = fakePi.sent.filter((item) => item.message.customType === "gear:team_notifications");
  assert.equal(notifications.length, 1);
  const payload = JSON.parse(notifications[0]!.message.content) as {
    deliveries: Array<{ author: string; summary: string; detail?: string }>;
  };
  assert.equal(payload.deliveries.length, 1);
  assert.equal(payload.deliveries[0]!.author, "reviewer");
  assert.match(payload.deliveries[0]!.summary, /settled without a board handoff/);
  assert.match(payload.deliveries[0]!.detail ?? "", /Plain text review findings/);

  await swarm.dispose();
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
