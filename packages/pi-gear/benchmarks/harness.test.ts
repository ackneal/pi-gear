import assert from "node:assert/strict";
import test from "node:test";
import { SessionMetricsObserver } from "../ui/monitor/metrics.ts";
import {
  formatBenchmarkJsonl,
  runBenchmarkTrial,
  sanitizeBenchmarkError,
  STANDARD_BENCHMARK_TASKS,
  summarizeBenchmarkTrials,
  type BenchmarkEnvironmentSpec,
} from "./harness.ts";

function makeEnv(
  variant: string,
  cacheCondition: "cold" | "warm",
  overrides: Partial<BenchmarkEnvironmentSpec> = {},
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
    ...overrides,
  };
}

function makeMetrics(
  wallTimeMs: number,
  cost: number,
  cacheRead: number,
  input: number,
  nestedText?: string,
) {
  const observer = new SessionMetricsObserver();
  observer.onAgentStart(0);
  observer.onTurnStart(0);
  observer.onToolExecutionStart({ toolCallId: "t1", toolName: "codemode" }, 10);
  if (nestedText !== undefined) {
    observer.onToolExecutionStart({ toolCallId: "t1/1", toolName: "read", parentToolCallId: "t1" }, 12);
    observer.onToolResult({
      toolCallId: "t1/1",
      toolName: "read",
      parentToolCallId: "t1",
      content: [{ type: "text", text: nestedText }],
    });
    observer.onToolExecutionEnd(
      { toolCallId: "t1/1", toolName: "read", parentToolCallId: "t1", isError: false, durationMs: 8 },
      20,
    );
  }
  observer.onToolResult({
    toolCallId: "t1",
    toolName: "codemode",
    content: [{ type: "text", text: "ok" }],
  });
  observer.onToolExecutionEnd({ toolCallId: "t1", toolName: "codemode", isError: false, durationMs: 20 }, 30);
  observer.onUsage({ input, output: 100, cacheRead, cacheWrite: 0, cost: { total: cost } }, true);
  observer.onTurnEnd(false, wallTimeMs);
  observer.onAgentEnd(wallTimeMs);
  return observer.snapshot(wallTimeMs);
}

test("benchmark harness separates cold and warm trials, includes nestedResultBytesTotal, and exports JSONL", async () => {
  assert.equal(STANDARD_BENCHMARK_TASKS.length, 6);

  const fixturePass = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => true };
  const fixtureFail = { ...STANDARD_BENCHMARK_TASKS[2]!, verify: () => false };

  const trials = [
    await runBenchmarkTrial(fixturePass, 0, makeEnv("baseline", "cold"), async () => makeMetrics(1000, 0.1, 0, 1000, "nested-1")),
    await runBenchmarkTrial(fixtureFail, 1, makeEnv("baseline", "cold"), async () => makeMetrics(2000, 0.2, 0, 1000, "nested-2")),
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
  // 2 outer ("ok" = 2B each) + 2 nested ("nested-1", "nested-2" = 8B each) = 20B
  assert.equal(cold.totalResultBytes, 20);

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
  const coldParsed = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(coldParsed.resultBytesTotal, 2);
  assert.equal(coldParsed.nestedResultBytesTotal, 8);
  assert.equal(coldParsed.totalResultBytes, 10);
});

test("runBenchmarkTrial preserves real metrics when fixture.verify() throws and returns null per-success metrics when passedCount === 0", async () => {
  const throwingFixture = {
    ...STANDARD_BENCHMARK_TASKS[1]!,
    verify: async () => {
      throw new Error("assertion failed at /Users/alice/secret/repo.ts with Bearer tok_1234567890\nline2");
    },
  };

  const trial = await runBenchmarkTrial(
    throwingFixture,
    0,
    makeEnv("baseline", "cold"),
    async () => makeMetrics(850, 0.12, 0, 500),
  );

  assert.equal(trial.passed, false);
  assert.equal(trial.metrics.wallTimeMs, 850);
  assert.equal(trial.metrics.turns, 1);
  assert.equal(trial.metrics.usage.cost, 0.12);
  assert.ok(trial.error?.includes("verify failed:"));

  const [summary] = summarizeBenchmarkTrials([trial]);
  assert.ok(summary);
  assert.equal(summary.passedCount, 0);
  assert.equal(summary.wallTimePerSuccessMs, null);
  assert.equal(summary.costPerSuccess, null);

  const jsonl = formatBenchmarkJsonl([trial]);
  assert.equal(jsonl.includes("\n"), false);
  assert.equal(jsonl.includes("/Users/alice"), false);
  assert.equal(jsonl.includes("tok_1234567890"), false);
  const parsed = JSON.parse(jsonl) as { error?: string };
  assert.ok(parsed.error?.includes("[path]"));
  assert.ok(parsed.error?.includes("Bearer [redacted]"));
});

test("summarizeBenchmarkTrials separates groups by full environment identity", async () => {
  const fixture = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => true };
  const baseEnv = makeEnv("codemode", "warm");
  const diffModelEnv = makeEnv("codemode", "warm", { model: "other-model" });
  const diffRevEnv = makeEnv("codemode", "warm", { repoRevision: "deadbeef" });
  const diffSandboxEnv = makeEnv("codemode", "warm", { sandboxPolicy: "strict" });

  const trials = [
    await runBenchmarkTrial(fixture, 0, baseEnv, async () => makeMetrics(500, 0.05, 400, 100)),
    await runBenchmarkTrial(fixture, 0, diffModelEnv, async () => makeMetrics(600, 0.06, 400, 100)),
    await runBenchmarkTrial(fixture, 0, diffRevEnv, async () => makeMetrics(700, 0.07, 400, 100)),
    await runBenchmarkTrial(fixture, 0, diffSandboxEnv, async () => makeMetrics(800, 0.08, 400, 100)),
  ];

  const summaries = summarizeBenchmarkTrials(trials);
  assert.equal(summaries.length, 4);
  assert.equal(new Set(summaries.map((s) => `${s.model}|${s.repoRevision}|${s.sandboxPolicy}`)).size, 4);
});

test("sanitizeBenchmarkError truncates long messages and strips tokens, paths, and newlines", () => {
  const longInput = `err\n/Users/bob/key.pem token=supersecret123 sk-abcdefghijklmnop ${"x".repeat(300)}`;
  const sanitized = sanitizeBenchmarkError(longInput, 120);
  assert.equal(sanitized.length, 120);
  assert.ok(sanitized.endsWith("..."));
  assert.equal(sanitized.includes("\n"), false);
  assert.equal(sanitized.includes("/Users/bob"), false);
  assert.equal(sanitized.includes("supersecret123"), false);
  assert.equal(sanitized.includes("sk-abcdefghijklmnop"), false);
});
