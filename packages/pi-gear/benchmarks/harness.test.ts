import assert from "node:assert/strict";
import test from "node:test";
import { SessionMetricsObserver } from "../ui/monitor/metrics.ts";
import {
  formatBenchmarkJsonl,
  runBenchmarkTrial,
  STANDARD_BENCHMARK_TASKS,
  summarizeBenchmarkTrials,
  type BenchmarkEnvironmentSpec,
} from "./harness.ts";

function makeEnv(
  variant: string,
  cacheCondition: "cold" | "warm",
): BenchmarkEnvironmentSpec {
  return {
    repoRevision: "687ac8c",
    variant,
    model: "deterministic-offline",
    provider: "offline",
    thinkingLevel: "medium",
    activeTools: ["read", "edit", "write", "bash"],
    sandboxPolicy: "default",
    cacheCondition,
  };
}

function makeMetrics(wallTimeMs: number, cost: number, cacheRead: number, input: number) {
  const observer = new SessionMetricsObserver();
  observer.onAgentStart(0);
  observer.onTurnStart(0);
  observer.onToolExecutionStart({ toolCallId: "t1", toolName: "read" }, 10);
  observer.onToolResult({
    toolCallId: "t1",
    toolName: "read",
    content: [{ type: "text", text: "ok" }],
  });
  observer.onToolExecutionEnd({ toolCallId: "t1", toolName: "read", isError: false, durationMs: 20 }, 30);
  observer.onUsage({ input, output: 100, cacheRead, cacheWrite: 0, cost: { total: cost } }, true);
  observer.onTurnEnd(false, wallTimeMs);
  observer.onAgentEnd(wallTimeMs);
  return observer.snapshot(wallTimeMs);
}

test("benchmark harness separates cold and warm trials, computes cost/time per successful task, and exports JSONL", async () => {
  assert.equal(STANDARD_BENCHMARK_TASKS.length, 6);

  const fixturePass = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => true };
  const fixtureFail = { ...STANDARD_BENCHMARK_TASKS[2]!, verify: () => false };

  const trials = [
    await runBenchmarkTrial(fixturePass, 0, makeEnv("baseline", "cold"), async () => makeMetrics(1000, 0.1, 0, 1000)),
    await runBenchmarkTrial(fixtureFail, 1, makeEnv("baseline", "cold"), async () => makeMetrics(2000, 0.2, 0, 1000)),
    await runBenchmarkTrial(fixturePass, 0, makeEnv("baseline", "warm"), async () => makeMetrics(500, 0.04, 800, 200)),
    await runBenchmarkTrial(fixturePass, 1, makeEnv("baseline", "warm"), async () => makeMetrics(700, 0.06, 800, 200)),
  ];

  const summaries = summarizeBenchmarkTrials(trials);
  assert.equal(summaries.length, 2);

  const cold = summaries.find((s) => s.cacheCondition === "cold")!;
  assert.equal(cold.sampleSize, 2);
  assert.equal(cold.passedCount, 1);
  assert.equal(cold.passRate, 0.5);
  assert.equal(cold.wallTimeMedianMs, 1500);
  assert.equal(cold.wallTimePerSuccessMs, 3000);
  assert.ok(Math.abs((cold.costPerSuccess ?? 0) - 0.3) < 1e-9);
  assert.equal(cold.weightedCacheHitRate, 0);

  const warm = summaries.find((s) => s.cacheCondition === "warm")!;
  assert.equal(warm.sampleSize, 2);
  assert.equal(warm.passedCount, 2);
  assert.equal(warm.passRate, 1);
  assert.equal(warm.wallTimeMedianMs, 600);
  assert.equal(warm.wallTimePerSuccessMs, 600);
  assert.ok(Math.abs((warm.costPerSuccess ?? 0) - 0.05) < 1e-9);
  assert.equal(warm.weightedCacheHitRate, 80);

  const jsonl = formatBenchmarkJsonl(trials);
  const lines = jsonl.split("\n");
  assert.equal(lines.length, 4);
  const parsed = JSON.parse(lines[2]!) as Record<string, unknown>;
  assert.equal(parsed.cacheCondition, "warm");
  assert.equal(parsed.passed, true);
  assert.equal(parsed.wallTimeMs, 500);
});
