import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RetainedMemberSession, TeamRun } from "pi-rostrix";
import { SessionSwarm } from "../../team/swarm.ts";
import {
  aggregateSessionMetrics,
  attachSessionMetrics,
  computeCriticalPathMs,
  measureContentBytes,
  observeAgentSessionEvent,
  observeRetryEvent,
  SessionMetricsCollector,
  SessionMetricsObserver,
} from "./metrics.ts";
import {
  createToolStatsTracker,
  summarizeSessionUsage,
  type SessionEntryLike,
} from "./state.ts";

function createFakeExtensionApi() {
  const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => void>>();
  const pi = {
    on(event: string, handler: (event: unknown, ctx?: unknown) => void) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
  } as unknown as ExtensionAPI;

  const emit = (event: string, payload: unknown, ctx?: unknown) => {
    for (const handler of handlers.get(event) ?? []) {
      handler(payload, ctx);
    }
  };

  return { pi, emit, registeredEvents: () => [...handlers.keys()] };
}

test("summarizeSessionUsage and SessionMetricsObserver handle Pi 1.11.0 zero-initialized cache fields and retroactive cold turns", () => {
  const cases: Array<{
    name: string;
    entries: SessionEntryLike[];
    cacheSupported?: boolean | undefined;
    expectedWeighted: number | undefined;
    expectedPromptTokens: number;
    expectedReadTokens: number;
  }> = [
    {
      name: "non-caching provider with Pi 1.11.0 zero cacheRead/cacheWrite returns undefined",
      entries: [
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 1500, output: 120, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
          },
        },
      ],
      expectedWeighted: undefined,
      expectedPromptTokens: 0,
      expectedReadTokens: 0,
    },
    {
      name: "provider without cache fields reports undefined instead of 0",
      entries: [
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 500, output: 100, cost: { total: 0.01 } },
          },
        },
      ],
      expectedWeighted: undefined,
      expectedPromptTokens: 0,
      expectedReadTokens: 0,
    },
    {
      name: "cold turn with cacheSupported: true reports 0%",
      entries: [
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
          },
        },
      ],
      cacheSupported: true,
      expectedWeighted: 0,
      expectedPromptTokens: 1000,
      expectedReadTokens: 0,
    },
    {
      name: "explicit zero cacheRead with cacheWrite > 0 reports 0%",
      entries: [
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 800 },
          },
        },
      ],
      expectedWeighted: 0,
      expectedPromptTokens: 1000,
      expectedReadTokens: 0,
    },
    {
      name: "cold zero-cache turn 1 followed by warm turn 2 retroactively includes turn 1 in denominator",
      entries: [
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0 },
          },
        },
      ],
      expectedWeighted: 40,
      expectedPromptTokens: 2000,
      expectedReadTokens: 800,
    },
    {
      name: "weighted across warm turn 1 and zero-cache turn 2 (~8.18% weighted)",
      entries: [
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 1000, output: 100, cacheRead: 100, cacheWrite: 0, cost: { total: 0.01 } },
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 122, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } },
          },
        },
      ],
      expectedWeighted: (100 / 1222) * 100,
      expectedPromptTokens: 1222,
      expectedReadTokens: 100,
    },
  ];

  for (const tc of cases) {
    const usage = summarizeSessionUsage(tc.entries, undefined, 0, {
      cacheSupported: tc.cacheSupported,
    });
    const observer = new SessionMetricsObserver({ cacheSupported: tc.cacheSupported });
    observer.resetFromEntries(tc.entries);
    const snap = observer.snapshot();

    assert.equal(snap.usage.cacheReportedPromptTokens, tc.expectedPromptTokens, tc.name);
    assert.equal(snap.usage.cacheReportedReadTokens, tc.expectedReadTokens, tc.name);
    if (tc.expectedWeighted === undefined) {
      assert.equal(usage.cacheHitRate, undefined, tc.name);
      assert.equal(snap.usage.cacheHitRate, undefined, tc.name);
    } else {
      assert.ok(usage.cacheHitRate !== undefined, tc.name);
      assert.ok(snap.usage.cacheHitRate !== undefined, tc.name);
      assert.ok(Math.abs(usage.cacheHitRate - tc.expectedWeighted) < 1e-6, tc.name);
      assert.ok(Math.abs(snap.usage.cacheHitRate - tc.expectedWeighted) < 1e-6, tc.name);
    }
  }
});

test("ToolStatsTracker separates outer and nested calls, deduplicates starts/ends, recursively prunes grandchildren, clears on agent_end, and skips unfinished nested calls on replay", () => {
  const tracker = createToolStatsTracker();

  tracker.recordStart("cm-1", "codemode");
  tracker.recordStart("cm-1/1", "read", "cm-1");
  tracker.recordEnd("cm-1/1", "read", false, "cm-1");
  tracker.recordEnd("cm-1/1", "read", false, "cm-1"); // duplicate end ignored
  tracker.recordStart("cm-1/1", "read", "cm-1"); // late/duplicate start for completed id ignored
  assert.deepEqual(tracker.snapshot().activeNestedTools, []);

  // Intermediate nested tool finishing prunes its own orphaned grandchildren
  tracker.recordStart("cm-1/2", "wrapper", "cm-1");
  tracker.recordStart("cm-1/2/1", "grep", "cm-1/2");
  tracker.recordStart("cm-1/2/1/1", "find", "cm-1/2/1");
  tracker.recordEnd("cm-1/2", "wrapper", true, "cm-1");
  assert.deepEqual(tracker.snapshot().activeNestedTools, []);

  // Outer tool finishing recursively prunes orphaned child + grandchild
  tracker.recordStart("cm-1/3", "find", "cm-1");
  tracker.recordStart("cm-1/3/1", "read", "cm-1/3");
  tracker.recordEnd("cm-1", "codemode", false);
  tracker.recordEnd("cm-1", "codemode", false); // duplicate end ignored
  tracker.recordStart("cm-1", "codemode"); // late start for completed outer id ignored

  const live = tracker.snapshot();
  assert.equal(live.total, 1);
  assert.equal(live.errors, 0);
  assert.deepEqual(live.activeTools, []);
  assert.equal(live.nestedTotal, 2);
  assert.equal(live.nestedErrors, 1);
  assert.deepEqual(live.activeNestedTools, []);
  assert.equal(live.nestedPartial, undefined);

  // Stale active tools are cleared via clearActive()
  tracker.recordStart("stale-outer", "bash");
  tracker.recordStart("stale-outer/1", "read", "stale-outer");
  assert.deepEqual(tracker.snapshot().activeTools, ["bash"]);
  tracker.clearActive();
  assert.deepEqual(tracker.snapshot().activeTools, []);
  assert.deepEqual(tracker.snapshot().activeNestedTools, []);

  // Rebuild from transcript with status: "unfinished" skips it and marks nestedPartial: true
  const entries: SessionEntryLike[] = [
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "codemode",
        isError: false,
        nestedCalls: {
          complete: true,
          calls: [
            { id: "cm-1/1", name: "read", status: "ok", durationMs: 12 },
            { id: "cm-1/2", name: "grep", status: "error", durationMs: 5 },
            { id: "cm-1/3", name: "find", status: "unfinished", durationMs: 99 },
          ],
        },
      },
    },
  ];
  tracker.resetFromEntries(entries);
  const rebuilt = tracker.snapshot();
  assert.equal(rebuilt.total, 1);
  assert.equal(rebuilt.errors, 0);
  assert.equal(rebuilt.nestedTotal, 2);
  assert.equal(rebuilt.nestedErrors, 1);
  assert.equal(rebuilt.nestedPartial, true);
});

test("SessionMetricsObserver tracks wall time, first delta, parallel critical path, pre-execution boundaries, compaction usage, and strips sensitive content", () => {
  let clock = 1000;
  const observer = new SessionMetricsObserver({
    identity: { sessionId: "s-1", role: "main" },
    now: () => clock,
  });

  observer.onAgentStart();
  observer.onTurnStart();
  clock = 1040;
  observer.onMessageUpdate({ assistantMessageEvent: { type: "text_delta" } });

  // Two overlapping parallel outer calls: [1100, 1200] and [1150, 1300]
  // Cumulative duration = 100 + 150 = 250ms; critical path union = 200ms
  clock = 1100;
  observer.onToolExecutionStart({ toolCallId: "t1", toolName: "read" });
  clock = 1150;
  observer.onToolExecutionStart({ toolCallId: "t2", toolName: "grep" });

  const secretPayload = "SECRET_TOKEN_DO_NOT_RECORD /private/path/id_rsa";
  observer.onToolResult({
    toolCallId: "t1",
    toolName: "read",
    content: [{ type: "text", text: secretPayload }],
  });
  clock = 1200;
  observer.onToolExecutionEnd({ toolCallId: "t1", toolName: "read", isError: false, durationMs: 100 });

  observer.onToolResult({
    toolCallId: "t2",
    toolName: "grep",
    content: [{ type: "text", text: "match" }],
  });
  clock = 1300;
  observer.onToolExecutionEnd({ toolCallId: "t2", toolName: "grep", isError: true, durationMs: 150 });

  // Blocked call that waited 5000ms at permission prompt before being denied:
  // durationMs is undefined -> must NOT inflate criticalPathDurationMs, and measures result bytes from event.result.content
  clock = 1310;
  observer.onToolExecutionStart({ toolCallId: "t3", toolName: "bash" });
  clock = 6310;
  observer.onToolExecutionEnd({
    toolCallId: "t3",
    toolName: "bash",
    isError: true,
    result: { content: [{ type: "text", text: "Access denied by policy" }] },
  });

  // Pre-execution abort and validation failures (durationMs undefined) count as error, not blocked
  clock = 6320;
  observer.onToolExecutionStart({ toolCallId: "t4", toolName: "read" });
  clock = 6400;
  observer.onToolExecutionEnd({
    toolCallId: "t4",
    toolName: "read",
    isError: true,
    result: { content: [{ type: "text", text: "Operation aborted" }] },
  });
  observer.onToolExecutionEnd({
    toolCallId: "t5",
    toolName: "edit",
    isError: true,
    result: { content: [{ type: "text", text: 'Validation failed for tool "edit": missing path' }] },
  });

  observer.onUsage({ input: 500, output: 100, cacheRead: 250, cacheWrite: 250, cost: { total: 0.02 } }, true);
  observer.onCompaction({ input: 300, output: 50, cost: { total: 0.005 } });
  clock = 6500;
  observer.onTurnEnd(false);
  observer.onAgentEnd();

  const snap = observer.snapshot();
  assert.equal(snap.wallTimeMs, 5500);
  assert.equal(snap.turns, 1);
  assert.equal(snap.firstDeltaMs.count, 1);
  assert.equal(snap.firstDeltaMs.lastMs, 40);
  assert.equal(snap.tools.outerTotal, 5);
  assert.equal(snap.tools.outerErrors, 4);
  assert.equal(snap.tools.outerBlocked, 1);
  assert.equal(snap.tools.cumulativeDurationMs, 250);
  assert.equal(snap.tools.nestedCumulativeDurationMs, 0);
  // Pre-execution failures did NOT enter toolIntervals -> criticalPathDurationMs stays 200ms <= 250ms
  assert.equal(snap.tools.criticalPathDurationMs, 200);
  assert.equal(
    snap.tools.resultBytesTotal,
    measureContentBytes([
      { type: "text", text: secretPayload },
      { type: "text", text: "match" },
      { type: "text", text: "Access denied by policy" },
      { type: "text", text: "Operation aborted" },
      { type: "text", text: 'Validation failed for tool "edit": missing path' },
    ]),
  );
  assert.equal(snap.compactions, 1);
  assert.equal(snap.usage.input, 800);
  assert.equal(snap.usage.output, 150);
  assert.ok(Math.abs(snap.usage.cost - 0.025) < 1e-9);
  assert.equal(snap.usage.cacheHitRate, 25);
  assert.equal(snap.usage.latestCacheHitRate, 25);

  const serialized = JSON.stringify(snap);
  assert.equal(serialized.includes("SECRET_TOKEN_DO_NOT_RECORD"), false);
  assert.equal(serialized.includes("id_rsa"), false);
});

test("SessionMetricsObserver separates nested duration and breakdowns from outer and recursively prunes grandchildren", () => {
  let clock = 0;
  const observer = new SessionMetricsObserver({ now: () => clock });

  observer.onAgentStart(0);
  observer.onTurnStart(0);
  observer.onToolExecutionStart({ toolCallId: "cm-1", toolName: "codemode" }, 10);
  observer.onToolExecutionStart({ toolCallId: "cm-1/1", toolName: "read", parentToolCallId: "cm-1" }, 20);
  observer.onToolExecutionStart({ toolCallId: "cm-1/1/1", toolName: "find", parentToolCallId: "cm-1/1" }, 25);
  observer.onToolResult({
    toolCallId: "cm-1/1/1",
    toolName: "find",
    parentToolCallId: "cm-1/1",
    content: [{ type: "text", text: "orphaned" }],
  });
  observer.onToolExecutionEnd(
    { toolCallId: "cm-1/1", toolName: "read", parentToolCallId: "cm-1", isError: false, durationMs: 40 },
    60,
  );
  observer.onToolExecutionStart({ toolCallId: "cm-1/2", toolName: "grep", parentToolCallId: "cm-1" }, 30);
  observer.onToolExecutionEnd(
    { toolCallId: "cm-1/2", toolName: "grep", parentToolCallId: "cm-1", isError: false, durationMs: 50 },
    80,
  );
  observer.onToolExecutionEnd({ toolCallId: "cm-1", toolName: "codemode", isError: false, durationMs: 100 }, 110);
  observer.onTurnEnd(false, 120);
  observer.onAgentEnd(120);

  const snap = observer.snapshot(120);
  assert.equal(snap.tools.outerTotal, 1);
  assert.equal(snap.tools.nestedTotal, 2);
  assert.equal(snap.tools.cumulativeDurationMs, 100);
  assert.equal(snap.tools.nestedCumulativeDurationMs, 90);
  assert.equal(snap.tools.criticalPathDurationMs, 100);
  assert.deepEqual(Object.keys(snap.tools.byTool), ["codemode"]);
  assert.equal(snap.tools.byTool.codemode?.durationMs, 100);
  assert.deepEqual(Object.keys(snap.tools.byNestedTool).sort(), ["grep", "read"]);
  assert.equal(snap.tools.byNestedTool.read?.durationMs, 40);
  assert.equal(snap.tools.byNestedTool.grep?.durationMs, 50);
});

test("SessionMetricsObserver onAgentEnd finalizes open turns and folds toolIntervals so idle time does not pollute next turn", () => {
  const observer = new SessionMetricsObserver();

  // Prompt 1 starts a turn, runs a tool, then ends at agent_end without turn_end
  observer.onAgentStart(1000);
  observer.onTurnStart(1000);
  observer.onToolExecutionStart({ toolCallId: "t1", toolName: "read" }, 1010);
  observer.onToolExecutionEnd({ toolCallId: "t1", toolName: "read", isError: false, durationMs: 40 }, 1050);
  observer.onAgentEnd(1100);

  const afterPrompt1 = observer.snapshot(1100);
  assert.equal(afterPrompt1.turns, 1);
  assert.equal(afterPrompt1.abortedTurns, 1);
  assert.equal(afterPrompt1.recentTurns[0]?.durationMs, 100);
  assert.equal(afterPrompt1.tools.criticalPathDurationMs, 40);

  // Prompt 2 starts 5 minutes later -> must NOT create a bogus 300,000ms aborted turn
  observer.onAgentStart(301_100);
  observer.onTurnStart(301_100);
  observer.onTurnEnd(false, 301_300);
  observer.onAgentEnd(301_300);

  const afterPrompt2 = observer.snapshot(301_300);
  assert.equal(afterPrompt2.turns, 2);
  assert.equal(afterPrompt2.abortedTurns, 1);
  assert.equal(afterPrompt2.recentTurns.length, 2);
  assert.equal(afterPrompt2.recentTurns[0]?.durationMs, 100);
  assert.equal(afterPrompt2.recentTurns[1]?.durationMs, 200);
  assert.equal(afterPrompt2.wallTimeMs, 300);
});

test("SessionMetricsObserver folds toolIntervals within a single turn, caps byTool at 256, and keeps wallTimeMs exact beyond 200 agent spans", () => {
  let clock = 0;
  const observer = new SessionMetricsObserver({ now: () => clock });

  // 1200 outer tool calls inside a SINGLE turn (no turn_end between them)
  observer.onTurnStart(clock);
  for (let i = 0; i < 1200; i += 1) {
    observer.onToolExecutionStart({ toolCallId: `t-${i}`, toolName: `tool-${i % 300}` }, clock);
    clock += 5;
    observer.onToolExecutionEnd(
      { toolCallId: `t-${i}`, toolName: `tool-${i % 300}`, isError: false, durationMs: 5 },
      clock,
    );
    clock += 1;
  }
  observer.onTurnEnd(false, clock);

  // 250 disjoint agent spans of 10ms each -> exact wallTimeMs = 2500ms while activeSpans stays bounded at 200
  for (let i = 0; i < 250; i += 1) {
    clock += 100;
    observer.onAgentStart(clock);
    clock += 10;
    observer.onAgentEnd(clock);
  }

  const snap = observer.snapshot(clock);
  assert.equal(snap.truncated, true);
  assert.equal(snap.tools.outerTotal, 1200);
  assert.equal(snap.recentTools.length, 500);
  assert.equal(snap.tools.cumulativeDurationMs, 6000);
  assert.equal(snap.tools.criticalPathDurationMs, 6000);
  assert.equal(Object.keys(snap.tools.byTool).length, 256);
  assert.equal(snap.wallTimeMs, 2500);
  assert.equal(snap.activeSpans?.length, 200);
});

test("SessionMetricsObserver.resetFromEntries restores outer durationMs, resultBytes, outerBlocked, abortedTurns, compaction usage, and nested calls", () => {
  const observer = new SessionMetricsObserver();
  observer.onAgentStart(100);
  observer.onTurnStart(100);
  observer.onToolExecutionStart({ toolCallId: "t1", toolName: "bash" }, 110);
  observer.onToolExecutionEnd({ toolCallId: "t1", toolName: "bash", isError: false, durationMs: 50 }, 160);
  observer.onTurnEnd(false, 200);
  observer.onAgentEnd(200);

  assert.equal(observer.snapshot(200).wallTimeMs, 100);
  assert.equal(observer.snapshot(200).tools.criticalPathDurationMs, 50);

  observer.resetFromEntries([
    {
      type: "message",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        usage: { input: 300, output: 50, cacheRead: 100, cacheWrite: 0, cost: { total: 0.01 } },
      },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        stopReason: "aborted",
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } },
      },
    },
    {
      type: "compaction",
      usage: { input: 200, output: 40, cost: { total: 0.003 } },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "codemode",
        isError: false,
        durationMs: 75,
        content: [{ type: "text", text: "outer-ok" }],
        nestedCalls: {
          complete: true,
          calls: [
            { id: "c/1", name: "read", status: "ok", durationMs: 15 },
            { id: "c/2", name: "grep", status: "error", durationMs: 25 },
            { id: "c/3", name: "find", status: "unfinished", durationMs: 999 },
          ],
        },
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: "Access denied by policy" }],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: "Operation aborted" }],
      },
    },
  ]);

  const snap = observer.snapshot(500);
  assert.equal(snap.wallTimeMs, 0);
  assert.equal(snap.turns, 2);
  assert.equal(snap.abortedTurns, 1);
  assert.equal(snap.compactions, 1);
  assert.equal(snap.usage.input, 600);
  assert.equal(snap.usage.output, 100);
  assert.ok(Math.abs(snap.usage.cost - 0.015) < 1e-9);
  assert.equal(snap.tools.outerTotal, 3);
  assert.equal(snap.tools.outerErrors, 2);
  assert.equal(snap.tools.outerBlocked, 1);
  assert.equal(snap.tools.cumulativeDurationMs, 75);
  assert.equal(
    snap.tools.resultBytesTotal,
    measureContentBytes([
      { type: "text", text: "outer-ok" },
      { type: "text", text: "Access denied by policy" },
      { type: "text", text: "Operation aborted" },
    ]),
  );
  assert.equal(snap.tools.nestedTotal, 2);
  assert.equal(snap.tools.nestedErrors, 1);
  assert.equal(snap.tools.nestedPartial, true);
  assert.equal(snap.tools.nestedCumulativeDurationMs, 40);
  assert.equal(snap.tools.criticalPathDurationMs, 0);
  assert.equal(snap.tools.byTool.codemode?.durationMs, 75);
  assert.equal(snap.tools.byNestedTool.read?.durationMs, 15);

  // Subsequent turn numbering starts fresh at 1 after reset
  observer.onTurnStart(500);
  observer.onTurnEnd(false, 520);
  assert.equal(observer.snapshot(520).recentTurns[0]?.turnIndex, 1);
});

test("attachSessionMetrics replays active branch via getBranch, syncs cacheSupported from ctx.model, records live compaction usage, and respects observer includeToolResultUsage", () => {
  const { pi, emit } = createFakeExtensionApi();
  let clock = 1000;
  const observer = new SessionMetricsObserver({
    now: () => clock,
    includeToolResultUsage: false,
  });

  attachSessionMetrics(pi, observer);

  const activeBranch: SessionEntryLike[] = [
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 200, output: 40, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "delegate",
        isError: false,
        usage: { input: 999, output: 99, cost: { total: 0.5 } },
      },
    },
  ];
  const allEntriesWithAbandonedBranch: SessionEntryLike[] = [
    ...activeBranch,
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 5000, output: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 1.0 } },
      },
    },
  ];

  emit(
    "session_start",
    {},
    {
      model: { cost: { cacheRead: 0.3, cacheWrite: 3.75 } },
      sessionManager: {
        getBranch: () => activeBranch,
        getEntries: () => allEntriesWithAbandonedBranch,
      },
    },
  );

  const afterResume = observer.snapshot(clock);
  assert.equal(afterResume.turns, 1);
  assert.equal(afterResume.tools.outerTotal, 1);
  // Active branch only (abandoned 5000-token turn excluded) and toolResult.usage excluded
  assert.equal(afterResume.usage.input, 200);
  assert.equal(afterResume.usage.cost, 0.01);
  // Model supports cache -> cold turn reports 0%
  assert.equal(afterResume.usage.cacheHitRate, 0);

  // Live compaction usage is counted
  emit("session_compact", {
    compactionEntry: {
      usage: { input: 150, output: 30, cost: { total: 0.004 } },
    },
  });

  // Live tool call with orphaned active state and unclosed turn finalized on agent_end
  emit("agent_start", {});
  emit("turn_start", {});
  clock = 1050;
  emit("tool_execution_start", { toolCallId: "t-live", toolName: "read" });
  emit("message_end", {
    message: {
      role: "toolResult",
      usage: { input: 500, output: 50, cost: { total: 0.2 } },
    },
  });
  clock = 1100;
  emit("agent_end", {});

  const afterAgentEnd = observer.snapshot(clock);
  assert.equal(afterAgentEnd.wallTimeMs, 100);
  assert.equal(afterAgentEnd.turns, 2);
  assert.equal(afterAgentEnd.abortedTurns, 1);
  assert.equal(afterAgentEnd.compactions, 1);
  // Live compaction usage included (200 + 150), live toolResult.usage excluded
  assert.equal(afterAgentEnd.usage.input, 350);
  assert.ok(Math.abs(afterAgentEnd.usage.cost - 0.014) < 1e-9);

  // Switching branch via session_tree with non-caching model hides cacheHitRate
  emit(
    "session_tree",
    {},
    {
      model: { cost: { cacheRead: 0, cacheWrite: 0 } },
      sessionManager: {
        getBranch: () => [activeBranch[0]!],
        getEntries: () => allEntriesWithAbandonedBranch,
      },
    },
  );
  const afterTree = observer.snapshot(clock);
  assert.equal(afterTree.turns, 1);
  assert.equal(afterTree.tools.outerTotal, 0);
  assert.equal(afterTree.usage.cacheHitRate, undefined);
});

test("computeCriticalPathMs merges overlapping and disjoint intervals", () => {
  assert.equal(computeCriticalPathMs([]), 0);
  assert.equal(
    computeCriticalPathMs([
      { start: 0, end: 100 },
      { start: 50, end: 150 },
      { start: 200, end: 260 },
    ]),
    210,
  );
});

test("aggregateSessionMetrics merges overlapping Main and child wall time, weighted cache hit rate, retries, and tool breakdowns without double-counting", () => {
  const mainObs = new SessionMetricsObserver({
    identity: { sessionId: "sess-main", branchId: "leaf-1", runId: "run-1", memberId: "coordinator", role: "coordinator" },
    cacheSupported: true,
  });
  mainObs.onAgentStart(0);
  mainObs.onTurnStart(0);
  mainObs.onToolExecutionStart({ toolCallId: "m-1", toolName: "team_board_post" }, 10);
  mainObs.onToolResult({ toolCallId: "m-1", toolName: "team_board_post", content: [{ type: "text", text: "posted" }] });
  mainObs.onToolExecutionEnd({ toolCallId: "m-1", toolName: "team_board_post", isError: false, durationMs: 5 }, 15);
  mainObs.onUsage({ input: 500, output: 100, cacheRead: 500, cacheWrite: 0, cost: { total: 0.05 } }, "assistant");
  mainObs.onTurnEnd(false, 100);
  mainObs.onAgentEnd(100);

  const worker1 = new SessionMetricsObserver({
    identity: { runId: "run-1", memberId: "worker-1", workId: "work-a", role: "worker" },
    cacheSupported: true,
  });
  worker1.onAgentStart(20);
  worker1.onTurnStart(20);
  worker1.onRetryStart();
  worker1.onRetryEnd(true);
  worker1.onToolExecutionStart({ toolCallId: "w1-1", toolName: "codemode" }, 30);
  worker1.onToolExecutionStart({ toolCallId: "w1-1/1", toolName: "read", parentToolCallId: "w1-1" }, 35);
  worker1.onToolResult({ toolCallId: "w1-1/1", toolName: "read", parentToolCallId: "w1-1", content: [{ type: "text", text: "file-body" }] });
  worker1.onToolExecutionEnd({ toolCallId: "w1-1/1", toolName: "read", parentToolCallId: "w1-1", isError: false, durationMs: 12 }, 47);
  worker1.onToolResult({ toolCallId: "w1-1", toolName: "codemode", content: [{ type: "text", text: "ok" }] });
  worker1.onToolExecutionEnd({ toolCallId: "w1-1", toolName: "codemode", isError: false, durationMs: 25 }, 55);
  worker1.onUsage({ input: 200, output: 80, cacheRead: 800, cacheWrite: 0, cost: { total: 0.03 } }, "assistant");
  worker1.onTurnEnd(false, 160);
  worker1.onAgentEnd(160);

  const worker2 = new SessionMetricsObserver({
    identity: { runId: "run-1", memberId: "worker-2", workId: "work-b", role: "worker" },
    cacheSupported: true,
  });
  worker2.onAgentStart(50);
  worker2.onTurnStart(50);
  worker2.onRetryStart();
  worker2.onRetryEnd(false);
  worker2.onToolExecutionStart({ toolCallId: "w2-1", toolName: "read" }, 60);
  worker2.onToolResult({ toolCallId: "w2-1", toolName: "read", content: [{ type: "text", text: "blocked" }] });
  worker2.onToolExecutionEnd({ toolCallId: "w2-1", toolName: "read", isError: true }, 70);
  worker2.onUsage({ input: 1000, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } }, "assistant");
  worker2.onCompaction();
  worker2.onTurnEnd(true, 120);
  worker2.onAgentEnd(120);

  const aggregated = aggregateSessionMetrics({
    main: mainObs.snapshot(100),
    children: [worker1.snapshot(160), worker2.snapshot(120)],
  });

  // Main [0, 100], worker1 [20, 160], worker2 [50, 120] -> merged wallTime is 160ms, cumulative is 100+140+70=310ms
  assert.equal(aggregated.wallTimeMs, 160);
  assert.equal(aggregated.cumulativeWallTimeMs, 310);
  assert.equal(aggregated.sessionCount, 3);
  assert.equal(aggregated.turns, 3);
  assert.equal(aggregated.abortedTurns, 1);
  assert.equal(aggregated.retries, 2);
  assert.equal(aggregated.failedRetries, 1);
  assert.equal(aggregated.compactions, 1);
  assert.equal(aggregated.tools.outerTotal, 3);
  assert.equal(aggregated.tools.outerErrors, 1);
  assert.equal(aggregated.tools.outerBlocked, 1);
  assert.equal(aggregated.tools.nestedTotal, 1);
  assert.equal(aggregated.tools.byTool.team_board_post?.calls, 1);
  assert.equal(aggregated.tools.byTool.codemode?.calls, 1);
  assert.equal(aggregated.tools.byTool.read?.errors, 1);
  assert.equal(aggregated.tools.byNestedTool.read?.calls, 1);
  // Weighted cache hit rate: read=(500+800+0)=1300 / prompt=(1000+1000+1000)=3000 -> 43.333...%
  assert.ok(Math.abs((aggregated.usage.cacheHitRate ?? 0) - (1300 / 3000) * 100) < 1e-9);
  assert.ok(Math.abs(aggregated.usage.cost - 0.1) < 1e-9);
  assert.equal(aggregated.children.length, 2);
  assert.equal(aggregated.children[0]?.identity.workId, "work-a");
  assert.equal(aggregated.children[1]?.identity.workId, "work-b");
});

test("SessionMetricsCollector prevents double-counting when ExtensionAPI hooks and AgentSessionEvents both fire and strips retry error text", () => {
  let clock = 0;
  const collector = new SessionMetricsCollector({ now: () => clock, maxChildObservers: 2 });
  const { pi: mainPi, emit: emitMain } = createFakeExtensionApi();
  const detachMain = collector.attachMain(mainPi);

  emitMain(
    "session_start",
    {},
    {
      model: { cost: { cacheRead: 1, cacheWrite: 1 } },
      sessionManager: {
        getSessionId: () => "main-session-id",
        getLeafId: () => "branch-leaf-9",
        getBranch: () => [],
        getEntries: () => [],
      },
    },
  );
  emitMain("agent_start", {});
  emitMain("turn_start", {});
  clock = 40;
  emitMain("message_end", {
    message: { role: "assistant", usage: { input: 200, output: 50, cacheRead: 200, cacheWrite: 0, cost: { total: 0.01 } } },
  });
  emitMain("turn_end", { message: { stopReason: "stop" } });
  emitMain("agent_end", {});

  // Child attached via ExtensionAPI AND also receiving full AgentSessionEvents via observeEvent
  const child = collector.forChild({ runId: "run-42", memberId: "worker-1", role: "worker", workId: "work-1" });
  const { pi: childPi, emit: emitChild } = createFakeExtensionApi();
  const detachChild = child.attachExtension(childPi);

  emitChild("session_start", {}, {
    model: { cost: { cacheRead: 1, cacheWrite: 1 } },
    sessionManager: { getBranch: () => [], getEntries: () => [] },
  });
  clock = 50;
  emitChild("agent_start", {});
  child.observeEvent({ type: "agent_start" } as AgentSessionEvent, clock);
  emitChild("turn_start", {});
  child.observeEvent({ type: "turn_start" } as AgentSessionEvent, clock);

  // Retry events arrive only on AgentSessionEvent; sensitive error text must never be stored
  child.observeEvent({
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 100,
    errorMessage: "429 secret Bearer sk-verysecret12345678 /Users/alice/.env",
  } as AgentSessionEvent);
  child.observeEvent({ type: "auto_retry_end", success: true, attempt: 1 } as AgentSessionEvent);

  clock = 80;
  emitChild("tool_execution_start", { toolCallId: "c1", toolName: "read" });
  child.observeEvent({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} } as AgentSessionEvent, clock);
  emitChild("tool_result", { toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "12345" }] });
  clock = 95;
  emitChild("tool_execution_end", { toolCallId: "c1", toolName: "read", isError: false, durationMs: 15 });
  child.observeEvent({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false, durationMs: 15, result: { content: [{ type: "text", text: "12345" }] } } as AgentSessionEvent, clock);

  const usage = { input: 300, output: 40, cacheRead: 100, cacheWrite: 0, totalTokens: 440, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 } };
  emitChild("message_end", { message: { role: "assistant", usage } });
  child.observeEvent({ type: "message_end", message: { role: "assistant", usage } } as unknown as AgentSessionEvent, clock);

  clock = 100;
  emitChild("turn_end", { message: { stopReason: "stop" } });
  child.observeEvent({ type: "turn_end", message: { stopReason: "stop" }, toolResults: [] } as unknown as AgentSessionEvent, clock);
  emitChild("agent_end", {});
  child.observeEvent({ type: "agent_end", messages: [], willRetry: false } as AgentSessionEvent, clock);

  // Also test bounded child observer cap (maxChildObservers = 2)
  collector.forChild({ runId: "run-42", memberId: "worker-2", role: "worker" });
  collector.forChild({ runId: "run-42", memberId: "worker-3", role: "worker" });

  const snap = collector.snapshot(clock);
  assert.equal(snap.truncated, true);
  assert.equal(snap.children.length, 2);
  assert.equal(snap.main?.identity.sessionId, "main-session-id");
  assert.equal(snap.main?.identity.branchId, "branch-leaf-9");

  // worker-1 was evicted when worker-3 arrived, so verify standalone child snapshot directly too:
  const childSnap = child.observer.snapshot(clock);
  assert.equal(childSnap.turns, 1, "turns must not be double-counted");
  assert.equal(childSnap.tools.outerTotal, 1, "tools must not be double-counted");
  assert.equal(childSnap.usage.input, 300, "usage must not be double-counted");
  assert.equal(childSnap.retries, 1);
  assert.equal(childSnap.failedRetries, 0);
  const serialized = JSON.stringify(childSnap);
  assert.ok(!serialized.includes("sk-verysecret12345678"), serialized);
  assert.ok(!serialized.includes("/Users/alice/.env"), serialized);

  // Detaching handlers stops further recording
  detachMain();
  detachChild();
  emitMain("turn_start", {});
  emitMain("turn_end", { message: { stopReason: "stop" } });
  assert.equal(collector.main().snapshot(clock).turns, 1);
});

test("SessionSwarm wires #40 runId, memberId, and workItemId into SessionMetricsCollector across parallel workers and reset", async () => {
  let clock = 0;
  const collector = new SessionMetricsCollector({ now: () => clock, cacheSupported: true });
  const swarm = new SessionSwarm({
    metrics: collector,
    async openMember(member, _role, run: TeamRun, _signal, onEvent): Promise<RetainedMemberSession> {
      return {
        async prompt() {
          const start = clock;
          clock += 10;
          onEvent?.({ type: "agent_start" } as AgentSessionEvent);
          onEvent?.({ type: "turn_start" } as AgentSessionEvent);
          onEvent?.({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 5, errorMessage: "rate limit" } as AgentSessionEvent);
          onEvent?.({ type: "auto_retry_end", success: true, attempt: 1 } as AgentSessionEvent);
          onEvent?.({
            type: "tool_execution_start",
            toolCallId: `${member}-t1`,
            toolName: "read",
            args: { path: "src/index.ts" },
          } as AgentSessionEvent);
          clock += 20;
          onEvent?.({
            type: "tool_execution_end",
            toolCallId: `${member}-t1`,
            toolName: "read",
            isError: false,
            durationMs: 20,
            result: { content: [{ type: "text", text: "ok-content" }] },
          } as AgentSessionEvent);
          onEvent?.({
            type: "message_end",
            message: {
              role: "assistant",
              usage: { input: 100, output: 25, cacheRead: 100, cacheWrite: 0, totalTokens: 225, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
            },
          } as unknown as AgentSessionEvent);
          clock = Math.max(clock, start + 30);
          onEvent?.({ type: "turn_end", message: { stopReason: "stop" }, toolResults: [] } as unknown as AgentSessionEvent);
          onEvent?.({ type: "agent_end", messages: [], willRetry: false } as AgentSessionEvent);
          run.post(member, { summary: `${member} done`, detail: "completed", assign: ["coordinator"] });
        },
        async abort() {},
        async close() {},
      };
    },
  });

  const run1Id = swarm.currentRun().snapshot().id;
  const posted1 = swarm.currentRun().post("coordinator", {
    summary: "Tracked task A",
    detail: "inspect module A",
    assign: ["worker-a"],
    track: true,
  });
  const posted2 = swarm.currentRun().post("coordinator", {
    summary: "Tracked task B",
    detail: "inspect module B",
    assign: ["worker-b"],
    track: true,
  });
  assert.ok(posted1.workItemId);
  assert.ok(posted2.workItemId);

  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));

  const snapAfterRun1 = collector.snapshot(clock);
  assert.equal(snapAfterRun1.main?.identity.runId, run1Id);
  assert.equal(snapAfterRun1.children.length, 2);
  const byMember = new Map(snapAfterRun1.children.map((c) => [c.identity.memberId, c]));
  assert.equal(byMember.get("worker-a")?.identity.runId, run1Id);
  assert.equal(byMember.get("worker-a")?.identity.workId, posted1.workItemId);
  assert.equal(byMember.get("worker-b")?.identity.workId, posted2.workItemId);
  assert.equal(snapAfterRun1.turns, 2);
  assert.equal(snapAfterRun1.tools.outerTotal, 2);
  assert.equal(snapAfterRun1.retries, 2);
  assert.equal(snapAfterRun1.failedRetries, 0);
  assert.equal(snapAfterRun1.usage.cacheHitRate, 50);

  // Resetting the swarm creates a new runId without erasing run-1 child metrics
  await swarm.reset("Second run");
  const run2Id = swarm.currentRun().snapshot().id;
  assert.notEqual(run2Id, run1Id);
  assert.equal(collector.snapshot(clock).main?.identity.runId, run2Id);
  assert.equal(collector.snapshot(clock).children.length, 2);

  await swarm.dispose();
});

test("observeRetryEvent and observeAgentSessionEvent handle compaction_end usage and failed retries", () => {
  const observer = new SessionMetricsObserver();
  observeRetryEvent(observer, { type: "auto_retry_start" });
  observeRetryEvent(observer, { type: "auto_retry_end", success: false });
  observeAgentSessionEvent(observer, {
    type: "compaction_end",
    reason: "threshold",
    result: {
      summary: "ok",
      firstKeptEntryId: "1",
      tokensBefore: 1000,
      usage: {
        input: 400,
        output: 80,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 480,
        cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
      },
    },
    aborted: false,
    willRetry: false,
  } as AgentSessionEvent);
  observeAgentSessionEvent(observer, {
    type: "compaction_end",
    reason: "threshold",
    result: undefined,
    aborted: true,
    willRetry: false,
  } as AgentSessionEvent);

  const snap = observer.snapshot();
  assert.equal(snap.retries, 1);
  assert.equal(snap.failedRetries, 1);
  assert.equal(snap.compactions, 1);
  assert.equal(snap.usage.input, 400);
  assert.equal(snap.usage.output, 80);
  assert.equal(snap.usage.cost, 0.003);
});

test("SessionMetricsCollector detaches child extension hooks idempotently, preserves LRU active children, and resets cleanly", () => {
  let clock = 0;
  const collector = new SessionMetricsCollector({ now: () => clock, maxChildObservers: 2 });
  const mainHandlers: Record<string, Array<(ev: any, ctx?: any) => void>> = {};
  const childHandlers: Record<string, Array<(ev: any, ctx?: any) => void>> = {};
  const makePi = (map: typeof mainHandlers) => ({
    on(event: string, fn: (ev: any, ctx?: any) => void) {
      (map[event] ??= []).push(fn);
    },
  }) as unknown as ExtensionAPI;

  collector.attachMain(makePi(mainHandlers));
  const c1 = collector.forChild({ runId: "r1", memberId: "w1", role: "worker" });
  const detachC1 = c1.attachExtension(makePi(childHandlers));
  const c2 = collector.forChild({ runId: "r1", memberId: "w2", role: "worker" });

  // Touch w1 again so w2 becomes the least recently used entry; adding w3 should evict w2, keeping w1
  collector.forChild({ runId: "r1", memberId: "w1", role: "worker" });
  collector.forChild({ runId: "r1", memberId: "w3", role: "worker" });
  const retainedIds = collector.snapshot(clock).children.map((c) => c.identity.memberId);
  assert.deepEqual(retainedIds, ["w1", "w3"]);
  assert.equal(c2.observer.snapshot(clock).identity.memberId, "w2");

  // Detaching c1 extension hooks (even twice) stops handler recording even when pi.on returns void, and restores observeEvent fallback
  detachC1();
  detachC1();
  for (const fn of childHandlers.turn_start ?? []) fn({});
  for (const fn of childHandlers.turn_end ?? []) fn({ message: { stopReason: "stop" } });
  assert.equal(c1.observer.snapshot(clock).turns, 0, "detached extension handlers must not record after detach");
  c1.observeEvent({ type: "turn_start" } as AgentSessionEvent, clock);
  c1.observeEvent({ type: "turn_end", message: { stopReason: "stop" }, toolResults: [] } as unknown as AgentSessionEvent, clock);
  assert.equal(c1.observer.snapshot(clock).turns, 1);

  // Main records a turn, then reset() clears turns and children while keeping Main AND retained child hooks active without split-brain
  const retainedHandlers: Record<string, Array<(ev: any, ctx?: any) => void>> = {};
  const retainedHandle = collector.forChild({ runId: "r1", memberId: "w-retained", role: "worker", workId: "work-1" });
  const detachRetained = retainedHandle.attachExtension(makePi(retainedHandlers));

  for (const fn of mainHandlers.turn_start ?? []) fn({});
  for (const fn of mainHandlers.turn_end ?? []) fn({ message: { stopReason: "stop" } });
  assert.equal(collector.snapshot(clock).turns, 2);

  collector.reset();
  const afterReset = collector.snapshot(clock);
  assert.equal(afterReset.turns, 0);
  assert.equal(afterReset.children.length, 0);
  assert.equal(afterReset.truncated, false);

  for (const fn of mainHandlers.turn_start ?? []) fn({});
  for (const fn of mainHandlers.turn_end ?? []) fn({ message: { stopReason: "stop" } });
  // Retained child fires next turn after reset() with untracked workId (undefined) -> no ghost zero record, workId cleared, retries tracked without double-counting
  collector.forChild({ runId: "r1", memberId: "w-retained", role: "worker", workId: undefined });
  for (const fn of retainedHandlers.turn_start ?? []) fn({});
  retainedHandle.observeEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 5, errorMessage: "rate limit" } as AgentSessionEvent, clock);
  retainedHandle.observeEvent({ type: "auto_retry_end", success: true, attempt: 1 } as AgentSessionEvent, clock);
  for (const fn of retainedHandlers.turn_end ?? []) fn({ message: { stopReason: "stop" } });
  retainedHandle.observeEvent({ type: "turn_end", message: { stopReason: "stop" }, toolResults: [] } as unknown as AgentSessionEvent, clock);

  const postResetSnap = collector.snapshot(clock);
  assert.equal(postResetSnap.turns, 2);
  assert.equal(postResetSnap.children.length, 1);
  assert.equal(postResetSnap.children[0]!.identity.memberId, "w-retained");
  assert.equal(postResetSnap.children[0]!.identity.workId, undefined, "explicit undefined workId must clear stale workId");
  assert.equal(postResetSnap.children[0]!.turns, 1);
  assert.equal(postResetSnap.children[0]!.retries, 1);

  // Navigating Main session tree to root (getLeafId() === null) clears stale branchId
  for (const fn of mainHandlers.session_start ?? []) {
    fn({}, { sessionManager: { getSessionId: () => "s-main", getLeafId: () => "leaf-1", getBranch: () => [] } });
  }
  assert.equal(collector.main().snapshot(clock).identity.branchId, "leaf-1");
  for (const fn of mainHandlers.session_tree ?? []) {
    fn({}, { sessionManager: { getSessionId: () => "s-main", getLeafId: () => null, getBranch: () => [] } });
  }
  assert.equal(collector.main().snapshot(clock).identity.branchId, undefined, "root navigation must clear stale branchId");

  detachRetained();
});

test("aggregateSessionMetrics floors wallTimeMs at maxWallTimeMs when activeSpans are capped or omitted", () => {
  // 1. Session with >200 active spans where activeSpans array is capped at MAX_TURN_RECORDS (200)
  const manySpans = new SessionMetricsObserver({ now: () => 0 });
  for (let i = 0; i < 250; i++) {
    manySpans.onAgentStart(i * 20);
    manySpans.onAgentEnd(i * 20 + 10);
  }
  const cappedSnap = manySpans.snapshot(5000);
  assert.equal(cappedSnap.wallTimeMs, 2500);
  assert.equal(cappedSnap.activeSpans?.length, 200);
  const aggregatedCapped = aggregateSessionMetrics({ main: cappedSnap, children: [] });
  assert.equal(aggregatedCapped.wallTimeMs, 2500);

  // 2. Spanned session (100ms) combined with spanless child snapshot (500ms)
  const shortMain = new SessionMetricsObserver({ now: () => 0 });
  shortMain.onAgentStart(0);
  shortMain.onAgentEnd(100);
  const spanlessChild = {
    ...new SessionMetricsObserver({ now: () => 0 }).snapshot(0),
    wallTimeMs: 500,
    activeSpans: [],
  };
  const mixed = aggregateSessionMetrics({ main: shortMain.snapshot(100), children: [spanlessChild] });
  assert.equal(mixed.wallTimeMs, 500);
  assert.equal(mixed.cumulativeWallTimeMs, 600);
});
