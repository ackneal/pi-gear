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
  type BenchmarkTrialRecord,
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
  cacheWrite = 0,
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
  observer.onUsage({ input, output: 100, cacheRead, cacheWrite, cost: { total: cost } }, true);
  observer.onTurnEnd(false, wallTimeMs);
  observer.onAgentEnd(wallTimeMs);
  return observer.snapshot(wallTimeMs);
}

test("benchmark harness separates cold and warm trials, includes nestedResultBytesTotal, and exports JSONL", async () => {
  assert.equal(STANDARD_BENCHMARK_TASKS.length, 6);

  const fixturePass = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => true };
  const fixtureFail = { ...STANDARD_BENCHMARK_TASKS[2]!, verify: () => false };

  const trials = [
    await runBenchmarkTrial(fixturePass, 0, makeEnv("baseline", "cold"), async () => makeMetrics(1000, 0.1, 0, 1000, "nested-1", 1000)),
    await runBenchmarkTrial(fixtureFail, 1, makeEnv("baseline", "cold"), async () => makeMetrics(2000, 0.2, 0, 1000, "nested-2", 1000)),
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
  assert.equal(trial.metrics?.wallTimeMs, 850);
  assert.equal(trial.metrics?.turns, 1);
  assert.equal(trial.metrics?.usage.cost, 0.12);
  assert.ok(trial.error?.includes("verify failed:"));
  assert.equal(trial.error?.includes("\n"), false);
  assert.equal(trial.error?.includes("/Users/alice"), false);
  assert.equal(trial.error?.includes("tok_1234567890"), false);
  assert.ok(trial.error?.includes("[path]"));
  assert.ok(trial.error?.includes("Bearer [redacted]"));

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

test("summarizeBenchmarkTrials separates groups by full environment identity including normalized activeTools", async () => {
  const fixture = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => true };
  const baseEnv = makeEnv("codemode", "warm", { activeTools: ["read", "edit", "write", "bash"] });
  const sameToolsReordered = makeEnv("codemode", "warm", {
    activeTools: ["bash", "read", "write", "edit", "read"],
  });
  const diffToolsEnv = makeEnv("codemode", "warm", {
    activeTools: ["read", "edit", "write", "bash", "codemode"],
  });
  const diffModelEnv = makeEnv("codemode", "warm", { model: "other-model" });
  const diffRevEnv = makeEnv("codemode", "warm", { repoRevision: "deadbeef" });
  const diffSandboxEnv = makeEnv("codemode", "warm", { sandboxPolicy: "strict" });

  const trials = [
    await runBenchmarkTrial(fixture, 0, baseEnv, async () => makeMetrics(500, 0.05, 400, 100)),
    await runBenchmarkTrial(fixture, 1, sameToolsReordered, async () => makeMetrics(700, 0.07, 400, 100)),
    await runBenchmarkTrial(fixture, 0, diffToolsEnv, async () => makeMetrics(400, 0.04, 400, 100)),
    await runBenchmarkTrial(fixture, 0, diffModelEnv, async () => makeMetrics(600, 0.06, 400, 100)),
    await runBenchmarkTrial(fixture, 0, diffRevEnv, async () => makeMetrics(700, 0.07, 400, 100)),
    await runBenchmarkTrial(fixture, 0, diffSandboxEnv, async () => makeMetrics(800, 0.08, 400, 100)),
  ];

  const summaries = summarizeBenchmarkTrials(trials);
  assert.equal(summaries.length, 5);
  const baseGroup = summaries.find(
    (s) =>
      s.model === "deterministic-offline" &&
      s.repoRevision === "687ac8c" &&
      s.sandboxPolicy === "default" &&
      !s.activeTools.includes("codemode"),
  )!;
  assert.equal(baseGroup.sampleSize, 2);
  assert.deepEqual(baseGroup.activeTools, ["bash", "edit", "read", "write"]);

  const cmGroup = summaries.find((s) => s.activeTools.includes("codemode"))!;
  assert.equal(cmGroup.sampleSize, 1);
  assert.deepEqual(cmGroup.activeTools, ["bash", "codemode", "edit", "read", "write"]);

  const jsonlRows = formatBenchmarkJsonl(trials).split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(jsonlRows[1]!.activeTools, ["bash", "edit", "read", "write"]);
  assert.deepEqual(jsonlRows[2]!.activeTools, ["bash", "codemode", "edit", "read", "write"]);
});

test("execute() failures without metrics do not dilute latency or cost while preserving passRate and partial metrics when provided", async () => {
  const fixture = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => true };
  const env = makeEnv("baseline", "cold");

  const okTrial = await runBenchmarkTrial(fixture, 0, env, async () => makeMetrics(1000, 0.1, 0, 500));
  const unmeasuredFail = await runBenchmarkTrial(fixture, 1, env, async () => {
    throw new Error("network timeout");
  });
  const partialFail = await runBenchmarkTrial(
    fixture,
    2,
    env,
    async () => {
      throw new Error("mid-run failure");
    },
    () => makeMetrics(600, 0.05, 0, 250),
  );

  assert.equal(unmeasuredFail.passed, false);
  assert.equal(unmeasuredFail.metrics, undefined);
  assert.equal(partialFail.passed, false);
  assert.equal(partialFail.metrics?.wallTimeMs, 600);

  const [summary] = summarizeBenchmarkTrials([okTrial, unmeasuredFail, partialFail]);
  assert.ok(summary);
  assert.equal(summary.sampleSize, 3);
  assert.equal(summary.measuredSampleSize, 2);
  assert.equal(summary.unmeasuredErrorCount, 1);
  assert.equal(summary.passedCount, 1);
  assert.ok(Math.abs(summary.passRate - 1 / 3) < 1e-9);
  // Only the two measured trials (600ms and 1000ms) enter latency and cost calculations
  assert.equal(summary.wallTimeMedianMs, 800);
  assert.equal(summary.wallTimeMaxMs, 1000);
  assert.equal(summary.wallTimePerSuccessMs, 1600);
  assert.ok(Math.abs((summary.costPerSuccess ?? 0) - 0.15) < 1e-9);

  // When all trials fail without metrics, latency fields are null (not 0)
  const [allUnmeasured] = summarizeBenchmarkTrials([unmeasuredFail]);
  assert.ok(allUnmeasured);
  assert.equal(allUnmeasured.measuredSampleSize, 0);
  assert.equal(allUnmeasured.unmeasuredErrorCount, 1);
  assert.equal(allUnmeasured.wallTimeMedianMs, null);
  assert.equal(allUnmeasured.wallTimeP95Ms, null);
  assert.equal(allUnmeasured.wallTimeMaxMs, null);
  assert.equal(allUnmeasured.wallTimePerSuccessMs, null);
  assert.equal(allUnmeasured.costPerSuccess, null);

  const jsonlRows = formatBenchmarkJsonl([okTrial, unmeasuredFail, partialFail])
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(jsonlRows[0]!.metricsMissing, false);
  assert.equal(jsonlRows[1]!.metricsMissing, true);
  assert.equal("wallTimeMs" in jsonlRows[1]!, false);
  assert.equal(jsonlRows[2]!.metricsMissing, false);
  assert.equal(jsonlRows[2]!.wallTimeMs, 600);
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

test("sanitizeBenchmarkError redacts Base64 Basic auth, multi-token Authorization headers, secrets, URL userinfo, local paths, and enforces small maxLength", () => {
  const cases: readonly { readonly input: string; readonly expected: string; readonly leaked: readonly string[] }[] = [
    {
      input: "401 Basic dXNlcj0=",
      expected: "401 Basic [redacted]",
      leaked: ["dXNlcj0="],
    },
    {
      input: "Authorization: Token my_secret_12345, status=401",
      expected: "Authorization=[redacted], status=401",
      leaked: ["my_secret_12345"],
    },
    {
      input: "Authorization: ApiKey key_1234567890",
      expected: "Authorization=[redacted]",
      leaked: ["key_1234567890"],
    },
    {
      input: "leaked github_pat_11ABCDEFGH0123456789_xyz",
      expected: "leaked [redacted]",
      leaked: ["github_pat_11ABCDEFGH0123456789_xyz"],
    },
    {
      input: "aws AKIAIOSFODNN7EXAMPLE and ASIAIOSFODNN7EXAMPLE",
      expected: "aws [redacted] and [redacted]",
      leaked: ["AKIAIOSFODNN7EXAMPLE", "ASIAIOSFODNN7EXAMPLE"],
    },
    {
      input: "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abc123def456 expired",
      expected: "jwt [redacted] expired",
      leaked: ["eyJhbGciOiJIUzI1NiJ9", "abc123def456"],
    },
    {
      input: "clone https://user:pass@example.com/repo failed",
      expected: "clone https://[redacted]@example.com/repo failed",
      leaked: ["user:pass"],
    },
    {
      input: "query https://example.com?email=dev@example.com ok",
      expected: "query https://example.com?email=dev@example.com ok",
      leaked: [],
    },
    {
      input: "paths /Volumes/Work/secret.txt /root/.env /mnt/data/a.txt /srv/app/key",
      expected: "paths [path] [path] [path] [path]",
      leaked: ["/Volumes/Work", "/root/.env", "/mnt/data", "/srv/app"],
    },
  ];

  for (const row of cases) {
    const out = sanitizeBenchmarkError(row.input);
    assert.equal(out, row.expected);
    assert.equal(sanitizeBenchmarkError(out), row.expected);
    for (const secret of row.leaked) {
      assert.equal(out.includes(secret), false, `expected ${secret} to be redacted in ${out}`);
    }
  }

  assert.equal(sanitizeBenchmarkError("abcdef", 2), "ab");
  assert.equal(sanitizeBenchmarkError("abcdef", 0), "");
  assert.equal(sanitizeBenchmarkError("abcdef", -3), "");
  assert.equal(sanitizeBenchmarkError("abcdef", 3), "abc");
  assert.equal(sanitizeBenchmarkError("abcdef", 4), "a...");
});

test("runBenchmarkTrial sanitizes execute() errors immediately and degrades gracefully when getPartialMetrics throws", async () => {
  const fixture = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => true };
  const env = makeEnv("baseline", "cold");

  const trial = await runBenchmarkTrial(
    fixture,
    0,
    env,
    async () => {
      throw new Error(
        "failed with Authorization: Token my_secret_12345 at /Volumes/Work/secret.txt\nBasic dXNlcj0=",
      );
    },
    () => {
      throw new Error("partial metrics snapshot exploded");
    },
  );

  assert.equal(trial.passed, false);
  assert.equal(trial.metrics, undefined);
  assert.ok(trial.error);
  assert.equal(trial.error.includes("\n"), false);
  assert.equal(trial.error.includes("my_secret_12345"), false);
  assert.equal(trial.error.includes("dXNlcj0="), false);
  assert.equal(trial.error.includes("/Volumes/Work"), false);
  assert.ok(trial.error.includes("Authorization=[redacted]"));
  assert.ok(trial.error.includes("[path]"));
  assert.ok(trial.error.includes("Basic [redacted]"));
});

test("summarizeBenchmarkTrials ignores unmeasured passing trials in wallTimePerSuccessMs and costPerSuccess denominators", async () => {
  const env = makeEnv("baseline", "warm");
  const fixturePass = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => true };
  const fixtureFail = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => false };

  const measuredPass = await runBenchmarkTrial(fixturePass, 0, env, async () => makeMetrics(1000, 0.1, 800, 200));
  const measuredFail = await runBenchmarkTrial(fixtureFail, 1, env, async () => makeMetrics(1000, 0.1, 800, 200));
  const syntheticUnmeasuredPass: BenchmarkTrialRecord = {
    taskId: fixturePass.id,
    category: fixturePass.category,
    trialIndex: 2,
    environment: env,
    passed: true,
    metrics: undefined,
  };

  const [withMeasuredPass] = summarizeBenchmarkTrials([measuredPass, syntheticUnmeasuredPass]);
  assert.ok(withMeasuredPass);
  assert.equal(withMeasuredPass.sampleSize, 2);
  assert.equal(withMeasuredPass.measuredSampleSize, 1);
  assert.equal(withMeasuredPass.unmeasuredErrorCount, 1);
  assert.equal(withMeasuredPass.passedCount, 2);
  assert.equal(withMeasuredPass.passRate, 1);
  assert.equal(withMeasuredPass.wallTimePerSuccessMs, 1000);
  assert.ok(Math.abs((withMeasuredPass.costPerSuccess ?? 0) - 0.1) < 1e-9);

  const [noMeasuredPass] = summarizeBenchmarkTrials([measuredFail, syntheticUnmeasuredPass]);
  assert.ok(noMeasuredPass);
  assert.equal(noMeasuredPass.sampleSize, 2);
  assert.equal(noMeasuredPass.measuredSampleSize, 1);
  assert.equal(noMeasuredPass.passedCount, 1);
  assert.equal(noMeasuredPass.wallTimePerSuccessMs, null);
  assert.equal(noMeasuredPass.costPerSuccess, null);
});

test("summarizeBenchmarkTrials and formatBenchmarkJsonl preserve retries, failedRetries, sessionCount, and cumulativeWallTimeMs across single and aggregated snapshots", async () => {
  const { aggregateSessionMetrics } = await import("../ui/monitor/metrics.ts");
  const env = makeEnv("multi-session", "cold");
  const fixture = { ...STANDARD_BENCHMARK_TASKS[0]!, verify: () => true };

  // 1. Single-session snapshot with non-zero retries and failedRetries
  let clock = 0;
  const singleObs = new SessionMetricsObserver({ now: () => clock, cacheSupported: true });
  singleObs.onAgentStart(0);
  singleObs.onTurnStart(0);
  singleObs.onRetryStart();
  singleObs.onRetryEnd(false);
  singleObs.onUsage({ input: 200, output: 20, cacheRead: 0, cacheWrite: 200, cost: { total: 0.02 } }, "assistant");
  clock = 100;
  singleObs.onTurnEnd(false, 100);
  singleObs.onAgentEnd(100);
  const singleSnap = singleObs.snapshot(100);

  // 2. Aggregated Main + child snapshot with overlapping wallTime < cumulativeWallTimeMs and retries
  const mainObs = new SessionMetricsObserver({ now: () => 0, cacheSupported: true });
  mainObs.onAgentStart(0);
  mainObs.onTurnStart(0);
  mainObs.onRetryStart();
  mainObs.onRetryEnd(true);
  mainObs.onUsage({ input: 300, output: 30, cacheRead: 0, cacheWrite: 300, cost: { total: 0.03 } }, "assistant");
  mainObs.onTurnEnd(false, 100);
  mainObs.onAgentEnd(100);

  const childObs = new SessionMetricsObserver({ now: () => 0, cacheSupported: true });
  childObs.onAgentStart(20);
  childObs.onTurnStart(20);
  childObs.onRetryStart();
  childObs.onRetryEnd(true);
  childObs.onRetryStart();
  childObs.onRetryEnd(false);
  childObs.onUsage({ input: 100, output: 10, cacheRead: 100, cacheWrite: 0, cost: { total: 0.01 } }, "assistant");
  childObs.onTurnEnd(false, 80);
  childObs.onAgentEnd(80);
  const aggSnap = aggregateSessionMetrics({ main: mainObs.snapshot(100), children: [childObs.snapshot(80)] });

  const singleTrial = await runBenchmarkTrial(fixture, 0, env, async () => singleSnap);
  const aggTrial = await runBenchmarkTrial(fixture, 1, env, async () => aggSnap);

  const [summary] = summarizeBenchmarkTrials([singleTrial, aggTrial]);
  assert.ok(summary);
  assert.equal(summary.totalRetries, 4);

  const rows = formatBenchmarkJsonl([singleTrial, aggTrial])
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(rows.length, 2);

  // Single-session row includes retries/failedRetries and omits aggregated-only sessionCount/cumulativeWallTimeMs
  assert.equal(rows[0]!.retries, 1);
  assert.equal(rows[0]!.failedRetries, 1);
  assert.equal("sessionCount" in rows[0]!, false);
  assert.equal("cumulativeWallTimeMs" in rows[0]!, false);

  // Aggregated row includes sessionCount, cumulativeWallTimeMs, retries, and failedRetries
  assert.equal(rows[1]!.sessionCount, 2);
  assert.equal(rows[1]!.wallTimeMs, 100);
  assert.equal(rows[1]!.cumulativeWallTimeMs, 160);
  assert.equal(rows[1]!.retries, 3);
  assert.equal(rows[1]!.failedRetries, 1);
});
