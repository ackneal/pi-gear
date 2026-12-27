import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  attachSessionMetrics,
  computeCriticalPathMs,
  measureContentBytes,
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
