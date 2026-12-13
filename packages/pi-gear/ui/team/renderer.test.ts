import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { MemberTurnTracker } from "../../subagents/member-turn-tracker.ts";
import type { MemberTurnSnapshot, SwarmStatusSnapshot } from "../../subagents/swarm.ts";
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
    { expanded: false, outputPad: 0 },
    plainTheme,
    { getTurn: (id) => (id === "turn-2" ? currentTurn : undefined) },
  );
  assert.ok(liveComp);
  const runningText = liveComp.render(120).join("\n");
  assert.match(runningText, /Agent\(researcher-1: Inspect teams modules\)/);
  assert.doesNotMatch(runningText, /● Agent/);

  currentTurn = settledTurn;
  const settledText = liveComp.render(120).join("\n");
  assert.match(settledText, /● Agent\(researcher-1: Inspect teams modules\)/);
  assert.match(settledText, /1\/1 tools/);
  assert.match(settledText, /\$0\.008/);

  const expandedComp = renderMemberTurnMessage({ details: settledTurn }, { expanded: true, outputPad: 0 }, plainTheme);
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
  const post = {
    sequence: 1,
    author: "coordinator",
    createdAt: 1_000,
    summary: "Inspect renderer",
    assign: ["researcher-1"],
    refs: [],
  };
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
    getTurn: () => turn,
    getTurnForPost: (seq: number, member: string) => (seq === 1 && member === "researcher-1" ? turn : undefined),
    hasRunningPeerTurns: () => false,
    subscribeTurns: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    currentRun: () => ({ listPosts: () => [post] }) as never,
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
    assert.match(runningText, /Agent\(researcher-1: Inspect renderer\)/);
    assert.match(runningText, /0\/1 tools/);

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
    assert.match(doneText, /● Agent\(researcher-1: Inspect renderer\)/);
    assert.match(doneText, /\$0\.004/);
    assert.equal(listeners.size, 0);
  } finally {
    comp.dispose();
  }
});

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

  const report = renderTeamReportMessage({ details: snapshot }, { expanded: false, outputPad: 0 }, plainTheme).render(120).join("\n");
  assert.match(report, /Implement ✓ → Review ● → Verify ○/);
  assert.match(report, /worker-1 waiting · ↑500 ↓100 Σ600 · \$0\.003/);
});
