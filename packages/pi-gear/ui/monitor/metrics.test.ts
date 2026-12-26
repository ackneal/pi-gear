import assert from "node:assert/strict";
import test from "node:test";
import {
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

test("summarizeSessionUsage computes weighted session cache hit rate distinct from latest turn and returns undefined when unavailable", () => {
  const cases: Array<{
    name: string;
    entries: SessionEntryLike[];
    expectedWeighted: number | undefined;
    expectedLatest: number | undefined;
  }> = [
    {
      name: "weighted vs latest mismatch (0% latest vs ~8.18% weighted)",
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
      expectedLatest: 0,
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
      expectedLatest: undefined,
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
      expectedLatest: 0,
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
    if (tc.expectedLatest === undefined) {
      assert.equal(usage.latestCacheHitRate, undefined, tc.name);
    } else {
      assert.ok(usage.latestCacheHitRate !== undefined, tc.name);
      assert.ok(Math.abs(usage.latestCacheHitRate - tc.expectedLatest) < 1e-6, tc.name);
    }
  }
});

test("ToolStatsTracker separates outer and nested calls, deduplicates events, and reconciles with nestedCalls on rebuild", () => {
  const tracker = createToolStatsTracker();

  // Live: 1 outer codemode call + 2 nested calls (1 ok, 1 error), plus duplicate end event
  tracker.recordStart("cm-1", "codemode");
  tracker.recordStart("cm-1/1", "read", "cm-1");
  tracker.recordEnd("cm-1/1", "read", false, "cm-1");
  tracker.recordEnd("cm-1/1", "read", false, "cm-1"); // duplicate ignored
  tracker.recordStart("cm-1/2", "grep", "cm-1");
  tracker.recordEnd("cm-1/2", "grep", true, "cm-1");
  tracker.recordEnd("cm-1", "codemode", false);
  tracker.recordEnd("cm-1", "codemode", false); // duplicate ignored

  const live = tracker.snapshot();
  assert.equal(live.total, 1);
  assert.equal(live.errors, 0);
  assert.equal(live.nestedTotal, 2);
  assert.equal(live.nestedErrors, 1);
  assert.equal(live.nestedPartial, undefined);

  // Rebuild from transcript with complete nestedCalls -> matches live counts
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
  assert.equal(rebuilt.nestedPartial, undefined);

  // Rebuild from truncated nestedCalls -> marks nestedPartial: true
  tracker.resetFromEntries([
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "codemode",
        isError: false,
        nestedCalls: {
          complete: false,
          calls: [{ id: "cm-2/1", name: "read", status: "ok" }],
        },
      },
    },
  ]);
  assert.equal(tracker.snapshot().nestedPartial, true);
});

test("SessionMetricsObserver tracks wall time, first delta, parallel critical path, blocked/aborted calls, compaction, retries, and strips sensitive content", () => {
  let clock = 1000;
  const observer = new SessionMetricsObserver({
    identity: { sessionId: "sess-1", branchId: "b-1", role: "main" },
    now: () => clock,
  });

  observer.onAgentStart();
  observer.onTurnStart();

  // First delta arrives after 40ms
  clock = 1040;
  observer.onMessageUpdate({ assistantMessageEvent: { type: "text_delta" } });
  // Second delta does not overwrite firstDeltaMs
  clock = 1090;
  observer.onMessageUpdate({ assistantMessageEvent: { type: "text_delta" } });

  // Two overlapping parallel tool calls: [1100, 1200] and [1150, 1300]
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
  observer.onToolExecutionEnd({ toolCallId: "t2", toolName: "grep", isError: true, durationMs: 150, aborted: true });

  // Blocked call never runs -> durationMs absent
  clock = 1310;
  observer.onToolCallBlocked("t3", "bash");

  observer.onUsage({ input: 500, output: 100, cacheRead: 250, cacheWrite: 250, cost: { total: 0.02 } }, true);
  observer.onRetry();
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
  assert.equal(snap.tools.outerAborted, 1);
  assert.equal(snap.tools.outerBlocked, 1);
  assert.equal(snap.tools.cumulativeDurationMs, 250);
  assert.equal(snap.tools.criticalPathDurationMs, 200);
  assert.equal(snap.tools.resultBytesTotal, measureContentBytes([{ type: "text", text: secretPayload }, { type: "text", text: "match" }]));
  assert.equal(snap.compactions, 1);
  assert.equal(snap.retries, 1);
  assert.equal(snap.usage.cacheHitRate, 25);

  const jsonl = observer.toJsonlLine();
  assert.equal(jsonl.includes("SECRET_TOKEN_DO_NOT_RECORD"), false);
  assert.equal(jsonl.includes("id_rsa"), false);
  assert.equal(jsonl.includes("\n"), false);
  assert.doesNotThrow(() => JSON.parse(jsonl));
});

test("SessionMetricsObserver bounds memory while keeping exact aggregate counters", () => {
  let clock = 0;
  const observer = new SessionMetricsObserver({ now: () => clock });
  for (let i = 0; i < 600; i += 1) {
    clock += 1;
    observer.onToolExecutionStart({ toolCallId: `t-${i}`, toolName: "read" });
    clock += 1;
    observer.onToolExecutionEnd({ toolCallId: `t-${i}`, toolName: "read", isError: false, durationMs: 1 });
  }

  const snap = observer.snapshot();
  assert.equal(snap.truncated, true);
  assert.equal(snap.tools.outerTotal, 600);
  assert.equal(snap.recentTools.length, 500);
});

test("SessionMetricsAggregator aggregates Main and concurrent workers without double-counting", () => {
  const main = new SessionMetricsObserver({ identity: { sessionId: "main", role: "coordinator" } });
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

  const aggregator = new SessionMetricsAggregator();
  aggregator.setMain(main.snapshot(500));
  aggregator.setChild("worker-1", worker1.snapshot(400));
  // Replacing the same child key must not double-count
  aggregator.setChild("worker-1", worker1.snapshot(400));

  const combined = aggregator.snapshot();
  assert.equal(combined.totals.turns, 2);
  assert.equal(combined.totals.outerTools, 1);
  assert.equal(combined.totals.usage.input, 1500);
  assert.equal(combined.totals.usage.cacheRead, 1000);
  assert.equal(combined.totals.usage.cacheWrite, 500);
  assert.ok(Math.abs(combined.totals.usage.cost - 0.07) < 1e-9);
  // Weighted across main (1000/2000) + worker1 (0/1000) = 1000 / 3000 = 33.333...%
  assert.ok(Math.abs((combined.totals.usage.cacheHitRate ?? 0) - (1000 / 3000) * 100) < 1e-6);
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
