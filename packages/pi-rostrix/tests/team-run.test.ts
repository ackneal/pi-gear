import assert from "node:assert/strict";
import test from "node:test";
import { TeamRun, type TeamSnapshot } from "../src/index.ts";

test("team runs publish read-only snapshots of independent boards", () => {
  const members = ["lead", "worker"];
  const first = new TeamRun({ goal: "Investigate output", members });
  members.push("external");
  const second = new TeamRun({ goal: "Investigate output", members: ["lead", "worker"] });
  const updates: TeamSnapshot[] = [];
  const unsubscribe = first.subscribe((snapshot) => updates.push(snapshot));

  const item = first.addWork({ title: "Check rendering", assignee: "worker" });
  first.updateWork(item.id, { status: "blocked", reason: "Need a trace" });
  unsubscribe();
  first.updateWork(item.id, { status: "completed", resultRef: "trace-1" });

  assert.notEqual(first.snapshot().id, second.snapshot().id);
  assert.deepEqual(second.snapshot().work, []);
  assert.deepEqual(first.snapshot().members, ["lead", "worker"]);
  assert.deepEqual(updates.map(({ work }) => work[0]?.status), ["pending", "blocked"]);
  assert.equal(updates[1]?.work[0]?.reason, "Need a trace");
  const blocked = updates[1]!;
  assert.ok([blocked, blocked.members, blocked.work, blocked.work[0]].every(Object.isFrozen));
  assert.deepEqual(first.snapshot().work, [{ ...item, status: "completed", resultRef: "trace-1" }]);
});

test("work state updates cannot overwrite work identity", () => {
  const run = new TeamRun({ goal: "Review", members: ["a", "b"] });
  const target = run.addWork({ title: "First", assignee: "a" });
  const other = run.addWork({ title: "Other", assignee: "b" });
  const { id, title, assignee } = other;
  const state = { id, title, assignee, status: "active" as const };

  run.updateWork(target.id, state);

  assert.deepEqual(run.snapshot().work, [{ ...target, status: "active" }, other]);
});

test("team runs validate assignments and stop accepting mutations after close", () => {
  const run = new TeamRun({ goal: "Review", members: ["reviewer"] });
  const item = run.addWork({ title: "Check diff" });
  const cases = [
    { mutate: () => run.addWork({ title: "Other", assignee: "unknown" }), error: /Unknown team member/ },
    { mutate: () => run.updateWork("missing", { status: "completed", resultRef: "trace-1" }), error: /Unknown work item/ },
    { mutate: () => run.updateWork(item.id, { status: "blocked", reason: " " }), error: /reason/ },
  ];
  for (const { mutate, error } of cases) assert.throws(mutate, error);

  const updates: TeamSnapshot[] = [];
  run.subscribe((snapshot) => updates.push(snapshot));
  run.close();
  run.close();

  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.status, "closed");
  assert.deepEqual(run.snapshot().work, [item]);
  assert.throws(() => run.addWork({ title: "Other" }), /closed/);
  assert.throws(() => run.updateWork(item.id, { status: "completed", resultRef: "trace-1" }), /closed/);
});

test("hostMember notifies host without scheduling a managed turn and cannot be retired", async () => {
  const executed: string[] = [];
  const hostDeliveries: string[] = [];
  const run = new TeamRun(
    { goal: "Coordinate", members: ["coordinator", "worker-1"], hostMember: "coordinator" },
    {
      async execute(member) { executed.push(member); },
      notifyHost(delivery) { hostDeliveries.push(`${delivery.post.author}:${delivery.post.summary}`); },
    },
  );

  run.post("worker-1", { summary: "Done", assign: ["coordinator"] });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(executed, []);
  assert.deepEqual(hostDeliveries, ["worker-1:Done"]);
  assert.equal(run.snapshot().hostMember, "coordinator");
  assert.throws(() => run.retireMember("coordinator"), /Cannot retire host member/);
  run.close();
});

test("resolveMember lazily registers valid assignees and rejects invalid or retired members atomically", async () => {
  const executed: string[] = [];
  const retired: string[] = [];
  const run = new TeamRun(
    {
      goal: "Parallel workers",
      members: ["coordinator"],
      hostMember: "coordinator",
      resolveMember: (member) => /^worker(?:-[a-z0-9-]+)?$/.test(member),
    },
    {
      async execute(member) { executed.push(member); },
      onRetire(member) { retired.push(member); },
    },
  );

  assert.throws(() => run.post("coordinator", { summary: "Bad", assign: ["worker-1", "unknown-1"] }), /Unknown team member: unknown-1/);
  assert.deepEqual(run.snapshot().members, ["coordinator"]);

  run.post("coordinator", { summary: "Start both", assign: ["worker-1", "worker-2"] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(run.snapshot().members, ["coordinator", "worker-1", "worker-2"]);
  assert.deepEqual(executed, ["worker-1", "worker-2"]);

  run.retireMember("worker-1");
  run.retireMember("worker-1");
  assert.deepEqual(retired, ["worker-1"]);
  assert.equal(run.memberState("worker-1"), "retired");
  assert.throws(() => run.post("coordinator", { summary: "Again", assign: ["worker-1"] }), /retired: worker-1/);
  assert.throws(() => run.post("worker-1", { summary: "Ghost" }), /retired: worker-1/);
  assert.throws(() => run.addMember("worker-1"), /retired: worker-1/);

  run.addMember("worker-3");
  assert.equal(run.memberState("worker-3"), "waiting");
  run.close();
});

test("retiring an active member aborts only that member's turn and preserves other turns", async () => {
  const signals = new Map<string, AbortSignal>();
  const resolvers = new Map<string, () => void>();
  const seenStates: Array<Record<string, string>> = [];
  const run = new TeamRun(
    { goal: "Concurrent", members: ["coordinator", "worker-1", "worker-2"], hostMember: "coordinator" },
    {
      execute(member, _deliveries, signal) {
        signals.set(member, signal);
        return new Promise<void>((resolve) => {
          resolvers.set(member, resolve);
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    },
  );
  run.subscribe((snapshot) => seenStates.push({ ...snapshot.memberStates }));

  run.post("coordinator", { summary: "Go", assign: ["worker-1", "worker-2"] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.memberState("worker-1"), "active");
  assert.equal(run.memberState("worker-2"), "active");

  run.retireMember("worker-1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals.get("worker-1")?.aborted, true);
  assert.equal(signals.get("worker-2")?.aborted, false);
  assert.equal(run.memberState("worker-1"), "retired");
  assert.equal(run.memberState("worker-2"), "active");

  resolvers.get("worker-2")?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.memberState("worker-2"), "waiting");
  assert.ok(seenStates.some((states) => states["worker-1"] === "active" && states["worker-2"] === "active"));
  run.close();
});

test("validatePost rejects disallowed handoffs before mutating board or registering members", () => {
  const run = new TeamRun({
    goal: "Guarded",
    members: ["coordinator", "worker-1"],
    hostMember: "coordinator",
    resolveMember: (member) => member === "reviewer",
    validatePost({ author, assign }) {
      if (author === "worker-1" && assign.includes("reviewer")) {
        throw new Error("Handoff to reviewer is not allowed in current stage");
      }
    },
  });

  assert.throws(() => run.post("worker-1", { summary: "Please review", assign: ["reviewer"] }), /not allowed in current stage/);
  assert.deepEqual(run.snapshot().members, ["coordinator", "worker-1"]);
  assert.deepEqual(run.listPosts(), []);
  run.close();
});

test("TeamRun rolls back lazily resolved members if MemberTurnQueue enqueue fails", async () => {
  let releaseBlocker!: () => void;
  const blocker = new Promise<void>((resolve) => { releaseBlocker = resolve; });
  const run = new TeamRun(
    {
      goal: "Queue capacity",
      members: ["coordinator", "busy"],
      hostMember: "coordinator",
      resolveMember: (member) => /^worker-\d+$/.test(member),
    },
    {
      maxConcurrency: 1,
      async execute() { await blocker; },
    },
  );

  // Fill busy's queue (1 running + 32 pending)
  run.post("coordinator", { summary: "Running", assign: ["busy"] });
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 32; i++) {
    run.post("coordinator", { summary: `Queued ${i}`, assign: ["busy"] });
  }

  // Posting to both busy (full) and a new lazy member worker-99 must fail AND roll back worker-99
  assert.throws(
    () => run.post("coordinator", { summary: "Overflow", assign: ["worker-99", "busy"] }),
    /queue is full: busy/,
  );
  assert.deepEqual(run.snapshot().members, ["coordinator", "busy"]);
  assert.equal(run.memberState("worker-99"), undefined);

  releaseBlocker();
  run.close();
});

test("retireMember atomically blocks owned pending/active work in one snapshot without overwriting completed/blocked items", () => {
  const run = new TeamRun({
    goal: "Retire work atomicity",
    members: ["lead", "worker-1", "worker-2"],
    hostMember: "lead",
  });
  const pendingPost = run.post("lead", { summary: "Pending task", assign: ["worker-1"], track: true });
  const activePost = run.post("lead", { summary: "Active task", assign: ["worker-1"], track: true });
  run.updateWork(activePost.workItemId!, { status: "active" });
  const completedPost = run.post("lead", { summary: "Done task", assign: ["worker-1"], track: true });
  run.post("worker-1", {
    workItemId: completedPost.workItemId!,
    report: "completed",
    summary: "Finished",
    detail: "All checks passed",
  });
  const blockedPost = run.post("lead", { summary: "Blocked task", assign: ["worker-1"], track: true });
  run.post("worker-1", {
    workItemId: blockedPost.workItemId!,
    report: "blocked",
    summary: "Waiting",
    detail: "Upstream dep",
  });
  const otherPost = run.post("lead", { summary: "Other owner", assign: ["worker-2"], track: true });

  const snapshots: Array<ReturnType<TeamRun["snapshot"]>> = [];
  run.subscribe((snapshot) => snapshots.push(snapshot));

  run.retireMember("worker-1");

  assert.equal(snapshots.length, 1);
  const snap = snapshots[0]!;
  assert.equal(snap.memberStates["worker-1"], "retired");
  const byId = new Map(snap.work.map((item) => [item.id, item]));
  assert.equal(byId.get(pendingPost.workItemId!)?.status, "blocked");
  assert.equal(byId.get(activePost.workItemId!)?.status, "blocked");
  assert.equal(byId.get(completedPost.workItemId!)?.status, "completed");
  assert.equal(byId.get(blockedPost.workItemId!)?.status, "blocked");
  const preBlocked = byId.get(blockedPost.workItemId!);
  assert.equal(preBlocked?.status === "blocked" ? preBlocked.reason : "", "Upstream dep");
  assert.equal(byId.get(otherPost.workItemId!)?.status, "pending");

  // Dynamic hostMember error message (non-coordinator host and no host)
  assert.throws(
    () => run.post("worker-2", { workItemId: pendingPost.workItemId!, report: "active", summary: "Steal" }),
    /Only the work owner \(worker-1\) or lead may report outcome/,
  );

  const noHostRun = new TeamRun({ goal: "No host", members: ["a", "b"] });
  const noHostItem = noHostRun.post("a", { summary: "Work", assign: ["a"], track: true });
  assert.throws(
    () => noHostRun.post("b", { workItemId: noHostItem.workItemId!, report: "active", summary: "Steal" }),
    /Only the work owner \(a\) may report outcome/,
  );

  noHostRun.close();
  run.close();
});
