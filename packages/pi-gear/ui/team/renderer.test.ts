import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { TeamRun } from "pi-rostrix";
import { MemberTurnTracker } from "../../team/member-turn-tracker.ts";
import type { MemberTurnSnapshot, SwarmStatusSnapshot } from "../../team/swarm.ts";
import type { Theme } from "./format.ts";
import {
  BoardAssignResultComponent,
  PeerTurnRedrawDriver,
  renderBoardListResult,
  renderBoardPostResult,
  renderBoardReadResult,
  renderMemberTurnMessage,
  renderTeamReportMessage,
  renderTeamResult,
} from "./renderer.ts";

const plainTheme: Theme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

test("MemberTurnTracker captures tool activities, thinking, and token usage across assistant turns", () => {
  let updates = 0;
  const tracker = new MemberTurnTracker({
    turnId: "turn-1",
    member: "worker-1",
    role: "worker",
    task: "Implement LRU cache",
    requestDetail: "Write /tmp/lru.ts with tests",
    onUpdate: () => { updates++; },
  });

  tracker.handleEvent({
    type: "tool_execution_start",
    toolCallId: "tc-1",
    toolName: "read",
    args: { path: "src/index.ts" },
  } as unknown as AgentSessionEvent);
  tracker.handleEvent({
    type: "tool_execution_end",
    toolCallId: "tc-1",
    toolName: "read",
    result: "ok",
    isError: false,
  } as unknown as AgentSessionEvent);
  tracker.handleEvent({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Done implementing." }],
      usage: { input: 1_000, output: 250, cacheRead: 200, cacheWrite: 0, totalTokens: 1_450, cost: { total: 0.012 } },
    },
  } as unknown as AgentSessionEvent);

  const settled = tracker.complete("Posted diff to board");
  assert.ok(updates >= 3);
  assert.equal(settled.run.status, "success");
  assert.equal(settled.run.activities.length, 1);
  assert.equal(settled.run.activities[0]?.kind, "tool");
  assert.equal(settled.run.usage?.input, 1_000);
  assert.equal(settled.run.usage?.output, 250);
  assert.equal(settled.run.usage?.cost?.total, 0.012);
  assert.equal(settled.run.result, "Posted diff to board");
});

test("MemberTurnTracker clears active retry on auto_retry_end(success), computes pre-truncation display, and deduplicates codemode child calls", () => {
  const tracker = new MemberTurnTracker({
    turnId: "turn-retry",
    member: "reviewer-1",
    role: "reviewer",
    task: "Verify",
    cwd: "/workspace",
  });

  tracker.handleEvent({
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 3,
    errorMessage: "429 rate limit",
  } as unknown as AgentSessionEvent);
  assert.equal(tracker.snapshot().run.retry?.active, true);

  tracker.handleEvent({
    type: "auto_retry_end",
    success: true,
    attempt: 1,
  } as unknown as AgentSessionEvent);
  assert.equal(tracker.snapshot().run.retry?.active, false);
  assert.equal(tracker.snapshot().run.retry?.succeeded, true);

  // Nested codemode child call is ignored as a separate top-level row
  tracker.handleEvent({
    type: "tool_execution_start",
    toolCallId: "child-1",
    parentToolCallId: "parent-1",
    toolName: "read",
    args: { path: "secret.ts" },
  } as unknown as AgentSessionEvent);
  assert.equal(tracker.snapshot().run.activities.filter((a) => a.kind === "tool").length, 0);

  // Oversized grep result still gets structured match count before 16 KiB truncation
  const bigGrep = "src/a.ts\n" + Array.from({ length: 500 }, (_, i) => `  ${i + 1}: match line ${"x".repeat(40)}`).join("\n");
  tracker.handleEvent({
    type: "tool_execution_start",
    toolCallId: "grep-1",
    toolName: "grep",
    args: { pattern: "match" },
  } as unknown as AgentSessionEvent);
  tracker.handleEvent({
    type: "tool_execution_end",
    toolCallId: "grep-1",
    toolName: "grep",
    result: { content: [{ type: "text", text: bigGrep }], details: {} },
    isError: false,
  } as unknown as AgentSessionEvent);

  const toolAct = tracker.snapshot().run.activities.find((a) => a.kind === "tool");
  assert.equal(toolAct?.kind, "tool");
  assert.equal(toolAct?.display?.summary, "500 matches");
});

test("renderMemberTurnMessage resolves live updates and PeerTurnRedrawDriver stays zero-height", () => {
  const settledTurn: MemberTurnSnapshot = {
    turnId: "turn-2",
    member: "researcher-1",
    role: "researcher",
    task: "Inspect teams modules",
    requestDetail: "Read packages/pi-rostrix/src/teams/*",
    run: {
      status: "success",
      startedAt: 1_000,
      finishedAt: 5_200,
      activities: [{ kind: "tool", id: "t1", name: "read", status: "success" }],
      usage: { input: 1_200, output: 300, totalTokens: 1_500, cost: { total: 0.008 } },
      result: "Found 3 modules.",
    },
  };
  const { finishedAt: _doneAt, ...runningBase } = settledTurn.run;
  const runningTurn: MemberTurnSnapshot = {
    ...settledTurn,
    run: { ...runningBase, status: "running" },
  };

  let currentTurn: MemberTurnSnapshot = runningTurn;
  const liveComp = renderMemberTurnMessage(
    { details: runningTurn },
    { expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "" },
    plainTheme,
    { getTurn: (id) => (id === "turn-2" ? currentTurn : undefined) },
  );
  assert.ok(liveComp);
  const runningText = liveComp.render(120).join("\n");
  assert.match(runningText, /researcher-1 · Inspect teams modules/);
  assert.doesNotMatch(runningText, /✓ researcher-1/);

  currentTurn = settledTurn;
  const settledText = liveComp.render(120).join("\n");
  assert.match(settledText, /✓ researcher-1 · Inspect teams modules/);
  assert.match(settledText, /Tokens 1\.5k \(observed turns\)/);

  const expandedComp = renderMemberTurnMessage({ details: settledTurn }, { expanded: true, outputPad: 0, keyText: () => "", keyHint: () => "" }, plainTheme);
  assert.ok(expandedComp);
  const expandedText = expandedComp.render(120).join("\n");
  assert.match(expandedText, /Read packages\/pi-rostrix\/src\/teams\/\*/);
  assert.match(expandedText, /Found 3 modules\./);

  let renders = 0;
  let runningPeer = true;
  const listeners = new Set<() => void>();
  const driver = new PeerTurnRedrawDriver(
    {
      hasRunningPeerTurns: () => runningPeer,
      subscribeTurns: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
    { requestRender: () => { renders++; } } as never,
  );
  try {
    assert.deepEqual(driver.render(), []);
    runningPeer = false;
    for (const fn of listeners) fn();
    assert.ok(renders >= 1);
  } finally {
    driver.dispose();
  }
});

test("renderBoardPostResult renders live Agent(member) cards in place when assigning teammates", () => {
  const run = new TeamRun({
    goal: "Renderer test",
    members: ["coordinator", "researcher-1"],
    hostMember: "coordinator",
  });
  const post = run.post("coordinator", {
    summary: "Inspect renderer",
    assign: ["researcher-1"],
  });
  let turn: MemberTurnSnapshot = {
    turnId: "turn-inline",
    member: "researcher-1",
    role: "researcher",
    task: "Inspect renderer",
    run: {
      status: "running",
      startedAt: Date.now(),
      activities: [{ kind: "tool", id: "t1", name: "read", status: "running" }],
    },
  };
  const listeners = new Set<() => void>();
  let invalidations = 0;
  const swarmStub = {
    getTurnForPost: (seq: number, member: string) => (seq === post.sequence && member === "researcher-1" ? turn : undefined),
    subscribeTurns: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    currentRun: () => run,
  };

  const comp = renderBoardPostResult(
    { content: [{ type: "text", text: "{}" }], details: post },
    { expanded: false, isPartial: false },
    plainTheme,
    { invalidate: () => { invalidations++; }, args: { assign: ["researcher-1"], summary: "Inspect renderer" } },
    swarmStub,
  );
  assert.ok(comp instanceof BoardAssignResultComponent);
  try {
    const runningText = comp.render(120).join("\n");
    assert.doesNotMatch(runningText, /^Team · /m);
    assert.match(runningText, /researcher-1 · Inspect renderer/);
    assert.match(runningText, /◌ Read/);

    turn = {
      ...turn,
      run: {
        status: "success",
        startedAt: 1_000,
        finishedAt: 3_500,
        activities: [{ kind: "tool", id: "t1", name: "read", status: "success" }],
        usage: { input: 500, output: 100, totalTokens: 600, cost: { total: 0.004 } },
      },
    };
    for (const fn of listeners) fn();
    assert.ok(invalidations >= 1);
    const doneText = comp.render(120).join("\n");
    assert.match(doneText, /✓ researcher-1 · Inspect renderer\s+2\.5s/);
    assert.match(doneText, /Tokens 600 \(observed turns\)/);
    assert.equal(listeners.size, 0);
  } finally {
    comp.dispose();
  }

  // Historical post from a prior run (same sequence, different timestamp) ignores current run's turn and does not spin
  const stalePost = { ...post, createdAt: post.createdAt - 10_000 };
  const staleComp = renderBoardPostResult(
    { content: [{ type: "text", text: "{}" }], details: stalePost },
    { expanded: false, isPartial: false },
    plainTheme,
    { args: { assign: ["researcher-1"], summary: "Inspect renderer" } },
    swarmStub,
  );
  assert.ok(staleComp instanceof BoardAssignResultComponent);
  try {
    assert.match(staleComp.render(120).join("\n"), /● Board #1 → researcher-1 · Inspect renderer/);
    assert.equal(listeners.size, 0);
  } finally {
    staleComp.dispose();
  }

  // Posts beyond page size 50 and invalid sequences do not throw
  let post55 = post;
  for (let i = 2; i <= 55; i++) {
    post55 = run.post("coordinator", { summary: `Post ${i}`, assign: ["researcher-1"] });
  }
  const comp55 = renderBoardPostResult(
    { content: [{ type: "text", text: "{}" }], details: post55 },
    { expanded: false, isPartial: false },
    plainTheme,
    { args: { assign: ["researcher-1"], summary: "Post 55" } },
    { ...swarmStub, getTurnForPost: (seq, member) => (seq === 55 && member === "researcher-1" ? turn : undefined) },
  );
  assert.ok(comp55 instanceof BoardAssignResultComponent);
  try {
    assert.match(comp55.render(120).join("\n"), /✓ researcher-1 · Inspect renderer/);
  } finally {
    comp55.dispose();
  }

  for (const badSeq of [0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
    const badPost = { ...post, sequence: badSeq };
    const badComp = renderBoardPostResult(
      { content: [{ type: "text", text: "{}" }], details: badPost },
      { expanded: false, isPartial: false },
      plainTheme,
      { args: { assign: ["researcher-1"], summary: "Inspect renderer" } },
      swarmStub,
    );
    assert.ok(badComp instanceof BoardAssignResultComponent);
    try {
      assert.match(badComp.render(120).join("\n"), /● Board #.*→ researcher-1 · Inspect renderer/);
      assert.equal(listeners.size, 0);
    } finally {
      badComp.dispose();
    }
  }
  run.close();
});

for (const transition of ["retire", "reset", "close", "dispose"] as const) {
  test(`assignment cards stop showing live work after ${transition}`, (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000 });
    const teammates = ["worker-1", "worker-2", "reviewer-1"];
    const runOptions = { goal: "Renderer test", members: ["coordinator", ...teammates], hostMember: "coordinator" };
    const run = new TeamRun(runOptions);
    let currentRun = run;
    const post = run.post("coordinator", { summary: "Check assignment lifecycle", assign: teammates });
    const running: MemberTurnSnapshot = {
      turnId: "active-turn",
      member: "worker-2",
      role: "worker",
      task: "Active assignment",
      run: { status: "running", startedAt: Date.now(), activities: [{ kind: "tool", id: "t1", name: "read", status: "running" }] },
    };
    const settled: MemberTurnSnapshot = {
      turnId: "settled-turn",
      member: "reviewer-1",
      role: "reviewer",
      task: "Settled assignment",
      run: { status: "success", startedAt: 500, finishedAt: 800, activities: [] },
    };
    const turns = new Map([[running.member, running], [settled.member, settled]]);
    const listeners = new Set<() => void>();
    const emitTurns = () => { for (const listener of listeners) listener(); };
    let invalidations = 0;
    const invalidate = () => { invalidations++; };
    const swarm = {
      getTurnForPost: (sequence: number, member: string) => (sequence === post.sequence ? turns.get(member) : undefined),
      subscribeTurns: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      currentRun: () => currentRun,
    };
    const result = { content: [], details: post };
    const options = { expanded: false, isPartial: false };
    const comp = renderBoardPostResult(result, options, plainTheme, { invalidate }, swarm);
    assert.ok(comp instanceof BoardAssignResultComponent);
    try {
      const initial = comp.render(120).join("\n");
      assert.match(initial, /○ worker-1 · Check assignment lifecycle\s+Queued/);
      assert.match(initial, /⠋ worker-2 · Active assignment/);
      assert.match(initial, /✓ reviewer-1 · Settled assignment/);
      assert.equal(listeners.size, 1);

      if (transition === "retire") {
        run.retireMember("worker-1");
        emitTurns();
        assert.equal(listeners.size, 1);
        const invalidationsAfterQueuedRetirement = invalidations;
        t.mock.timers.tick(100);
        assert.ok(invalidations > invalidationsAfterQueuedRetirement);
        const mixed = comp.render(120).join("\n");
        assert.match(mixed, /✗ worker-1 · Check assignment lifecycle\s+Retired/);
        assert.match(mixed, /⠙ worker-2 · Active assignment/);
        run.retireMember("worker-2");
      } else if (transition === "reset") {
        run.close();
        currentRun = new TeamRun(runOptions);
        const replacement = currentRun.post("coordinator", { summary: post.summary, assign: teammates });
        assert.deepEqual(replacement, post);
        turns.clear();
        turns.set(running.member, { ...running, task: "Replacement assignment" });
      } else {
        if (transition === "dispose") turns.clear();
        run.close();
      }

      const invalidationsBeforeTransition = invalidations;
      emitTurns();
      assert.equal(invalidations, invalidationsBeforeTransition + 1);
      const terminal = comp.render(120).join("\n");
      const icon = transition === "retire" ? "✗" : "?";
      const statusSuffix = transition === "retire" ? "Retired" : "unknown";
      assert.match(terminal, new RegExp(`\\${icon} worker-1 · Check assignment lifecycle\\s+${statusSuffix}`), terminal);
      assert.match(terminal, new RegExp(`\\${icon} worker-2 · Active assignment\\s+${statusSuffix}`), terminal);
      assert.match(terminal, /✓ reviewer-1 · Settled assignment/);
      assert.equal(listeners.size, 0);

      t.mock.timers.tick(20_000);
      assert.equal(invalidations, invalidationsBeforeTransition + 1);
      assert.equal(renderBoardPostResult(result, options, plainTheme, { invalidate, lastComponent: comp }, swarm), comp);
      assert.equal(comp.render(120).join("\n"), terminal);
      assert.equal(listeners.size, 0);
    } finally {
      comp.dispose();
      run.close();
      currentRun.close();
    }
  });
}

test("board and team tool renderers produce clean single-line collapsed and structured expanded views", () => {
  const post = {
    sequence: 1,
    author: "coordinator",
    createdAt: 1,
    summary: "Audit swarm lifecycle",
    assign: ["researcher-1", "researcher-2"],
    refs: ["swarm.ts"],
    detailRef: "abcdef1234567890",
  };
  const postCollapsed = renderBoardPostResult(
    { content: [{ type: "text", text: JSON.stringify(post) }], details: post },
    { expanded: false, isPartial: false },
    plainTheme,
    { args: { summary: post.summary, detail: "Check dispose and reset", assign: post.assign } },
  ).render(120).join("\n");
  assert.match(postCollapsed, /● Board #1 → researcher-1, researcher-2 · Audit swarm lifecycle/);

  const postExpanded = renderBoardPostResult(
    { content: [{ type: "text", text: JSON.stringify(post) }], details: post },
    { expanded: true, isPartial: false },
    plainTheme,
    { args: { summary: post.summary, detail: "Check dispose and reset", assign: post.assign } },
  ).render(120).join("\n");
  assert.match(postExpanded, /Check dispose and reset/);
  assert.match(postExpanded, /ref abcdef1234567890/);

  const listCollapsed = renderBoardListResult(
    { content: [{ type: "text", text: JSON.stringify([post]) }], details: [post] },
    { expanded: false, isPartial: false },
    plainTheme,
    {},
  ).render(120).join("\n");
  assert.match(listCollapsed, /● Board list · 1 post/);

  const readCollapsed = renderBoardReadResult(
    { content: [{ type: "text", text: "Detailed report body" }], details: { ref: "abcdef1234567890" } },
    { expanded: false, isPartial: false },
    plainTheme,
    { args: { ref: "abcdef1234567890" } },
  ).render(120).join("\n");
  assert.match(readCollapsed, /● Board read · abcdef12… \(20 chars\)/);

  const snapshot: SwarmStatusSnapshot = {
    runId: "run-1",
    teamId: "default",
    goal: "Ship feature",
    members: [
      { id: "coordinator", role: "coordinator", status: "waiting" },
      { id: "worker-1", role: "worker", status: "waiting", usage: { input: 500, output: 100, totalTokens: 600, cost: { total: 0.003 } } },
    ],
    workflow: {
      workflowId: "implement-review",
      label: "Implement and review",
      goal: "Ship feature",
      status: "active",
      currentStage: "review",
      stages: [
        { id: "implement", label: "Implement", status: "completed", owners: ["worker"] },
        { id: "review", label: "Review", status: "active", owners: ["reviewer"] },
        { id: "verify", label: "Verify", status: "pending", owners: ["coordinator"] },
      ],
      history: [{ fromStage: "implement", toStage: "review", timestamp: 2 }],
    },
    recentPosts: [post],
  };

  const teamCollapsed = renderTeamResult(
    { content: [{ type: "text", text: JSON.stringify(snapshot) }], details: snapshot },
    { expanded: false, isPartial: false },
    plainTheme,
    { args: { action: "status" } },
  ).render(120).join("\n");
  assert.match(teamCollapsed, /● Team status · 1 teammate · implement-review \(review\)/);

  const report = renderTeamReportMessage({ details: {
    ...snapshot,
    members: snapshot.members.map(member => ({ ...member, queued: 2 })),
    recentPosts: [{ ...post, contextRef: "test-plan/3" }],
  } }, { expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "" }, plainTheme).render(120).join("\n");
  assert.match(report, /Implement ✓ → Review ● → Verify ○/);
  assert.match(report, /plan step 3/);
  assert.match(report, /worker-1 waiting · 2 queued · ↑500 ↓100 Σ600 · \$0\.003/);
});

test("renderMemberTurnMessage degrades unsettled historical anchors to unknown while resolving settled history", () => {
  const runningAnchor: MemberTurnSnapshot = {
    turnId: "hist-orphan",
    member: "worker-1",
    role: "worker",
    task: "Interrupted task",
    run: {
      status: "running",
      startedAt: 1_000,
      activities: [{ kind: "tool", id: "t1", name: "bash", args: { command: "bun test" }, status: "running", startedAt: 1_100 }],
    },
  };
  const settledHistory: MemberTurnSnapshot = {
    turnId: "hist-settled",
    member: "worker-2",
    role: "worker",
    task: "Finished task",
    run: {
      status: "success",
      startedAt: 1_000,
      finishedAt: 2_500,
      activities: [],
      result: "All done",
    },
  };
  const lookup = {
    getTurn: () => undefined,
    getHistoricalTurn: (turnId: string) => (turnId === "hist-orphan" ? runningAnchor : turnId === "hist-settled" ? settledHistory : undefined),
  };

  const orphanComp = renderMemberTurnMessage(
    { details: runningAnchor },
    { expanded: true, outputPad: 0, keyText: () => "", keyHint: () => "" },
    plainTheme,
    lookup,
  );
  assert.ok(orphanComp);
  const orphanText = orphanComp.render(120).join("\n");
  assert.match(orphanText, /\? worker-1 · Interrupted task\s+unknown/);
  assert.match(orphanText, /\? Bash bun test/);

  const settledComp = renderMemberTurnMessage(
    { details: { ...settledHistory, run: { status: "running", startedAt: 1_000, activities: [] } } },
    { expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "" },
    plainTheme,
    lookup,
  );
  assert.ok(settledComp);
  const settledText = settledComp.render(120).join("\n");
  assert.match(settledText, /✓ worker-2 · Finished task/);
});

test("MemberTurnTracker preserves pre-truncation display metadata on tool_execution_end for oversized args", () => {
  const tracker = new MemberTurnTracker({
    turnId: "oversized-args-turn",
    member: "worker-1",
    role: "worker",
    task: "Write large file",
    cwd: "/workspace",
  });

  const largeContent = Array.from({ length: 600 }, (_, i) => `export const line${i} = "${"x".repeat(30)}";`).join("\n");
  assert.ok(largeContent.length > 16_384);

  tracker.handleEvent({
    type: "tool_execution_start",
    toolCallId: "write-big",
    toolName: "write",
    args: { path: "/workspace/src/generated.ts", content: largeContent },
  } as never);
  tracker.handleEvent({
    type: "tool_execution_end",
    toolCallId: "write-big",
    toolName: "write",
    result: { content: [{ type: "text", text: "Wrote file" }], details: {} },
    isError: false,
  } as never);

  const snap = tracker.complete("Done");
  const writeActivity = snap.run.activities.find((a) => a.kind === "tool" && a.id === "write-big");
  assert.ok(writeActivity && writeActivity.kind === "tool");
  assert.ok(typeof writeActivity.args?.truncated === "string", "stored args should remain truncated");
  assert.equal(writeActivity.display?.status, "success");
  assert.equal(writeActivity.display?.target, "src/generated.ts");
  assert.equal(writeActivity.display?.summary, "600 lines");
});

test("historical renderMemberTurnMessage without onToggle requests render on click and toggles activities", () => {
  const historicalTurn: MemberTurnSnapshot = {
    turnId: "hist-click-no-callback",
    member: "reviewer-1",
    role: "reviewer",
    task: "Review PR #41",
    run: {
      status: "success",
      startedAt: 1_000,
      finishedAt: 3_000,
      activities: [
        { kind: "tool", id: "t1", name: "read", args: { path: "packages/pi-gear/ui/tools/index.ts" }, status: "success", startedAt: 1_100, finishedAt: 1_200 },
      ],
      result: "LGTM after P2 fixes",
    },
  };
  const lookup = {
    getTurn: () => undefined,
    getHistoricalTurn: (turnId: string) => (turnId === historicalTurn.turnId ? historicalTurn : undefined),
  };

  // No onToggle callback passed (matches registerEntryRenderer / registerMessageRenderer)
  const comp = renderMemberTurnMessage(
    { details: historicalTurn },
    { expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "" },
    plainTheme,
    lookup,
  );
  assert.ok(comp);

  const collapsedText = comp.render(120).join("\n");
  assert.match(collapsedText, /✓ reviewer-1 · Review PR #41/);
  assert.doesNotMatch(collapsedText, /Read packages\/pi-gear\/ui\/tools\/index\.ts/);

  const clickEvent = {
    type: "click" as const,
    button: "left" as const,
    x: 4,
    y: 0,
    screenX: 4,
    screenY: 0,
    width: 120,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
  };
  const expandResult = comp.handleMouse?.(clickEvent);
  assert.deepEqual(expandResult, { handled: true, render: true });

  const expandedText = comp.render(120).join("\n");
  assert.match(expandedText, /Read packages\/pi-gear\/ui\/tools\/index\.ts/);

  const collapseResult = comp.handleMouse?.(clickEvent);
  assert.deepEqual(collapseResult, { handled: true, render: true });
  assert.doesNotMatch(comp.render(120).join("\n"), /Read packages\/pi-gear\/ui\/tools\/index\.ts/);
});

test("renderBoardPostResult restores historical teammate tree after restart and expands on click", () => {
  const historicalPost = {
    sequence: 1,
    author: "coordinator",
    createdAt: 1_700_000_000_000,
    summary: "Peer handoff smoke test",
    assign: ["researcher"],
    refs: [],
    detailRef: "post-ref-restart-1",
  };
  const historicalTurn: MemberTurnSnapshot = {
    turnId: "hist-board-turn-1",
    member: "researcher",
    role: "researcher",
    task: "Peer handoff smoke test",
    run: {
      status: "success",
      startedAt: 1_000,
      finishedAt: 2_500,
      activities: [
        { kind: "tool", id: "t1", name: "read", args: { path: "packages/pi-gear/ui/team/tree.ts" }, status: "success", startedAt: 1_100, finishedAt: 1_200 },
      ],
      result: "Handed off to reviewer",
    },
  };

  // Fresh swarm after pi restart (new empty run -> postInCurrentRun is false)
  const freshSwarm = {
    currentRun: () => ({
      snapshot: () => ({ id: "fresh-run", status: "open" as const }),
      listPosts: () => [],
      memberState: () => "waiting" as const,
    }),
    getTurn: () => undefined,
    getTurnForPost: () => undefined,
    subscribeTurns: () => () => {},
    hasRunningPeerTurns: () => false,
  };
  const history = {
    getTurnForPost: (post: { sequence: number; detailRef?: string }, member: string) =>
      post.detailRef === historicalPost.detailRef && member === "researcher" ? historicalTurn : undefined,
  };

  const component = renderBoardPostResult(
    { content: [{ type: "text", text: JSON.stringify(historicalPost) }], details: historicalPost },
    { expanded: false, isPartial: false },
    plainTheme,
    {
      args: { summary: historicalPost.summary, assign: historicalPost.assign },
      isError: false,
      lastComponent: undefined,
      invalidate: () => {},
    },
    freshSwarm as never,
    history,
  );

  const collapsed = component.render(120).join("\n");
  assert.doesNotMatch(collapsed, /^Team · /m);
  assert.match(collapsed, /✓ researcher · Peer handoff smoke test/);
  assert.doesNotMatch(collapsed, /Read packages\/pi-gear\/ui\/team\/tree\.ts/);

  const click = component.handleMouse?.({
    type: "click",
    button: "left",
    x: 4,
    y: 0,
    screenX: 4,
    screenY: 0,
    width: 120,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.deepEqual(click, { handled: true, render: true });
  assert.match(component.render(120).join("\n"), /Read packages\/pi-gear\/ui\/team\/tree\.ts/);
});

test("renderBoardPostResult labels multi-member assignments with Board #<seq> instead of Team", () => {
  const run = new TeamRun({
    goal: "Review auth changes",
    members: ["coordinator", "reviewer-1", "reviewer-2"],
    hostMember: "coordinator",
  });
  const post = run.post("coordinator", {
    summary: "Parallel auth review",
    assign: ["reviewer-1", "reviewer-2"],
  });
  const swarmStub = {
    getTurnForPost: () => undefined,
    subscribeTurns: () => () => {},
    currentRun: () => run,
  };

  const component = renderBoardPostResult(
    { content: [{ type: "text", text: "{}" }], details: post },
    { expanded: false, isPartial: false },
    plainTheme,
    { invalidate: () => {}, args: { assign: post.assign, summary: post.summary } },
    swarmStub,
  );
  assert.ok(component instanceof BoardAssignResultComponent);
  try {
    const rendered = component.render(120).join("\n");
    assert.match(rendered, new RegExp(`Board #${post.sequence} · Parallel auth review\\s+2 members`));
    assert.doesNotMatch(rendered, /^Team · /m);
    assert.match(rendered, /reviewer-1 · Parallel auth review/);
    assert.match(rendered, /reviewer-2 · Parallel auth review/);
  } finally {
    component.dispose();
  }
});

test("BoardAssignResultComponent resolves custom member role via swarm.resolveMember", () => {
  const run = new TeamRun({
    goal: "Audit",
    members: ["coordinator", "sec-a"],
    hostMember: "coordinator",
  });
  const post = run.post("coordinator", {
    summary: "Security audit",
    assign: ["sec-a"],
  });
  const resolvedRoles: string[] = [];
  const component = renderBoardPostResult(
    { content: [{ type: "text", text: "{}" }], details: post },
    { expanded: false, isPartial: false },
    plainTheme,
    { invalidate: () => {}, args: { assign: post.assign, summary: post.summary } },
    {
      getTurnForPost: () => undefined,
      subscribeTurns: () => () => {},
      currentRun: () => run,
      resolveMember: (memberId: string) => {
        resolvedRoles.push(memberId);
        return memberId === "sec-a"
          ? { memberId: "sec-a", alias: "sec-a", role: "reviewer", agentId: "custom:sec-reviewer" }
          : undefined;
      },
    },
  );
  assert.ok(component instanceof BoardAssignResultComponent);
  try {
    assert.deepEqual(resolvedRoles, ["sec-a"]);
    assert.match(component.render(120).join("\n"), /sec-a · Security audit/);
  } finally {
    component.dispose();
  }
});

test("renderBoardPostResult expanded passive post shows workItemId and report metadata", () => {
  const run = new TeamRun({
    goal: "Track work",
    members: ["coordinator", "worker-1"],
    hostMember: "coordinator",
  });
  const tracked = run.post("coordinator", { summary: "Task", assign: ["worker-1"], track: true });
  const reportPost = run.post("coordinator", {
    workItemId: tracked.workItemId!,
    report: "blocked",
    summary: "Waiting on token",
    detail: "Missing secret",
  });

  const component = renderBoardPostResult(
    { content: [{ type: "text", text: "{}" }], details: reportPost },
    { expanded: true, isPartial: false },
    plainTheme,
    { args: { summary: reportPost.summary, detail: "Missing secret" } },
  );
  const rendered = component.render(120).join("\n");
  assert.match(rendered, new RegExp(`work ${tracked.workItemId!.slice(0, 8)}`));
  assert.match(rendered, /report blocked/);
});
