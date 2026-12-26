import type { SessionMetricsSnapshot } from "../ui/monitor/metrics.ts";

export type BenchmarkCacheCondition = "cold" | "warm";

export type BenchmarkTaskCategory =
  | "locate-unfamiliar-code"
  | "edit-multiple-files"
  | "fix-failing-test"
  | "review-repository"
  | "parallel-team-work"
  | "long-session";

export interface BenchmarkEnvironmentSpec {
  readonly repoRevision: string;
  readonly variant: string;
  readonly model: string;
  readonly provider: string;
  readonly thinkingLevel: string;
  readonly activeTools: readonly string[];
  readonly sandboxPolicy: string;
  readonly cacheCondition: BenchmarkCacheCondition;
}

export interface BenchmarkTaskFixture {
  readonly id: string;
  readonly category: BenchmarkTaskCategory;
  readonly description: string;
  readonly prompt: string;
  /** Deterministic verifier; never rely on model self-report. */
  readonly verify: () => Promise<boolean> | boolean;
}

export interface BenchmarkTrialRecord {
  readonly taskId: string;
  readonly category: BenchmarkTaskCategory;
  readonly trialIndex: number;
  readonly environment: BenchmarkEnvironmentSpec;
  readonly passed: boolean;
  readonly metrics: SessionMetricsSnapshot;
  readonly error?: string | undefined;
}

export interface BenchmarkSummary {
  readonly variant: string;
  readonly cacheCondition: BenchmarkCacheCondition;
  readonly sampleSize: number;
  readonly passedCount: number;
  readonly passRate: number;
  readonly wallTimeMedianMs: number;
  readonly wallTimeP95Ms: number;
  readonly wallTimeMaxMs: number;
  readonly wallTimePerSuccessMs: number | null;
  readonly totalCost: number;
  readonly costPerSuccess: number | null;
  readonly totalTurns: number;
  readonly totalOuterTools: number;
  readonly totalNestedTools: number;
  readonly totalToolErrors: number;
  readonly totalResultBytes: number;
  readonly totalCompactions: number;
  readonly totalRetries: number;
  readonly weightedCacheHitRate?: number | undefined;
}

export const STANDARD_BENCHMARK_TASKS: readonly Omit<BenchmarkTaskFixture, "verify">[] = [
  {
    id: "locate-unfamiliar-code",
    category: "locate-unfamiliar-code",
    description: "Locate symbol definitions and call sites across unfamiliar modules",
    prompt: "Locate where filesystem policy decisions are evaluated and where tool_call hooks enforce them.",
  },
  {
    id: "edit-multiple-files",
    category: "edit-multiple-files",
    description: "Apply coordinated edits across multiple files and verify typecheck",
    prompt: "Update the shared interface and all callers across the target modules, then verify typecheck passes.",
  },
  {
    id: "fix-failing-test",
    category: "fix-failing-test",
    description: "Diagnose root cause of a failing test and apply a minimal fix",
    prompt: "Reproduce the failing unit test, identify the root cause, fix it, and verify the test passes.",
  },
  {
    id: "review-repository",
    category: "review-repository",
    description: "Read-only inspection for regressions and policy gaps",
    prompt: "Review the diff for correctness, security boundaries, and missing test coverage.",
  },
  {
    id: "parallel-team-work",
    category: "parallel-team-work",
    description: "Coordinate parallel researcher/worker tasks with non-overlapping scopes",
    prompt: "Delegate independent module inspections in parallel and synthesize the findings.",
  },
  {
    id: "long-session",
    category: "long-session",
    description: "Multi-turn session measuring prompt cache stability and compaction overhead",
    prompt: "Execute a multi-step investigation and implementation sequence across repeated turns.",
  },
];

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;
  return sorted[low]! * (1 - weight) + sorted[high]! * weight;
}

export async function runBenchmarkTrial(
  fixture: BenchmarkTaskFixture,
  trialIndex: number,
  environment: BenchmarkEnvironmentSpec,
  execute: (fixture: BenchmarkTaskFixture) => Promise<SessionMetricsSnapshot>,
): Promise<BenchmarkTrialRecord> {
  try {
    const metrics = await execute(fixture);
    const passed = Boolean(await fixture.verify());
    return {
      taskId: fixture.id,
      category: fixture.category,
      trialIndex,
      environment,
      passed,
      metrics,
    };
  } catch (error) {
    return {
      taskId: fixture.id,
      category: fixture.category,
      trialIndex,
      environment,
      passed: false,
      metrics: {
        identity: { runId: `${fixture.id}#${trialIndex}` },
        wallTimeMs: 0,
        turns: 0,
        abortedTurns: 0,
        firstDeltaMs: { count: 0 },
        tools: {
          outerTotal: 0,
          outerErrors: 0,
          outerAborted: 0,
          outerBlocked: 0,
          nestedTotal: 0,
          nestedErrors: 0,
          nestedAborted: 0,
          nestedBlocked: 0,
          nestedPartial: false,
          cumulativeDurationMs: 0,
          criticalPathDurationMs: 0,
          resultBytesTotal: 0,
          nestedResultBytesTotal: 0,
          byTool: {},
        },
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
          cacheReportedPromptTokens: 0,
          cacheReportedReadTokens: 0,
        },
        compactions: 0,
        retries: 0,
        truncated: false,
        recentTurns: [],
        recentTools: [],
      },
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function summarizeBenchmarkTrials(
  trials: readonly BenchmarkTrialRecord[],
): BenchmarkSummary[] {
  const groups = new Map<string, BenchmarkTrialRecord[]>();
  for (const trial of trials) {
    const key = `${trial.environment.variant}::${trial.environment.cacheCondition}`;
    const list = groups.get(key) ?? [];
    list.push(trial);
    groups.set(key, list);
  }

  const summaries: BenchmarkSummary[] = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    const sampleSize = group.length;
    const passedCount = group.filter((t) => t.passed).length;
    const wallTimes = group.map((t) => t.metrics.wallTimeMs);
    const totalWallTimeMs = wallTimes.reduce((acc, v) => acc + v, 0);
    const totalCost = group.reduce((acc, t) => acc + t.metrics.usage.cost, 0);
    const cachePrompt = group.reduce((acc, t) => acc + t.metrics.usage.cacheReportedPromptTokens, 0);
    const cacheRead = group.reduce((acc, t) => acc + t.metrics.usage.cacheReportedReadTokens, 0);

    summaries.push({
      variant: first.environment.variant,
      cacheCondition: first.environment.cacheCondition,
      sampleSize,
      passedCount,
      passRate: sampleSize > 0 ? passedCount / sampleSize : 0,
      wallTimeMedianMs: percentile(wallTimes, 50),
      wallTimeP95Ms: percentile(wallTimes, 95),
      wallTimeMaxMs: wallTimes.length > 0 ? Math.max(...wallTimes) : 0,
      wallTimePerSuccessMs: passedCount > 0 ? totalWallTimeMs / passedCount : null,
      totalCost,
      costPerSuccess: passedCount > 0 ? totalCost / passedCount : null,
      totalTurns: group.reduce((acc, t) => acc + t.metrics.turns, 0),
      totalOuterTools: group.reduce((acc, t) => acc + t.metrics.tools.outerTotal, 0),
      totalNestedTools: group.reduce((acc, t) => acc + t.metrics.tools.nestedTotal, 0),
      totalToolErrors: group.reduce(
        (acc, t) => acc + t.metrics.tools.outerErrors + t.metrics.tools.nestedErrors,
        0,
      ),
      totalResultBytes: group.reduce((acc, t) => acc + t.metrics.tools.resultBytesTotal, 0),
      totalCompactions: group.reduce((acc, t) => acc + t.metrics.compactions, 0),
      totalRetries: group.reduce((acc, t) => acc + t.metrics.retries, 0),
      ...(cachePrompt > 0 ? { weightedCacheHitRate: (cacheRead / cachePrompt) * 100 } : {}),
    });
  }

  return summaries;
}

export function formatBenchmarkJsonl(trials: readonly BenchmarkTrialRecord[]): string {
  return trials
    .map((trial) =>
      JSON.stringify({
        taskId: trial.taskId,
        category: trial.category,
        trialIndex: trial.trialIndex,
        variant: trial.environment.variant,
        cacheCondition: trial.environment.cacheCondition,
        repoRevision: trial.environment.repoRevision,
        model: trial.environment.model,
        provider: trial.environment.provider,
        thinkingLevel: trial.environment.thinkingLevel,
        passed: trial.passed,
        wallTimeMs: trial.metrics.wallTimeMs,
        turns: trial.metrics.turns,
        outerTools: trial.metrics.tools.outerTotal,
        nestedTools: trial.metrics.tools.nestedTotal,
        toolErrors: trial.metrics.tools.outerErrors + trial.metrics.tools.nestedErrors,
        resultBytesTotal: trial.metrics.tools.resultBytesTotal,
        usage: trial.metrics.usage,
        compactions: trial.metrics.compactions,
        retries: trial.metrics.retries,
        ...(trial.error ? { error: trial.error } : {}),
      }),
    )
    .join("\n");
}
