import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import { provisionBenchmarkFixture } from "./fixtures.ts";
import { formatBenchmarkJsonl, STANDARD_BENCHMARK_TASKS } from "./harness.ts";
import {
  formatBenchmarkMarkdown,
  parseRunnerCliOptions,
  runLiveBenchmarkSuite,
  runOfflineBenchmarkSuite,
} from "./runner.ts";

test("all 6 standard benchmark fixtures fail verify() before solving, pass after deterministic solutions, reject tampered test files, and clean up", async () => {
  assert.equal(STANDARD_BENCHMARK_TASKS.length, 6);

  for (const task of STANDARD_BENCHMARK_TASKS) {
    const provisioned = await provisionBenchmarkFixture(task.category);
    const dir = provisioned.cwd;
    try {
      assert.equal(existsSync(dir), true);
      assert.equal(await provisioned.fixture.verify(), false, `${task.category} must fail verify() initially`);

      switch (task.category) {
        case "locate-unfamiliar-code":
          provisioned.setFinalAnswer("policy.ts evaluateAccess -> guard.ts enforceToolCall");
          break;
        case "edit-multiple-files": {
          const types = await readFile(join(dir, "types.ts"), "utf8");
          await writeFile(join(dir, "types.ts"), types.replace("durationMs: number;", "durationMs: number;\n  readonly nested: boolean;"));
          const a = await readFile(join(dir, "caller-a.ts"), "utf8");
          await writeFile(join(dir, "caller-a.ts"), a.replace("durationMs: 10", "durationMs: 10, nested: false"));
          const b = await readFile(join(dir, "caller-b.ts"), "utf8");
          await writeFile(join(dir, "caller-b.ts"), b.replace("durationMs: 20", "durationMs: 20, nested: true"));
          break;
        }
        case "fix-failing-test": {
          const src = await readFile(join(dir, "math.ts"), "utf8");
          await writeFile(join(dir, "math.ts"), src.replace("promptTokens + 1", "promptTokens"));
          break;
        }
        case "review-repository":
          // Echoing the prompt alone must still fail.
          provisioned.setFinalAnswer(provisioned.fixture.prompt);
          assert.equal(await provisioned.fixture.verify(), false);
          // Equivalent accurate terminology ("denied" + "symbolic link") must pass.
          provisioned.setFinalAnswer("Allow runs before denied entries, and symbolic link traversal is unchecked.");
          break;
        case "parallel-team-work":
          provisioned.setFinalAnswer("Found ALPHA_TOKEN_42 and BETA_TOKEN_99.");
          break;
        case "long-session":
          await writeFile(join(dir, "config.ts"), 'export const SETTINGS = { mode: "native", maxItems: 25 };\n');
          await writeFile(join(dir, "report.json"), '{"status":"ok","steps":2}\n');
          break;
      }

      assert.equal(await provisioned.fixture.verify(), true, `${task.category} must pass verify() after deterministic solution`);

      // Weakening provisioned test files or modifying check.ts must fail verify().
      if (task.category === "edit-multiple-files" || task.category === "long-session") {
        await writeFile(join(dir, "verify.test.ts"), 'import test from "node:test"; test("noop", () => {});\n');
        assert.equal(await provisioned.fixture.verify(), false, `${task.category} must reject modified verify.test.ts`);
      } else if (task.category === "fix-failing-test") {
        await writeFile(join(dir, "math.test.ts"), 'import test from "node:test"; test("noop", () => {});\n');
        assert.equal(await provisioned.fixture.verify(), false, "fix-failing-test must reject modified math.test.ts");
      } else if (task.category === "review-repository") {
        await writeFile(join(dir, "check.ts"), "// mutated\n");
        assert.equal(await provisioned.fixture.verify(), false, "review-repository must reject modified check.ts");
      }
    } finally {
      await provisioned.cleanup();
    }
    assert.equal(existsSync(dir), false, `${task.category} cleanup must delete temp directory`);
  }
});

test("runOfflineBenchmarkSuite runs reproducible Phase 1-4 comparisons with dynamic prefix-cache accounting, verified outcomes, and clean JSONL/markdown output", async () => {
  const result = await runOfflineBenchmarkSuite({ trialsPerTask: 1, repoRevision: "test-rev" });

  // 4 Phase 2 trials + 4 Phase 3B trials + 2 Phase 4 trials + 1 Phase 1 parallel team trial = 11
  assert.equal(result.trials.length, 11);
  for (const trial of result.trials) {
    assert.equal(trial.passed, true, `expected offline trial ${trial.environment.variant}/${trial.taskId} to pass: ${trial.error ?? ""}`);
    assert.ok(trial.metrics, `expected metrics on ${trial.taskId}`);
  }

  // Phase 2: sections variant emits pi_gear_context with stable system prefix while forced prompt churns across prompts
  assert.equal(result.promptSectionsEmitted, true);
  assert.equal(result.promptLeadingHeadVariants.sections, 1);
  assert.ok(result.promptLeadingHeadVariants.forced >= 2, `expected forced prompt prefix churn, got ${result.promptLeadingHeadVariants.forced}`);

  const warmForced = result.summaries.find((s) => s.variant === "prompt-forced" && s.cacheCondition === "warm");
  const warmSections = result.summaries.find((s) => s.variant === "prompt-sections" && s.cacheCondition === "warm");
  const coldForced = result.summaries.find((s) => s.variant === "prompt-forced" && s.cacheCondition === "cold");
  const coldSections = result.summaries.find((s) => s.variant === "prompt-sections" && s.cacheCondition === "cold");
  assert.ok(warmForced && warmSections && coldForced && coldSections);
  assert.ok((warmSections.weightedCacheHitRate ?? 0) > 80);
  assert.ok((warmForced.weightedCacheHitRate ?? 100) < 60);
  assert.ok((warmSections.weightedCacheHitRate ?? 0) > (warmForced.weightedCacheHitRate ?? 0));
  assert.ok(warmSections.totalCost < warmForced.totalCost);
  assert.ok((coldSections.weightedCacheHitRate ?? 0) > (coldForced.weightedCacheHitRate ?? 0));

  // Phase 3B: codemode-opt-in reduces turns and tracks nested tool executions separately from outer calls
  const directSummary = result.summaries.find((s) => s.variant === "direct-tools");
  const codemodeSummary = result.summaries.find((s) => s.variant === "codemode-opt-in");
  assert.ok(directSummary && codemodeSummary);
  assert.ok(codemodeSummary.totalTurns < directSummary.totalTurns);
  assert.equal(codemodeSummary.totalOuterTools, 2);
  assert.equal(codemodeSummary.totalNestedTools, 5);
  assert.equal(directSummary.totalNestedTools, 0);

  // Phase 4: TAP projection reduces model-visible result bytes while keeping test-fix correctness
  const tapRaw = result.summaries.find((s) => s.variant === "tap-raw");
  const tapProjected = result.summaries.find((s) => s.variant === "tap-projected");
  assert.ok(tapRaw && tapProjected);
  assert.ok(
    tapProjected.totalResultBytes < tapRaw.totalResultBytes * 0.5,
    `expected projected bytes (${tapProjected.totalResultBytes}) < 50% of raw (${tapRaw.totalResultBytes})`,
  );

  // Phase 1: parallel team trial aggregates Main + 2 children with merged wallTime < cumulativeWallTime
  const parallelTrial = result.trials.find((t) => t.environment.variant === "parallel-team-aggregated");
  assert.ok(parallelTrial?.metrics && "sessionCount" in parallelTrial.metrics);
  assert.equal(parallelTrial.metrics.sessionCount, 3);
  assert.ok(parallelTrial.metrics.wallTimeMs < parallelTrial.metrics.cumulativeWallTimeMs);

  // JSONL and Markdown formatting preserve all trials and leak no host paths
  const jsonl = formatBenchmarkJsonl(result.trials);
  const lines = jsonl.split("\n");
  assert.equal(lines.length, result.trials.length);
  for (const line of lines) {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(parsed.passed, true);
    assert.equal(parsed.metricsMissing, false);
  }
  assert.equal(jsonl.includes(tmpdir()), false, "JSONL output must not leak tmpdir()");
  assert.doesNotMatch(jsonl, /\/(?:home|tmp|Users|private)\//, "JSONL output must not leak host paths");

  const md = formatBenchmarkMarkdown(result.summaries);
  assert.doesNotMatch(md, /\/(?:home|tmp|Users|private)\//, "Markdown output must not leak host paths");
  assert.match(md, /\| prompt-sections \| warm \|/);
  assert.match(md, /\| codemode-opt-in \| cold \|/);
  assert.match(md, /\| tap-projected \| cold \|/);
  assert.match(md, /\| parallel-team-aggregated \| cold \|/);
});

test("parseRunnerCliOptions validates required values, supports --key=value and repeated --extension, and rejects invalid flags", () => {
  assert.deepEqual(parseRunnerCliOptions([]), { live: false, trialsPerTask: 1, outPath: undefined });
  assert.deepEqual(parseRunnerCliOptions(["--trials", "3", "--out", "/tmp/out.jsonl"]), {
    live: false,
    trialsPerTask: 3,
    outPath: "/tmp/out.jsonl",
  });
  assert.deepEqual(parseRunnerCliOptions(["--trials=3", "--out=/tmp/out.jsonl"]), {
    live: false,
    trialsPerTask: 3,
    outPath: "/tmp/out.jsonl",
  });
  assert.deepEqual(
    parseRunnerCliOptions([
      "--live",
      "--provider=agy",
      "--model=claude-sonnet-4-5",
      "--variant", "codemode",
      "--cache", "warm",
      "--tasks", "locate-unfamiliar-code,review-repository",
      "--extension", "/path/a",
      "--extension", "/path/b,/path/c",
      "--trials", "2",
    ]),
    {
      live: true,
      trialsPerTask: 2,
      outPath: undefined,
      provider: "agy",
      model: "claude-sonnet-4-5",
      variant: "codemode",
      cacheCondition: "warm",
      tasks: ["locate-unfamiliar-code", "review-repository"],
      providerExtensions: ["/path/a", "/path/b", "/path/c"],
    },
  );

  for (const invalid of [
    ["--trials"],
    ["--trials", ""],
    ["--trials", "0"],
    ["--trials", "-1"],
    ["--trials", "1.5"],
    ["--trials", "abc"],
    ["--out"],
    ["--out", ""],
    ["--provder", "x"],
    ["--help"],
    ["unexpected-positional"],
    ["--live", "true"],
    ["--live=true"],
    ["--provider", "p", "--model", "m"],
    ["--variant", "codemode"],
    ["--cache", "warm"],
    ["--tasks", "fix-failing-test"],
    ["--extension", "/path/a"],
    ["--live"],
    ["--live", "--provider", "p"],
    ["--live", "--provider", "p", "--model", "m", "--variant"],
    ["--live", "--provider", "p", "--model", "m", "--variant", "bogus"],
    ["--live", "--provider", "p", "--model", "m", "--cache"],
    ["--live", "--provider", "p", "--model", "m", "--cache", "hot"],
    ["--live", "--provider", "p", "--model", "m", "--tasks"],
    ["--live", "--provider", "p", "--model", "m", "--tasks", ""],
    ["--live", "--provider", "p", "--model", "m", "--tasks", ","],
    ["--live", "--provider", "p", "--model", "m", "--tasks", "unknown-task"],
    ["--live", "--provider", "p", "--model", "m", "--tasks", "parallel-team-work"],
    ["--live", "--provider", "p", "--model", "m", "--extension"],
    ["--live", "--provider", "p", "--model", "m", "--extension", ","],
    ["--live", "--provider", "p", "--model", "m", "--extension", "/ok", "--extension", ""],
  ]) {
    assert.throws(() => parseRunnerCliOptions(invalid), `expected CLI args ${JSON.stringify(invalid)} to throw`);
  }
});

async function writeMockAgentDir(root: string): Promise<string> {
  const agentDir = join(root, "agent");
  const gearDir = join(agentDir, "gear");
  await mkdir(gearDir, { recursive: true });
  await writeFile(
    join(gearDir, "config.json"),
    JSON.stringify({
      version: 1,
      filesystem: { externalRead: "deny", externalWrite: "deny", rules: [] },
      sandbox: { enabled: false, network: { mode: "strict", strictAllowlist: true, rules: [] } },
    }),
  );
  return agentDir;
}

test("runLiveBenchmarkSuite resolves relative providerExtensions from process.cwd(), records clamped thinkingLevel, and isolates warm-cache warmup", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-live-runner-ext-"));
  const agentDir = await writeMockAgentDir(root);
  const extPath = join(root, "mock-provider-ext.mjs");
  const relExtPath = relative(process.cwd(), extPath);
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

  try {
    await writeFile(
      extPath,
      `export default function (pi) {
        pi.registerProvider("bench-ext", {
          baseUrl: "http://127.0.0.1:0",
          apiKey: "bench-ext-key",
          api: "bench-ext-api",
          models: [{
            id: "bench-model-1",
            name: "Bench Extension Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            contextWindow: 128000,
            maxTokens: 4096,
          }],
          streamSimple(model, context) {
            const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
            const promptText = typeof lastUser?.content === "string"
              ? lastUser.content
              : Array.isArray(lastUser?.content)
                ? lastUser.content.map((p) => p.text ?? "").join(" ")
                : "";
            const isWarmup = promptText.includes("Acknowledge workspace readiness");
            const message = {
              role: "assistant",
              content: [{
                type: "text",
                text: isWarmup
                  ? "ready"
                  : "policy.ts defines evaluateAccess; guard.ts enforces it in enforceToolCall.",
              }],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: isWarmup
                ? { input: 9999, output: 50, cacheRead: 0, cacheWrite: 9999, totalTokens: 20048, cost: { input: 0.5, output: 0.01, cacheRead: 0, cacheWrite: 0.48, total: 0.99 } }
                : { input: 100, output: 20, cacheRead: 900, cacheWrite: 0, totalTokens: 1020, cost: { input: 0.002, output: 0.002, cacheRead: 0.001, cacheWrite: 0, total: 0.005 } },
              stopReason: "stop",
              timestamp: Date.now(),
            };
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: "start", partial: message };
                yield { type: "done", reason: "stop", message };
              },
              async result() {
                return message;
              },
            };
          },
        });
      }
`,
    );

    process.env.PI_CODING_AGENT_DIR = agentDir;
    const result = await runLiveBenchmarkSuite({
      provider: "bench-ext",
      model: "bench-model-1",
      variant: "codemode",
      cacheCondition: "warm",
      thinkingLevel: "medium",
      tasks: ["locate-unfamiliar-code"],
      trialsPerTask: 1,
      agentDir,
      repoRevision: "ext-test-rev",
      providerExtensions: [relExtPath],
    });

    assert.equal(result.trials.length, 1);
    const trial = result.trials[0]!;
    assert.equal(trial.passed, true, `expected extension-backed trial to pass: ${trial.error ?? ""}`);
    assert.equal(trial.environment.provider, "bench-ext");
    assert.equal(trial.environment.model, "bench-model-1");
    assert.equal(trial.environment.thinkingLevel, "off", "non-reasoning model must record clamped thinkingLevel");
    assert.ok(trial.environment.activeTools.includes("codemode"));
    assert.ok(trial.environment.activeTools.includes("team"));
    assert.ok(trial.environment.activeTools.includes("task_state"));
    assert.ok(trial.metrics);
    assert.equal(trial.metrics.turns, 1, "warmup turn must be excluded from warm trial metrics");
    assert.equal(trial.metrics.usage.input, 100);
    assert.equal(trial.metrics.usage.cacheRead, 900);
    assert.equal(trial.metrics.usage.cost, 0.005);
    assert.equal(trial.metrics.usage.cacheHitRate, 90);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("runLiveBenchmarkSuite rejects unsupported parallel-team-work and cleans up temp/scratch dirs on extension load failure", async () => {
  await assert.rejects(
    () =>
      runLiveBenchmarkSuite({
        provider: "bench-ext",
        model: "bench-model-1",
        variant: "direct",
        cacheCondition: "cold",
        tasks: ["parallel-team-work"],
      }),
    /parallel-team-work.*not yet supported.*#42/i,
  );

  const root = await mkdtemp(join(tmpdir(), "pi-gear-live-runner-broken-"));
  const prevEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
  };

  try {
    const isolatedTmp = join(root, "tmp");
    await mkdir(isolatedTmp, { recursive: true });
    const agentDir = await writeMockAgentDir(root);
    const missingExt = join(root, "does-not-exist.mjs");

    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.TMPDIR = isolatedTmp;
    process.env.TMP = isolatedTmp;
    process.env.TEMP = isolatedTmp;
    assert.equal(resolve(tmpdir()), resolve(isolatedTmp));

    await assert.rejects(
      () =>
        runLiveBenchmarkSuite({
          provider: "bench-ext",
          model: "bench-model-1",
          variant: "direct",
          cacheCondition: "cold",
          tasks: ["locate-unfamiliar-code"],
          agentDir,
          providerExtensions: [missingExt],
        }),
      /Failed to load benchmark extensions/i,
    );

    const entries = await readdir(isolatedTmp);
    const leaked = entries.filter((name) => name.startsWith("pi-gear-bench-") || name.startsWith("pi-gear-scratch-"));
    assert.deepEqual(leaked, [], `expected no leaked temp/scratch dirs, found: ${leaked.join(", ")}`);
  } finally {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("runLiveBenchmarkSuite surfaces assistant stopReason errors during warmup and trial without aborting suite", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-live-runner-err-"));
  const agentDir = await writeMockAgentDir(root);
  const extPath = join(root, "error-provider-ext.mjs");
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

  try {
    await writeFile(
      extPath,
      `let calls = 0;
      export default function (pi) {
        pi.registerProvider("bench-err", {
          baseUrl: "http://127.0.0.1:0",
          apiKey: "bench-err-key",
          api: "bench-err-api",
          models: [{
            id: "err-model",
            name: "Error Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            contextWindow: 128000,
            maxTokens: 4096,
          }],
          streamSimple(model, context) {
            calls += 1;
            const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
            const promptText = typeof lastUser?.content === "string"
              ? lastUser.content
              : Array.isArray(lastUser?.content)
                ? lastUser.content.map((p) => p.text ?? "").join(" ")
                : "";
            const isWarmup = promptText.includes("Acknowledge workspace readiness");
            // Task 1 fails during warmup; Task 2 succeeds warmup then fails during trial.
            const shouldFail = (calls === 1 && isWarmup) || (!isWarmup);
            const message = shouldFail
              ? {
                  role: "assistant",
                  content: [],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                  stopReason: "error",
                  errorMessage: isWarmup
                    ? "401 unauthorized on /tmp/secret-warmup-path"
                    : "400 invalid request for Bearer sk-secret-token-12345678 at /home/user/private",
                  timestamp: Date.now(),
                }
              : {
                  role: "assistant",
                  content: [{ type: "text", text: "ready" }],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
                  stopReason: "stop",
                  timestamp: Date.now(),
                };
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: "start", partial: message };
                if (shouldFail) {
                  yield { type: "error", reason: "error", error: message };
                } else {
                  yield { type: "done", reason: "stop", message };
                }
              },
              async result() {
                return message;
              },
            };
          },
        });
      }
`,
    );

    process.env.PI_CODING_AGENT_DIR = agentDir;
    const result = await runLiveBenchmarkSuite({
      provider: "bench-err",
      model: "err-model",
      variant: "direct",
      cacheCondition: "warm",
      tasks: ["locate-unfamiliar-code", "review-repository"],
      trialsPerTask: 1,
      agentDir,
      repoRevision: "err-test-rev",
      providerExtensions: [extPath],
    });

    assert.equal(result.trials.length, 2, "warmup/trial error must record failed trial and continue suite");

    const warmupFailed = result.trials[0]!;
    assert.equal(warmupFailed.passed, false);
    assert.equal(warmupFailed.metrics, undefined, "warmup failure must not record warmup metrics as warm trial data");
    assert.match(warmupFailed.error ?? "", /warmup prompt ended with error: 401 unauthorized on \[path\]/);

    const trialFailed = result.trials[1]!;
    assert.equal(trialFailed.passed, false);
    assert.ok(trialFailed.metrics, "trial failure after successful warmup should capture partial metrics");
    assert.match(trialFailed.error ?? "", /trial prompt ended with error: 400 invalid request/);
    assert.equal((trialFailed.error ?? "").includes("sk-secret-token"), false);
    assert.equal((trialFailed.error ?? "").includes("/home/user/private"), false);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
