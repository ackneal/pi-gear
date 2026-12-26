import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  attachSessionMetrics,
  computeCriticalPathMs,
  measureContentBytes,
  SessionMetricsAggregator,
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

test("summarizeSessionUsage computes weighted session cache hit rate and returns undefined when unavailable", () => {
  const cases: Array<{
    name: string;
    entries: SessionEntryLike[];
    expectedWeighted: number | undefined;
  }> = [
    {
      name: "weighted across turns (0% latest vs ~8.18% weighted)",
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
    },
    {
      name: "explicit zero cacheRead with cacheWrite reports 0%",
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
    },
  ];

  for (const tc of cases) {
    const usage = summarizeSessionUsage(tc.entries);
    if (tc.expectedWeighted === undefined) {
      assert.equal(usage.cacheHitRate, undefined, tc.name);
    } else {
      assert.ok(usage.cacheHitRate !== undefined, tc.name);
      assert.ok(Math.abs(usage.cacheHitRate - tc.expectedWeighted) < 1e-6, tc.name);
    }
  }
});

test("ToolStatsTracker separates outer and nested calls, prunes orphaned nested calls, clears on agent_end, and skips unfinished nested calls on replay", () => {
  const tracker = createToolStatsTracker();

  tracker.recordStart("cm-1", "codemode");
  tracker.recordStart("cm-1/1", "read", "cm-1");
  tracker.recordEnd("cm-1/1", "read", false, "cm-1");
  tracker.recordEnd("cm-1/1", "read", false, "cm-1"); // duplicate ignored
  tracker.recordStart("cm-1/2", "grep", "cm-1");
  tracker.recordEnd("cm-1/2", "grep", true, "cm-1");
  // Orphaned nested call that never emits end before parent ends
  tracker.recordStart("cm-1/3", "find", "cm-1");
  tracker.recordEnd("cm-1", "codemode", false);
  tracker.recordEnd("cm-1", "codemode", false); // duplicate ignored

  const live = tracker.snapshot();
  assert.equal(live.total, 1);
  assert.equal(live.errors, 0);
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

test("SessionMetricsObserver tracks wall time, first delta, parallel critical path, blocked calls via Pi ToolExecutionEndEvent, compaction, and strips sensitive content", () => {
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

  // Blocked call in Pi 1.11.0 emits tool_execution_end with isError: true and durationMs: undefined
  clock = 1310;
  observer.onToolExecutionEnd({ toolCallId: "t3", toolName: "bash", isError: true });

  observer.onUsage({ input: 500, output: 100, cacheRead: 250, cacheWrite: 250, cost: { total: 0.02 } }, true);
  observer.onCompaction();
  clock = 1400;
  observer.onTurnEnd(false);
  observer.onAgentEnd();

  const snap = observer.snapshot();
  assert.equal(snap.wallTimeMs, 400);
  assert.equal(snap.turns, 1);
  assert.equal(snap.firstDeltaMs.count, 1);
  assert.equal(snap.firstDeltaMs.lastMs, 40);
  assert.equal(snap.tools.outerTotal, 3);
  assert.equal(snap.tools.outerErrors, 2);
  assert.equal(snap.tools.outerBlocked, 1);
  assert.equal(snap.tools.cumulativeDurationMs, 250);
  assert.equal(snap.tools.nestedCumulativeDurationMs, 0);
  assert.equal(snap.tools.criticalPathDurationMs, 200);
  assert.equal(
    snap.tools.resultBytesTotal,
    measureContentBytes([{ type: "text", text: secretPayload }, { type: "text", text: "match" }]),
  );
  assert.equal(snap.compactions, 1);
  assert.equal(snap.usage.cacheHitRate, 25);
  assert.equal(snap.usage.latestCacheHitRate, 25);

  const jsonl = observer.toJsonlLine();
  assert.equal(jsonl.includes("SECRET_TOKEN_DO_NOT_RECORD"), false);
  assert.equal(jsonl.includes("id_rsa"), false);
  assert.equal(jsonl.includes("\n"), false);
  assert.doesNotThrow(() => JSON.parse(jsonl));
});

test("SessionMetricsObserver separates nested duration from outer cumulative/critical-path duration", () => {
  let clock = 0;
  const observer = new SessionMetricsObserver({ now: () => clock });

  observer.onAgentStart(0);
  observer.onTurnStart(0);
  observer.onToolExecutionStart({ toolCallId: "cm-1", toolName: "codemode" }, 10);
  observer.onToolExecutionStart({ toolCallId: "cm-1/1", toolName: "read", parentToolCallId: "cm-1" }, 20);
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
});

test("SessionMetricsObserver folds critical path on turn_end to stay exact beyond 1000 tool calls", () => {
  let clock = 0;
  const observer = new SessionMetricsObserver({ now: () => clock });

  // 1200 turns with 1 outer tool each (duration 5ms) -> exact criticalPathDurationMs = 6000ms
  for (let i = 0; i < 1200; i += 1) {
    observer.onTurnStart(clock);
    observer.onToolExecutionStart({ toolCallId: `t-${i}`, toolName: "read" }, clock);
    clock += 5;
    observer.onToolExecutionEnd({ toolCallId: `t-${i}`, toolName: "read", isError: false, durationMs: 5 }, clock);
    observer.onTurnEnd(false, clock);
    clock += 1;
  }

  const snap = observer.snapshot(clock);
  assert.equal(snap.truncated, true);
  assert.equal(snap.tools.outerTotal, 1200);
  assert.equal(snap.recentTools.length, 500);
  assert.equal(snap.tools.cumulativeDurationMs, 6000);
  assert.equal(snap.tools.criticalPathDurationMs, 6000);
});

test("SessionMetricsObserver.resetFromEntries resets wall time, turns, critical path, and skips unfinished nested calls", () => {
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
        usage: { input: 300, output: 50, cacheRead: 100, cacheWrite: 0, cost: { total: 0.01 } },
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "codemode",
        isError: false,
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
  ]);

  const snap = observer.snapshot(500);
  assert.equal(snap.wallTimeMs, 0);
  assert.equal(snap.turns, 1);
  assert.equal(snap.tools.outerTotal, 1);
  assert.equal(snap.tools.nestedTotal, 2);
  assert.equal(snap.tools.nestedErrors, 1);
  assert.equal(snap.tools.nestedPartial, true);
  assert.equal(snap.tools.cumulativeDurationMs, 0);
  assert.equal(snap.tools.nestedCumulativeDurationMs, 40);
  assert.equal(snap.tools.criticalPathDurationMs, 0);

  // Subsequent turn numbering starts fresh at 1 after reset
  observer.onTurnStart(500);
  observer.onTurnEnd(false, 520);
  assert.equal(observer.snapshot(520).recentTurns[0]?.turnIndex, 1);
});

test("attachSessionMetrics hydrates on session_start, cleans up on agent_end, and respects includeToolResultUsage", () => {
  const { pi, emit } = createFakeExtensionApi();
  let clock = 1000;
  const observer = new SessionMetricsObserver({
    now: () => clock,
    includeToolResultUsage: false,
  });

  attachSessionMetrics(pi, observer, { includeToolResultUsage: false });

  // Hydrate resumed session on session_start
  const resumedEntries: SessionEntryLike[] = [
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 200, output: 40, cacheRead: 50, cacheWrite: 0, cost: { total: 0.01 } },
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
  emit("session_start", {}, { sessionManager: { getEntries: () => resumedEntries } });

  const afterResume = observer.snapshot(clock);
  assert.equal(afterResume.turns, 1);
  assert.equal(afterResume.tools.outerTotal, 1);
  // Delegated toolResult.usage excluded when includeToolResultUsage: false
  assert.equal(afterResume.usage.input, 200);
  assert.equal(afterResume.usage.cost, 0.01);

  // Live tool call with orphaned active state cleared on agent_end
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
  // Live toolResult.usage also excluded
  assert.equal(afterAgentEnd.usage.input, 200);
});

test("SessionMetricsAggregator merges active wall spans, bounds retained children while keeping exact totals, and avoids double-counting", () => {
  const main = new SessionMetricsObserver({
    identity: { sessionId: "main", role: "coordinator" },
    includeToolResultUsage: false,
  });
  main.onAgentStart(0);
  main.onTurnStart(0);
  main.onUsage({ input: 1000, output: 200, cacheRead: 1000, cacheWrite: 0, cost: { total: 0.05 } }, true);
  main.onTurnEnd(false, 500);
  main.onAgentEnd(500);

  const worker1 = new SessionMetricsObserver({ identity: { memberId: "worker-1", role: "worker" } });
  worker1.onAgentStart(100);
  worker1.onTurnStart(100);
  worker1.onToolExecutionStart({ toolCallId: "w1-1", toolName: "edit" }, 120);
  worker1.onToolExecutionEnd({ toolCallId: "w1-1", toolName: "edit", isError: false, durationMs: 30 }, 150);
  worker1.onUsage({ input: 500, output: 100, cacheRead: 0, cacheWrite: 500, cost: { total: 0.02 } }, true);
  worker1.onTurnEnd(false, 400);
  worker1.onAgentEnd(400);

  const worker2 = new SessionMetricsObserver({ identity: { memberId: "worker-2", role: "worker" } });
  worker2.onAgentStart(400);
  worker2.onTurnStart(400);
  worker2.onUsage({ input: 300, output: 50, cacheRead: 100, cacheWrite: 0, cost: { total: 0.01 } }, true);
  worker2.onTurnEnd(false, 700);
  worker2.onAgentEnd(700);

  const aggregator = new SessionMetricsAggregator({ maxRetainedChildren: 1 });
  aggregator.setMain(main.snapshot(500));
  aggregator.setChild("worker-1", worker1.snapshot(400));
  // Replacing the same child key must not double-count
  aggregator.setChild("worker-1", worker1.snapshot(400));
  // Adding worker-2 exceeds maxRetainedChildren=1 -> compacts worker-1 into scalar totals
  aggregator.setChild("worker-2", worker2.snapshot(700));

  const combined = aggregator.snapshot();
  // Only worker-2 remains in detailed child map
  assert.deepEqual(Object.keys(combined.children), ["worker-2"]);
  // Merged wall spans: main [0, 500] U worker1 [100, 400] U worker2 [400, 700] = 700ms
  assert.equal(combined.totals.wallTimeMs, 700);
  assert.equal(combined.totals.turns, 3);
  assert.equal(combined.totals.outerTools, 1);
  assert.equal(combined.totals.usage.input, 1800);
  assert.equal(combined.totals.usage.cacheRead, 1100);
  assert.equal(combined.totals.usage.cacheWrite, 500);
  assert.ok(Math.abs(combined.totals.usage.cost - 0.08) < 1e-9);
  // Weighted across main (1000/2000) + worker1 (0/1000) + worker2 (100/400) = 1100 / 3400
  assert.ok(Math.abs((combined.totals.usage.cacheHitRate ?? 0) - (1100 / 3400) * 100) < 1e-6);

  // Updating an evicted childKey later with a newer cumulative snapshot must replace, not double-count
  worker1.onAgentStart(700);
  worker1.onTurnStart(700);
  worker1.onUsage({ input: 200, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } }, true);
  worker1.onTurnEnd(false, 900);
  worker1.onAgentEnd(900);
  aggregator.setChild("worker-1", worker1.snapshot(900));

  const updated = aggregator.snapshot();
  assert.deepEqual(Object.keys(updated.children), ["worker-1"]);
  assert.equal(updated.totals.wallTimeMs, 900);
  assert.equal(updated.totals.turns, 4);
  assert.equal(updated.totals.outerTools, 1);
  assert.equal(updated.totals.usage.input, 2000);
  assert.ok(Math.abs(updated.totals.usage.cost - 0.09) < 1e-9);

  // Explicitly compacting a finished child preserves totals and frees its key
  aggregator.compactChild("worker-2");
  const afterCompact = aggregator.snapshot();
  assert.equal(afterCompact.totals.turns, 4);
  assert.equal(afterCompact.totals.usage.input, 2000);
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
