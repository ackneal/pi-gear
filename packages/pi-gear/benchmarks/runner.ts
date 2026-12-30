import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionServices,
  createCodemodeExtension,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionServices,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { RetainedMemberSession, TeamRun } from "pi-rostrix";
import { GEAR_PROMPT_SECTION, setupPromptComposer } from "../context/prompt/index.ts";
import { setupTaskState } from "../context/state/index.ts";
import { setupFilesystemGuard } from "../execution/filesystem/guard.ts";
import { setupOutputProjection } from "../execution/output-projection.ts";
import { setupExtension } from "../index.ts";
import { SessionSwarm } from "../team/swarm.ts";
import {
  attachSessionMetrics,
  observeRetryEvent,
  SessionMetricsCollector,
  SessionMetricsObserver,
} from "../ui/monitor/metrics.ts";
import { provisionBenchmarkFixture } from "./fixtures.ts";
import {
  formatBenchmarkJsonl,
  runBenchmarkTrial,
  STANDARD_BENCHMARK_TASKS,
  summarizeBenchmarkTrials,
  type BenchmarkCacheCondition,
  type BenchmarkEnvironmentSpec,
  type BenchmarkSummary,
  type BenchmarkTaskCategory,
  type BenchmarkTrialRecord,
} from "./harness.ts";

const OFFLINE_MODEL = {
  id: "deterministic-offline-v1",
  name: "Deterministic Offline Benchmark Model",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "http://127.0.0.1:0",
  reasoning: false,
  input: ["text"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 128_000,
  maxTokens: 4096,
} as const;
const OFFLINE_ENV_PROVIDER = "offline";

type ScriptedRequestContext = { systemPrompt?: string; messages: Array<Record<string, unknown>> };
type ScriptedUsage = { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly cost: number };
type ScriptedUsageProvider = ScriptedUsage | ((context: ScriptedRequestContext) => ScriptedUsage);

type ScriptedTurn =
  | {
      readonly kind: "toolCalls";
      readonly calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }>;
      readonly usage: ScriptedUsageProvider;
    }
  | {
      readonly kind: "text";
      readonly text: string;
      readonly usage: ScriptedUsageProvider;
    };

function makeScriptedStreamFn(
  turns: readonly ScriptedTurn[],
  onRequest?: (context: ScriptedRequestContext) => void,
) {
  let index = 0;
  return (_model: unknown, context: ScriptedRequestContext) => {
    onRequest?.(context);
    const turn = turns[index++] ?? {
      kind: "text" as const,
      text: "done",
      usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.0002 },
    };
    const usage = typeof turn.usage === "function" ? turn.usage(context) : turn.usage;
    const content = turn.kind === "toolCalls"
      ? turn.calls.map((c) => ({ type: "toolCall" as const, id: c.id, name: c.name, arguments: c.arguments }))
      : [{ type: "text" as const, text: turn.text }];
    const message = {
      role: "assistant" as const,
      content,
      api: OFFLINE_MODEL.api,
      provider: OFFLINE_MODEL.provider,
      model: OFFLINE_MODEL.id,
      usage: {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost },
      },
      stopReason: turn.kind === "toolCalls" ? ("toolUse" as const) : ("stop" as const),
      timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: message };
        yield { type: "done", reason: message.stopReason, message };
      },
      async result() {
        return message;
      },
    };
  };
}

function serializeSystemPrefix(context: ScriptedRequestContext): string {
  const systemMessages = context.messages
    .filter((m) => m.role === "system")
    .map((m) => ({ content: m.content ?? "", sections: m.sections ?? null }));
  return JSON.stringify({
    systemPrompt: context.systemPrompt ?? null,
    systemMessages,
  });
}

type AssistantStopInfo = {
  readonly stopReason?: string | undefined;
  readonly errorMessage?: string | undefined;
};

function assertPromptSucceeded(
  session: AgentSession,
  lastAssistantStop: AssistantStopInfo | undefined,
  phase: "warmup" | "trial",
): void {
  if (lastAssistantStop?.stopReason === "error" || lastAssistantStop?.stopReason === "aborted") {
    const detail = lastAssistantStop.errorMessage?.trim() || session.state.errorMessage?.trim() || lastAssistantStop.stopReason;
    throw new Error(`${phase} prompt ended with ${lastAssistantStop.stopReason}: ${detail}`);
  }
  const stateError = session.state.errorMessage?.trim();
  if (stateError) {
    throw new Error(`${phase} prompt error: ${stateError}`);
  }
}

function detectRepoRevision(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf8" }).trim() || "unknown";
  } catch {
    return "unknown";
  }
}

async function runOfflinePiSession(options: {
  readonly cwd: string;
  readonly tools: string[];
  readonly extensionFactories: readonly ExtensionFactory[];
  readonly warmupPrompt?: string | undefined;
  readonly onWarmupComplete?: (() => void) | undefined;
  readonly prompts: readonly string[];
  readonly turns: readonly ScriptedTurn[];
  readonly codemodeEnabled?: boolean;
  readonly onRequest?: (context: ScriptedRequestContext) => void;
}): Promise<{
  readonly observer: SessionMetricsObserver;
  readonly finalText: string;
}> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gear-bench-agent-"));
  const observer = new SessionMetricsObserver({ cacheSupported: true });
  let finalText = "";
  let lastAssistantStop: AssistantStopInfo | undefined;

  try {
    await writeFile(join(agentDir, "auth.json"), JSON.stringify({ [OFFLINE_MODEL.provider]: { type: "api_key", key: "offline-key" } }));
    const settingsManager = SettingsManager.inMemory(
      options.codemodeEnabled ? { codemode: { mode: "on", inlineBudget: 0 } } : {},
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd: options.cwd,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        ...options.extensionFactories,
        (pi) => {
          attachSessionMetrics(pi, observer);
        },
      ],
      settingsManager,
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: options.cwd,
      agentDir,
      model: OFFLINE_MODEL as any,
      sessionManager: SessionManager.inMemory(),
      settingsManager,
      resourceLoader,
      tools: options.tools,
    });

    const unsub = session.subscribe((ev: AgentSessionEvent) => {
      observeRetryEvent(observer, ev);
      if (ev.type === "message_end" && ev.message.role === "assistant") {
        lastAssistantStop = {
          stopReason: ev.message.stopReason,
          errorMessage: ev.message.errorMessage,
        };
        const text = Array.isArray(ev.message.content)
          ? ev.message.content
              .filter((c): c is { type: "text"; text: string } => c.type === "text")
              .map((c) => c.text)
              .join("\n")
          : "";
        if (text.trim()) finalText = text;
      }
    });
    (session.agent as any).streamFunction = makeScriptedStreamFn(options.turns, options.onRequest);

    try {
      await session.bindExtensions({});
      if (options.warmupPrompt) {
        lastAssistantStop = undefined;
        await session.prompt(options.warmupPrompt);
        assertPromptSucceeded(session, lastAssistantStop, "warmup");
        observer.resetFromEntries([]);
        finalText = "";
        lastAssistantStop = undefined;
        options.onWarmupComplete?.();
      }
      for (const prompt of options.prompts) {
        lastAssistantStop = undefined;
        await session.prompt(prompt);
        assertPromptSucceeded(session, lastAssistantStop, "trial");
      }
    } finally {
      try {
        await session.abort();
      } catch {
        // Best-effort abort before shutdown.
      }
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } catch {
        // Best-effort shutdown.
      }
      try {
        unsub();
      } catch {
        // Best-effort unsubscribe.
      }
      try {
        session.dispose();
      } catch {
        // Best-effort dispose.
      }
    }

    return { observer, finalText };
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}

export interface OfflineBenchmarkSuiteResult {
  readonly trials: readonly BenchmarkTrialRecord[];
  readonly summaries: readonly BenchmarkSummary[];
  readonly markdown: string;
  readonly promptLeadingHeadVariants: {
    readonly forced: number;
    readonly sections: number;
  };
  readonly promptSectionsEmitted: boolean;
}

/**
 * Deterministic, CI-safe offline benchmark suite exercising real Pi 1.11.0 sessions and Gear
 * extensions across Phase 1 (Main+child aggregation), Phase 2 (prompt sections vs forced),
 * Phase 3B (direct tools vs opt-in Code Mode), and Phase 4 (raw vs projected TAP output).
 */
export async function runOfflineBenchmarkSuite(options: {
  readonly trialsPerTask?: number | undefined;
  readonly repoRevision?: string | undefined;
} = {}): Promise<OfflineBenchmarkSuiteResult> {
  const trialsPerTask = Math.max(1, options.trialsPerTask ?? 1);
  const repoRevision = options.repoRevision ?? detectRepoRevision(process.cwd());
  const trials: BenchmarkTrialRecord[] = [];

  const offlinePolicy = {
    version: 1 as const,
    filesystem: { externalRead: "deny" as const, externalWrite: "deny" as const, rules: [] },
    sandbox: { enabled: false, network: { mode: "strict" as const, strictAllowlist: true, rules: [] } },
  };

  let forcedHeadVariants = 0;
  let sectionsHeadVariants = 0;
  let promptSectionsEmitted = false;

  for (let trialIndex = 0; trialIndex < trialsPerTask; trialIndex++) {
    // 1. Phase 2: prompt-forced vs prompt-sections on long-session (cold & warm)
    for (const variant of ["prompt-forced", "prompt-sections"] as const) {
      for (const cacheCondition of ["cold", "warm"] as const) {
        const provisioned = await provisionBenchmarkFixture("long-session");
        try {
          const env: BenchmarkEnvironmentSpec = {
            repoRevision,
            variant,
            model: OFFLINE_MODEL.id,
            provider: OFFLINE_ENV_PROVIDER,
            thinkingLevel: "none",
            activeTools: ["read", "edit", "write", "task_state"],
            sandboxPolicy: "offline-policy",
            cacheCondition,
          };
          const record = await runBenchmarkTrial(provisioned.fixture, trialIndex, env, async () => {
            const observedPrefixes = new Set<string>();
            let sawGearSection = false;
            let turnStamp = 0;
            let lastSystemPrefix: string | undefined;
            const usageFor = (
              prefixTokens: number,
              deltaInput: number,
              output: number,
              context: ScriptedRequestContext,
            ): ScriptedUsage => {
              const prefix = serializeSystemPrefix(context);
              const cacheHit = lastSystemPrefix !== undefined && prefix === lastSystemPrefix;
              lastSystemPrefix = prefix;
              const input = cacheHit ? deltaInput : prefixTokens + deltaInput;
              const cacheRead = cacheHit ? prefixTokens : 0;
              const cacheWrite = cacheHit ? 0 : prefixTokens;
              const cost = Number(
                (
                  (input * OFFLINE_MODEL.cost.input
                    + output * OFFLINE_MODEL.cost.output
                    + cacheRead * OFFLINE_MODEL.cost.cacheRead
                    + cacheWrite * OFFLINE_MODEL.cost.cacheWrite)
                  / 1_000_000
                ).toFixed(6),
              );
              return { input, output, cacheRead, cacheWrite, cost };
            };

            const warmupTurns: ScriptedTurn[] = cacheCondition === "warm"
              ? [{ kind: "text", text: "ready", usage: (ctx) => usageFor(1000, 100, 10, ctx) }]
              : [];

            const { observer } = await runOfflinePiSession({
              cwd: provisioned.cwd,
              tools: ["read", "edit", "write", "task_state"],
              warmupPrompt: cacheCondition === "warm"
                ? "Acknowledge workspace readiness briefly without modifying files."
                : undefined,
              onWarmupComplete: () => {
                observedPrefixes.clear();
              },
              prompts: ["step 1: update config.ts", "step 2: write report.json"],
              extensionFactories: [
                (pi) => {
                  setupFilesystemGuard(pi, { loadConfig: async () => offlinePolicy });
                  setupTaskState(pi);
                  if (variant === "prompt-sections") {
                    setupPromptComposer(pi);
                  } else {
                    pi.on("before_agent_start", (event) => ({
                      systemPrompt: `${event.systemPrompt}\n\nPlan:\nUse task_state.\n# turn-stamp:${++turnStamp}`,
                    }));
                  }
                },
              ],
              onRequest: (context) => {
                observedPrefixes.add(serializeSystemPrefix(context));
                for (const message of context.messages) {
                  if (message.role !== "system") continue;
                  const sections = message.sections as Record<string, unknown> | undefined;
                  if (typeof sections?.[GEAR_PROMPT_SECTION] === "string" && sections[GEAR_PROMPT_SECTION].includes("Plan:")) {
                    sawGearSection = true;
                  }
                }
              },
              turns: [
                ...warmupTurns,
                {
                  kind: "toolCalls",
                  calls: [{
                    id: "edit-cfg",
                    name: "edit",
                    arguments: {
                      path: "config.ts",
                      oldText: 'export const SETTINGS = { mode: "legacy", maxItems: 10 };',
                      newText: 'export const SETTINGS = { mode: "native", maxItems: 25 };',
                    },
                  }],
                  usage: (ctx) => usageFor(1000, 200, 40, ctx),
                },
                {
                  kind: "text",
                  text: "config updated",
                  usage: (ctx) => usageFor(1100, 150, 20, ctx),
                },
                {
                  kind: "toolCalls",
                  calls: [{
                    id: "write-rep",
                    name: "write",
                    arguments: { path: "report.json", content: '{"status":"ok","steps":2}\n' },
                  }],
                  usage: (ctx) => usageFor(1120, 180, 30, ctx),
                },
                {
                  kind: "text",
                  text: "report written",
                  usage: (ctx) => usageFor(1230, 120, 15, ctx),
                },
              ],
            });
            if (trialIndex === 0 && cacheCondition === "warm") {
              if (variant === "prompt-forced") forcedHeadVariants = observedPrefixes.size;
              else {
                sectionsHeadVariants = observedPrefixes.size;
                promptSectionsEmitted = sawGearSection;
              }
            }
            return observer.snapshot();
          });
          trials.push(record);
        } finally {
          await provisioned.cleanup();
        }
      }
    }

    // 2. Phase 3B: direct-tools vs codemode-opt-in on locate-unfamiliar-code & edit-multiple-files
    for (const variant of ["direct-tools", "codemode-opt-in"] as const) {
      const useCodemode = variant === "codemode-opt-in";

      // 2a. locate-unfamiliar-code
      const locate = await provisionBenchmarkFixture("locate-unfamiliar-code");
      try {
        const env: BenchmarkEnvironmentSpec = {
          repoRevision,
          variant,
          model: OFFLINE_MODEL.id,
          provider: OFFLINE_ENV_PROVIDER,
          thinkingLevel: "none",
          activeTools: useCodemode ? ["read", "edit", "codemode"] : ["read", "edit"],
          sandboxPolicy: "offline-policy",
          cacheCondition: "cold",
        };
        const record = await runBenchmarkTrial(locate.fixture, trialIndex, env, async () => {
          const { observer, finalText } = await runOfflinePiSession({
            cwd: locate.cwd,
            tools: useCodemode ? ["read", "edit", "codemode"] : ["read", "edit"],
            codemodeEnabled: useCodemode,
            prompts: [locate.fixture.prompt],
            extensionFactories: [
              ...(useCodemode ? [createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false })] : []),
              (pi) => {
                setupFilesystemGuard(pi, { loadConfig: async () => offlinePolicy });
                setupPromptComposer(pi);
              },
            ],
            turns: useCodemode
              ? [
                  {
                    kind: "toolCalls",
                    calls: [{
                      id: "cm-loc",
                      name: "codemode",
                      arguments: {
                        code: `
                          const [p, g] = await Promise.all([tools.read({ path: "policy.ts" }), tools.read({ path: "guard.ts" })]);
                          const hasEval = JSON.stringify(p).includes("evaluateAccess");
                          const hasEnforce = JSON.stringify(g).includes("enforceToolCall");
                          console.log(JSON.stringify({ policy: hasEval ? "policy.ts:evaluateAccess" : "", guard: hasEnforce ? "guard.ts:enforceToolCall" : "" }));
                        `,
                      },
                    }],
                    usage: { input: 600, output: 60, cacheRead: 0, cacheWrite: 600, cost: 0.004 },
                  },
                  {
                    kind: "text",
                    text: "policy.ts defines evaluateAccess; guard.ts enforces it in enforceToolCall.",
                    usage: { input: 120, output: 30, cacheRead: 580, cacheWrite: 0, cost: 0.001 },
                  },
                ]
              : [
                  {
                    kind: "toolCalls",
                    calls: [{ id: "r1", name: "read", arguments: { path: "policy.ts" } }],
                    usage: { input: 500, output: 20, cacheRead: 0, cacheWrite: 500, cost: 0.0035 },
                  },
                  {
                    kind: "toolCalls",
                    calls: [{ id: "r2", name: "read", arguments: { path: "guard.ts" } }],
                    usage: { input: 200, output: 20, cacheRead: 500, cacheWrite: 0, cost: 0.0012 },
                  },
                  {
                    kind: "toolCalls",
                    calls: [{ id: "r3", name: "read", arguments: { path: "noise.ts" } }],
                    usage: { input: 200, output: 20, cacheRead: 700, cacheWrite: 0, cost: 0.0014 },
                  },
                  {
                    kind: "text",
                    text: "policy.ts defines evaluateAccess; guard.ts enforces it in enforceToolCall.",
                    usage: { input: 180, output: 30, cacheRead: 900, cacheWrite: 0, cost: 0.0013 },
                  },
                ],
          });
          locate.setFinalAnswer(finalText);
          return observer.snapshot();
        });
        trials.push(record);
      } finally {
        await locate.cleanup();
      }

      // 2b. edit-multiple-files
      const editMulti = await provisionBenchmarkFixture("edit-multiple-files");
      try {
        const env: BenchmarkEnvironmentSpec = {
          repoRevision,
          variant,
          model: OFFLINE_MODEL.id,
          provider: OFFLINE_ENV_PROVIDER,
          thinkingLevel: "none",
          activeTools: useCodemode ? ["read", "edit", "codemode"] : ["read", "edit"],
          sandboxPolicy: "offline-policy",
          cacheCondition: "cold",
        };
        const record = await runBenchmarkTrial(editMulti.fixture, trialIndex, env, async () => {
          const { observer } = await runOfflinePiSession({
            cwd: editMulti.cwd,
            tools: useCodemode ? ["read", "edit", "codemode"] : ["read", "edit"],
            codemodeEnabled: useCodemode,
            prompts: [editMulti.fixture.prompt],
            extensionFactories: [
              ...(useCodemode ? [createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false })] : []),
              (pi) => {
                setupFilesystemGuard(pi, { loadConfig: async () => offlinePolicy });
              },
            ],
            turns: useCodemode
              ? [
                  {
                    kind: "toolCalls",
                    calls: [{
                      id: "cm-edit",
                      name: "codemode",
                      arguments: {
                        code: `
                          await tools.edit({ path: "types.ts", oldText: "readonly durationMs: number;", newText: "readonly durationMs: number;\\n  readonly nested: boolean;" });
                          await tools.edit({ path: "caller-a.ts", oldText: 'return { name: "alpha", durationMs: 10 };', newText: 'return { name: "alpha", durationMs: 10, nested: false };' });
                          await tools.edit({ path: "caller-b.ts", oldText: 'return { name: "beta", durationMs: 20 };', newText: 'return { name: "beta", durationMs: 20, nested: true };' });
                          console.log("edited 3 files");
                        `,
                      },
                    }],
                    usage: { input: 650, output: 90, cacheRead: 0, cacheWrite: 650, cost: 0.005 },
                  },
                  {
                    kind: "text",
                    text: "updated types.ts, caller-a.ts, and caller-b.ts",
                    usage: { input: 100, output: 20, cacheRead: 650, cacheWrite: 0, cost: 0.0009 },
                  },
                ]
              : [
                  {
                    kind: "toolCalls",
                    calls: [{ id: "e1", name: "edit", arguments: { path: "types.ts", oldText: "readonly durationMs: number;", newText: "readonly durationMs: number;\n  readonly nested: boolean;" } }],
                    usage: { input: 550, output: 30, cacheRead: 0, cacheWrite: 550, cost: 0.004 },
                  },
                  {
                    kind: "toolCalls",
                    calls: [{ id: "e2", name: "edit", arguments: { path: "caller-a.ts", oldText: 'return { name: "alpha", durationMs: 10 };', newText: 'return { name: "alpha", durationMs: 10, nested: false };' } }],
                    usage: { input: 180, output: 30, cacheRead: 550, cacheWrite: 0, cost: 0.0014 },
                  },
                  {
                    kind: "toolCalls",
                    calls: [{ id: "e3", name: "edit", arguments: { path: "caller-b.ts", oldText: 'return { name: "beta", durationMs: 20 };', newText: 'return { name: "beta", durationMs: 20, nested: true };' } }],
                    usage: { input: 180, output: 30, cacheRead: 730, cacheWrite: 0, cost: 0.0015 },
                  },
                  {
                    kind: "text",
                    text: "updated all files",
                    usage: { input: 120, output: 20, cacheRead: 910, cacheWrite: 0, cost: 0.001 },
                  },
                ],
          });
          return observer.snapshot();
        });
        trials.push(record);
      } finally {
        await editMulti.cleanup();
      }
    }

    // 3. Phase 4: tap-raw vs tap-projected on fix-failing-test with verbose TAP output
    for (const variant of ["tap-raw", "tap-projected"] as const) {
      const fixTask = await provisionBenchmarkFixture("fix-failing-test");
      try {
        // Seed a verbose 45-case TAP fixture alongside math.test.ts to measure projection bytes
        const tapLines = ["TAP version 13"];
        for (let i = 1; i <= 45; i++) {
          tapLines.push(`# Subtest: passing suite case #${i} validates deterministic math invariant`);
          tapLines.push(`ok ${i} - passing suite case #${i} validates deterministic math invariant`);
          tapLines.push("  ---");
          tapLines.push("  duration_ms: 0.25");
          tapLines.push("  type: 'test'");
          tapLines.push("  ...");
        }
        tapLines.push("1..45", "# tests 45", "# pass 45", "# fail 0");
        await writeFile(join(fixTask.cwd, "tap-report.txt"), `${tapLines.join("\n")}\n`);

        const env: BenchmarkEnvironmentSpec = {
          repoRevision,
          variant,
          model: OFFLINE_MODEL.id,
          provider: OFFLINE_ENV_PROVIDER,
          thinkingLevel: "none",
          activeTools: ["bash", "edit"],
          sandboxPolicy: "offline-policy",
          cacheCondition: "cold",
        };
        const record = await runBenchmarkTrial(fixTask.fixture, trialIndex, env, async () => {
          const { observer } = await runOfflinePiSession({
            cwd: fixTask.cwd,
            tools: ["bash", "edit"],
            prompts: [fixTask.fixture.prompt],
            extensionFactories: [
              (pi) => {
                const filesystem = setupFilesystemGuard(pi, { loadConfig: async () => offlinePolicy });
                setupOutputProjection(pi, { filesystem, enabled: variant === "tap-projected" });
              },
            ],
            turns: [
              {
                kind: "toolCalls",
                calls: [{
                  id: "b-tap",
                  name: "bash",
                  arguments: { command: "cat tap-report.txt" },
                }],
                usage: { input: 500, output: 20, cacheRead: 0, cacheWrite: 500, cost: 0.0035 },
              },
              {
                kind: "toolCalls",
                calls: [{
                  id: "e-fix",
                  name: "edit",
                  arguments: {
                    path: "math.ts",
                    oldText: "return (cacheRead / (promptTokens + 1)) * 100;",
                    newText: "return (cacheRead / promptTokens) * 100;",
                  },
                }],
                usage: { input: 200, output: 25, cacheRead: 500, cacheWrite: 0, cost: 0.0015 },
              },
              {
                kind: "text",
                text: "fixed denominator off-by-one in math.ts",
                usage: { input: 100, output: 15, cacheRead: 700, cacheWrite: 0, cost: 0.0008 },
              },
            ],
          });
          return observer.snapshot();
        });
        trials.push(record);
      } finally {
        await fixTask.cleanup();
      }
    }

    // 4. Phase 1: parallel-team-work with SessionSwarm + SessionMetricsCollector aggregation
    const parallelTask = await provisionBenchmarkFixture("parallel-team-work");
    try {
      const env: BenchmarkEnvironmentSpec = {
        repoRevision,
        variant: "parallel-team-aggregated",
        model: OFFLINE_MODEL.id,
        provider: OFFLINE_ENV_PROVIDER,
        thinkingLevel: "none",
        activeTools: ["read", "team", "team_board_post"],
        sandboxPolicy: "offline-policy",
        cacheCondition: "cold",
      };
      const record = await runBenchmarkTrial(parallelTask.fixture, trialIndex, env, async () => {
        let clock = 0;
        const collector = new SessionMetricsCollector({ now: () => clock, cacheSupported: true });
        collector.main().onAgentStart(0);
        collector.main().onTurnStart(0);
        collector.main().onUsage({ input: 400, output: 40, cacheRead: 0, cacheWrite: 400, cost: { total: 0.003 } }, "assistant");

        const collectedMarkers: string[] = [];
        const pendingWorkers = new Set(["worker-alpha", "worker-beta"]);
        let markWorkersSettled!: () => void;
        const workersSettled = new Promise<void>((resolveBarrier) => {
          markWorkersSettled = resolveBarrier;
        });

        const swarm = new SessionSwarm({
          metrics: collector,
          cwd: () => parallelTask.cwd,
          async openMember(member, _role, run: TeamRun, _signal, onEvent): Promise<RetainedMemberSession> {
            return {
              async prompt() {
                try {
                  const fileName = member === "worker-alpha" ? "alpha.md" : "beta.md";
                  const fileContent = (await readFile(join(parallelTask.cwd, fileName), "utf8")).trim();
                  clock = Math.max(clock, member === "worker-alpha" ? 20 : 40);
                  onEvent?.({ type: "agent_start" } as AgentSessionEvent);
                  onEvent?.({ type: "turn_start" } as AgentSessionEvent);
                  clock += 10;
                  onEvent?.({
                    type: "tool_execution_start",
                    toolCallId: `${member}-r1`,
                    toolName: "read",
                    args: { path: fileName },
                  } as AgentSessionEvent);
                  clock += 20;
                  collectedMarkers.push(fileContent);
                  onEvent?.({
                    type: "tool_execution_end",
                    toolCallId: `${member}-r1`,
                    toolName: "read",
                    isError: false,
                    durationMs: 20,
                    result: { content: [{ type: "text", text: fileContent }] },
                  } as AgentSessionEvent);
                  onEvent?.({
                    type: "message_end",
                    message: {
                      role: "assistant",
                      usage: { input: 200, output: 30, cacheRead: 200, cacheWrite: 0, totalTokens: 430, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
                    },
                  } as unknown as AgentSessionEvent);
                  onEvent?.({ type: "turn_end", message: { stopReason: "stop" }, toolResults: [] } as unknown as AgentSessionEvent);
                  onEvent?.({ type: "agent_end", messages: [], willRetry: false } as AgentSessionEvent);
                  run.post(member, { summary: `${member} inspected`, detail: fileContent, assign: ["coordinator"] });
                } finally {
                  pendingWorkers.delete(member);
                  if (pendingWorkers.size === 0) {
                    markWorkersSettled();
                  }
                }
              },
              async abort() {},
              async close() {},
            };
          },
        });

        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        try {
          swarm.currentRun().post("coordinator", { summary: "Inspect alpha", detail: "Read alpha.md", assign: ["worker-alpha"], track: true });
          swarm.currentRun().post("coordinator", { summary: "Inspect beta", detail: "Read beta.md", assign: ["worker-beta"], track: true });
          await Promise.race([
            workersSettled,
            new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => reject(new Error("parallel-team-work workers timed out")), 5_000);
            }),
          ]);
          clock = Math.max(clock, 120);
          collector.main().onTurnEnd(false, clock);
          collector.main().onAgentEnd(clock);
          parallelTask.setFinalAnswer(collectedMarkers.join(" "));
          return collector.snapshot(clock);
        } finally {
          if (timeoutId !== undefined) clearTimeout(timeoutId);
          await swarm.dispose();
        }
      });
      trials.push(record);
    } finally {
      await parallelTask.cleanup();
    }
  }

  const summaries = summarizeBenchmarkTrials(trials);
  return {
    trials,
    summaries,
    markdown: formatBenchmarkMarkdown(summaries),
    promptLeadingHeadVariants: {
      forced: forcedHeadVariants,
      sections: sectionsHeadVariants,
    },
    promptSectionsEmitted,
  };
}

export interface LiveBenchmarkOptions {
  readonly provider: string;
  readonly model: string;
  readonly variant: "direct" | "codemode";
  readonly cacheCondition: BenchmarkCacheCondition;
  readonly thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | undefined;
  readonly tasks?: readonly BenchmarkTaskCategory[] | undefined;
  readonly trialsPerTask?: number | undefined;
  readonly agentDir?: string | undefined;
  readonly repoRevision?: string | undefined;
  /** Optional explicit provider extension paths (for example a local pi-agy-bridge checkout) loaded without enabling ambient agentDir extensions. */
  readonly providerExtensions?: readonly string[] | undefined;
}

const NON_LOCAL_EXTENSION_PREFIXES = [
  "npm:",
  "git:",
  "github:",
  "http:",
  "https:",
  "ssh:",
  "builtin:",
  "file:",
] as const;

const LIVE_UNSUPPORTED_BENCHMARK_CATEGORIES = new Set<BenchmarkTaskCategory>([
  "parallel-team-work",
]);

function resolveProviderExtensionSpec(spec: string, baseDir: string): string {
  const trimmed = spec.trim();
  if (
    trimmed === "~"
    || trimmed.startsWith("~/")
    || trimmed.startsWith("~\\")
    || NON_LOCAL_EXTENSION_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
  ) {
    return trimmed;
  }
  return resolve(baseDir, trimmed);
}

async function shutdownLoadedExtensions(
  resourceLoader: AgentSessionServices["resourceLoader"],
  cwd: string,
): Promise<void> {
  const { extensions } = resourceLoader.getExtensions();
  const event = { type: "session_shutdown", reason: "quit" } as const;
  const ctx = { cwd, hasUI: false };
  for (const ext of extensions) {
    const handlers = ext.handlers.get("session_shutdown") ?? [];
    for (const handler of handlers) {
      try {
        await (handler as (ev: unknown, context: unknown) => unknown)(event, ctx);
      } catch {
        // Best-effort cleanup of loaded extensions when session creation did not complete.
      }
    }
  }
}

/**
 * Opt-in live benchmark runner against any configured Pi provider/model (or custom provider
 * extensions passed explicitly via `providerExtensions` / `--extension`). Never invoked during
 * offline CI.
 */
export async function runLiveBenchmarkSuite(
  options: LiveBenchmarkOptions,
): Promise<{ readonly trials: readonly BenchmarkTrialRecord[]; readonly summaries: readonly BenchmarkSummary[]; readonly markdown: string }> {
  const callerCwd = process.cwd();
  const agentDir = options.agentDir ?? getAgentDir();
  const repoRevision = options.repoRevision ?? detectRepoRevision(callerCwd);
  const tasks: readonly BenchmarkTaskCategory[] = options.tasks ?? [
    "locate-unfamiliar-code",
    "edit-multiple-files",
    "fix-failing-test",
    "review-repository",
  ];
  if (tasks.length === 0) {
    throw new Error("runLiveBenchmarkSuite requires at least one benchmark task category");
  }
  for (const category of tasks) {
    if (LIVE_UNSUPPORTED_BENCHMARK_CATEGORIES.has(category)) {
      throw new Error(
        `Task category "${category}" is not yet supported in --live mode (live multi-agent swarm settlement is tracked in #42)`,
      );
    }
  }

  const trialsPerTask = Math.max(1, options.trialsPerTask ?? 1);
  const thinkingLevel = options.thinkingLevel ?? "medium";
  const resolvedProviderExtensions = (options.providerExtensions ?? [])
    .map((spec) => resolveProviderExtensionSpec(spec, callerCwd));
  const hasProviderExtensions = resolvedProviderExtensions.length > 0;

  const trials: BenchmarkTrialRecord[] = [];
  for (const category of tasks) {
    for (let trialIndex = 0; trialIndex < trialsPerTask; trialIndex++) {
      const provisioned = await provisionBenchmarkFixture(category);
      const collector = new SessionMetricsCollector();
      const useCodemode = options.variant === "codemode";
      let services: AgentSessionServices | undefined;
      let session: AgentSession | undefined;
      let unsub: (() => void) | undefined;

      try {
        const settingsManager = SettingsManager.inMemory(
          useCodemode ? { codemode: { mode: "on", inlineBudget: 0 } } : {},
        );
        services = await createAgentSessionServices({
          cwd: provisioned.cwd,
          agentDir,
          settingsManager,
          resourceLoaderOptions: {
            noExtensions: true,
            noSkills: true,
            noPromptTemplates: true,
            noThemes: true,
            noContextFiles: true,
            ...(hasProviderExtensions
              ? { additionalExtensionPaths: resolvedProviderExtensions }
              : {}),
            extensionFactories: [
              ...(useCodemode ? [createCodemodeExtension({ mode: "on", inlineBudget: 0 })] : []),
              (pi) => setupExtension(pi, { child: false, metrics: collector }),
            ],
          },
        });

        const loadErrors = services.resourceLoader.getExtensions().errors;
        const errorDiagnostics = services.diagnostics.filter((d) => d.type === "error");
        if (loadErrors.length > 0 || errorDiagnostics.length > 0) {
          const details = [
            ...loadErrors.map((e) => `${e.path}: ${e.error}`),
            ...errorDiagnostics.map((d) => d.message),
          ];
          throw new Error(`Failed to load benchmark extensions: ${details.join("; ")}`);
        }

        let resolvedModel = services.modelRuntime.getModel(options.provider, options.model);
        if (!resolvedModel && hasProviderExtensions) {
          await services.modelRuntime.refresh({ providers: [options.provider], allowNetwork: true });
          resolvedModel = services.modelRuntime.getModel(options.provider, options.model);
        }
        if (!resolvedModel) {
          throw new Error(
            hasProviderExtensions
              ? `Model ${options.provider}/${options.model} not found in Pi ModelRuntime (${agentDir}) after loading extensions`
              : `Model ${options.provider}/${options.model} not found in Pi ModelRuntime (${agentDir}); pass --extension <path> for extension-registered providers`,
          );
        }

        const created = await createAgentSessionFromServices({
          services,
          model: resolvedModel,
          thinkingLevel,
          sessionManager: SessionManager.inMemory(),
          ...(useCodemode ? { tools: ["+codemode"] } : {}),
        });
        session = created.session;

        let finalText = "";
        let lastAssistantStop: AssistantStopInfo | undefined;
        unsub = session.subscribe((ev) => {
          observeRetryEvent(collector.main(), ev);
          if (ev.type === "message_end" && ev.message.role === "assistant") {
            lastAssistantStop = {
              stopReason: ev.message.stopReason,
              errorMessage: ev.message.errorMessage,
            };
            const text = Array.isArray(ev.message.content)
              ? ev.message.content
                  .filter((c): c is { type: "text"; text: string } => c.type === "text")
                  .map((c) => c.text)
                  .join("\n")
              : "";
            if (text.trim()) finalText = text;
          }
        });

        await session.bindExtensions({});

        const env: BenchmarkEnvironmentSpec = {
          repoRevision,
          variant: options.variant,
          model: resolvedModel.id,
          provider: resolvedModel.provider,
          thinkingLevel: session.thinkingLevel,
          activeTools: session.getActiveToolNames(),
          sandboxPolicy: "gear-config",
          cacheCondition: options.cacheCondition,
        };

        const activeSession = session;
        let warmupComplete = options.cacheCondition !== "warm";
        const record = await runBenchmarkTrial(
          provisioned.fixture,
          trialIndex,
          env,
          async (fixture) => {
            if (options.cacheCondition === "warm") {
              lastAssistantStop = undefined;
              await activeSession.prompt("Acknowledge workspace readiness briefly without modifying files.");
              assertPromptSucceeded(activeSession, lastAssistantStop, "warmup");
              // Reset metrics and answer after warmup so cold warmup cost/turns do not pollute warm trial metrics.
              collector.reset();
              finalText = "";
              lastAssistantStop = undefined;
              warmupComplete = true;
            }
            lastAssistantStop = undefined;
            await activeSession.prompt(fixture.prompt);
            assertPromptSucceeded(activeSession, lastAssistantStop, "trial");
            provisioned.setFinalAnswer(finalText);
            return collector.snapshot();
          },
          () => (warmupComplete ? collector.snapshot() : undefined),
        );
        trials.push(record);
      } finally {
        if (session) {
          try {
            await session.abort();
          } catch {
            // Best-effort abort before shutdown.
          }
          try {
            await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          } catch {
            // Best-effort shutdown.
          }
          try {
            unsub?.();
          } catch {
            // Best-effort unsubscribe.
          }
          try {
            session.dispose();
          } catch {
            // Best-effort dispose.
          }
        } else if (services) {
          try {
            await shutdownLoadedExtensions(services.resourceLoader, provisioned.cwd);
          } catch {
            // Best-effort extension shutdown when setup failed before session creation.
          }
        }
        try {
          await services?.modelRuntime.dispose();
        } catch {
          // Best-effort runtime disposal.
        }
        try {
          await provisioned.cleanup();
        } catch {
          // Best-effort fixture cleanup.
        }
      }
    }
  }

  const summaries = summarizeBenchmarkTrials(trials);
  return { trials, summaries, markdown: formatBenchmarkMarkdown(summaries) };
}

export function formatBenchmarkMarkdown(summaries: readonly BenchmarkSummary[]): string {
  const header = [
    "| Variant | Cache | n | Pass | Wall med (ms) | Wall p95 (ms) | Cost/pass | Turns | Outer / Nested | Result B | Retries | Cache hit |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  const rows = summaries.map((s) => {
    const passPct = `${Math.round(s.passRate * 100)}% (${s.passedCount}/${s.sampleSize})`;
    const med = s.wallTimeMedianMs !== null ? s.wallTimeMedianMs.toFixed(1) : "—";
    const p95 = s.wallTimeP95Ms !== null ? s.wallTimeP95Ms.toFixed(1) : "—";
    const costPerPass = s.costPerSuccess !== null ? `$${s.costPerSuccess.toFixed(4)}` : "—";
    const cache = s.weightedCacheHitRate !== undefined ? `${s.weightedCacheHitRate.toFixed(1)}%` : "unknown";
    return `| ${s.variant} | ${s.cacheCondition} | ${s.sampleSize} | ${passPct} | ${med} | ${p95} | ${costPerPass} | ${s.totalTurns} | ${s.totalOuterTools} / ${s.totalNestedTools} | ${s.totalResultBytes} | ${s.totalRetries} | ${cache} |`;
  });
  return [...header, ...rows].join("\n");
}

const VALID_BENCHMARK_CATEGORIES = new Set<BenchmarkTaskCategory>(
  STANDARD_BENCHMARK_TASKS.map((task) => task.category),
);

export type RunnerCliOptions =
  | {
      readonly live: false;
      readonly trialsPerTask: number;
      readonly outPath?: string | undefined;
    }
  | {
      readonly live: true;
      readonly trialsPerTask: number;
      readonly outPath?: string | undefined;
      readonly provider: string;
      readonly model: string;
      readonly variant: "direct" | "codemode";
      readonly cacheCondition: BenchmarkCacheCondition;
      readonly tasks?: readonly BenchmarkTaskCategory[] | undefined;
      readonly providerExtensions?: readonly string[] | undefined;
    };

export function parseRunnerCliOptions(argv: readonly string[]): RunnerCliOptions {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      live: { type: "boolean" },
      trials: { type: "string" },
      out: { type: "string" },
      provider: { type: "string" },
      model: { type: "string" },
      variant: { type: "string" },
      cache: { type: "string" },
      tasks: { type: "string" },
      extension: { type: "string", multiple: true },
    },
  });

  let trialsPerTask = 1;
  if (values.trials !== undefined) {
    if (!/^\d+$/.test(values.trials.trim())) {
      throw new Error("--trials must be a positive integer");
    }
    trialsPerTask = Number(values.trials.trim());
    if (!Number.isInteger(trialsPerTask) || trialsPerTask < 1) {
      throw new Error("--trials must be a positive integer");
    }
  }

  let outPath: string | undefined;
  if (values.out !== undefined) {
    if (values.out.trim().length === 0) {
      throw new Error("--out requires a non-empty file path");
    }
    outPath = values.out;
  }

  if (values.live !== true) {
    const liveOnlyFlags = (["provider", "model", "variant", "cache", "tasks", "extension"] as const)
      .filter((flag) => values[flag] !== undefined);
    if (liveOnlyFlags.length > 0) {
      throw new Error(`${liveOnlyFlags.map((flag) => `--${flag}`).join(", ")} can only be used with --live`);
    }
    return { live: false, trialsPerTask, outPath };
  }

  const provider = values.provider?.trim() ?? "";
  const model = values.model?.trim() ?? "";
  if (!provider || !model) {
    throw new Error("--live requires --provider <provider> and --model <model>");
  }

  const rawVariant = values.variant ?? "direct";
  if (rawVariant !== "direct" && rawVariant !== "codemode") {
    throw new Error(`--variant must be "direct" or "codemode", got "${rawVariant}"`);
  }

  const rawCache = values.cache ?? "cold";
  if (rawCache !== "cold" && rawCache !== "warm") {
    throw new Error(`--cache must be "cold" or "warm", got "${rawCache}"`);
  }

  let providerExtensions: readonly string[] | undefined;
  if (values.extension !== undefined) {
    const parsedExtensions: string[] = [];
    for (const entry of values.extension) {
      const parts = entry.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length === 0) {
        throw new Error("--extension requires a non-empty extension path");
      }
      parsedExtensions.push(...parts);
    }
    providerExtensions = parsedExtensions;
  }

  let tasks: readonly BenchmarkTaskCategory[] | undefined;
  if (values.tasks !== undefined) {
    const parsedTasks = values.tasks.split(",").map((s) => s.trim()).filter(Boolean);
    if (parsedTasks.length === 0) {
      throw new Error("--tasks requires at least one benchmark task category");
    }
    tasks = parsedTasks.map((item) => {
      if (!VALID_BENCHMARK_CATEGORIES.has(item as BenchmarkTaskCategory)) {
        throw new Error(`Unknown benchmark task category: ${item}`);
      }
      if (LIVE_UNSUPPORTED_BENCHMARK_CATEGORIES.has(item as BenchmarkTaskCategory)) {
        throw new Error(
          `Task category "${item}" is not yet supported in --live mode (live multi-agent swarm settlement is tracked in #42)`,
        );
      }
      return item as BenchmarkTaskCategory;
    });
  }

  return {
    live: true,
    trialsPerTask,
    outPath,
    provider,
    model,
    variant: rawVariant,
    cacheCondition: rawCache,
    tasks,
    providerExtensions,
  };
}

async function main(): Promise<void> {
  const opts = parseRunnerCliOptions(process.argv.slice(2));

  if (opts.live) {
    const result = await runLiveBenchmarkSuite({
      provider: opts.provider,
      model: opts.model,
      variant: opts.variant,
      cacheCondition: opts.cacheCondition,
      trialsPerTask: opts.trialsPerTask,
      tasks: opts.tasks,
      providerExtensions: opts.providerExtensions,
    });
    if (opts.outPath) {
      await writeFile(opts.outPath, `${formatBenchmarkJsonl(result.trials)}\n`);
    }
    console.log(result.markdown);
    return;
  }

  const result = await runOfflineBenchmarkSuite({ trialsPerTask: opts.trialsPerTask });
  if (opts.outPath) {
    await writeFile(opts.outPath, `${formatBenchmarkJsonl(result.trials)}\n`);
  }
  console.log(result.markdown);
}

const isDirectEntry = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
