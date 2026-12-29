import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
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

type ScriptedTurn =
  | {
      readonly kind: "toolCalls";
      readonly calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }>;
      readonly usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly cost: number };
    }
  | {
      readonly kind: "text";
      readonly text: string;
      readonly usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly cost: number };
    };

function makeScriptedStreamFn(
  turns: readonly ScriptedTurn[],
  onRequest?: (context: { systemPrompt?: string; messages: Array<Record<string, unknown>> }) => void,
) {
  let index = 0;
  return (_model: unknown, context: { systemPrompt?: string; messages: Array<Record<string, unknown>> }) => {
    onRequest?.(context);
    const turn = turns[index++] ?? {
      kind: "text" as const,
      text: "done",
      usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.0002 },
    };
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
        input: turn.usage.input,
        output: turn.usage.output,
        cacheRead: turn.usage.cacheRead,
        cacheWrite: turn.usage.cacheWrite,
        totalTokens: turn.usage.input + turn.usage.output + turn.usage.cacheRead + turn.usage.cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: turn.usage.cost },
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
  readonly prompts: readonly string[];
  readonly turns: readonly ScriptedTurn[];
  readonly codemodeEnabled?: boolean;
  readonly onRequest?: (context: { systemPrompt?: string; messages: Array<Record<string, unknown>> }) => void;
}): Promise<{
  readonly observer: SessionMetricsObserver;
  readonly finalText: string;
}> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gear-bench-agent-"));
  const observer = new SessionMetricsObserver({ cacheSupported: true });
  let finalText = "";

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
      for (const prompt of options.prompts) {
        await session.prompt(prompt);
      }
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      unsub();
      session.dispose();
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
            const observedHeads = new Set<string>();
            let sawGearSection = false;
            let turnStamp = 0;
            const warmHit = variant === "prompt-sections" && cacheCondition === "warm";
            const { observer } = await runOfflinePiSession({
              cwd: provisioned.cwd,
              tools: ["read", "edit", "write", "task_state"],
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
                const head = context.messages.find((m) => m.role === "system");
                if (head) {
                  observedHeads.add(JSON.stringify({ content: head.content ?? "", sections: head.sections ?? null }));
                  const sections = head.sections as Record<string, unknown> | undefined;
                  if (typeof sections?.[GEAR_PROMPT_SECTION] === "string" && sections[GEAR_PROMPT_SECTION].includes("Plan:")) {
                    sawGearSection = true;
                  }
                }
              },
              turns: [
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
                  usage: { input: warmHit ? 200 : 1200, output: 40, cacheRead: warmHit ? 1000 : 0, cacheWrite: warmHit ? 0 : 1200, cost: warmHit ? 0.001 : 0.006 },
                },
                {
                  kind: "text",
                  text: "config updated",
                  usage: { input: warmHit ? 150 : 1250, output: 20, cacheRead: warmHit ? 1100 : 0, cacheWrite: 0, cost: warmHit ? 0.0008 : 0.004 },
                },
                {
                  kind: "toolCalls",
                  calls: [{
                    id: "write-rep",
                    name: "write",
                    arguments: { path: "report.json", content: '{"status":"ok","steps":2}\n' },
                  }],
                  usage: { input: warmHit ? 180 : 1300, output: 30, cacheRead: warmHit ? 1120 : 0, cacheWrite: 0, cost: warmHit ? 0.0009 : 0.0045 },
                },
                {
                  kind: "text",
                  text: "report written",
                  usage: { input: warmHit ? 120 : 1350, output: 15, cacheRead: warmHit ? 1230 : 0, cacheWrite: 0, cost: warmHit ? 0.0007 : 0.0048 },
                },
              ],
            });
            if (trialIndex === 0 && cacheCondition === "warm") {
              if (variant === "prompt-forced") forcedHeadVariants = observedHeads.size;
              else {
                sectionsHeadVariants = observedHeads.size;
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
        const swarm = new SessionSwarm({
          metrics: collector,
          cwd: () => parallelTask.cwd,
          async openMember(member, _role, run: TeamRun, _signal, onEvent): Promise<RetainedMemberSession> {
            return {
              async prompt() {
                clock = Math.max(clock, member === "worker-alpha" ? 20 : 40);
                onEvent?.({ type: "agent_start" } as AgentSessionEvent);
                onEvent?.({ type: "turn_start" } as AgentSessionEvent);
                clock += 10;
                onEvent?.({
                  type: "tool_execution_start",
                  toolCallId: `${member}-r1`,
                  toolName: "read",
                  args: { path: member === "worker-alpha" ? "alpha.md" : "beta.md" },
                } as AgentSessionEvent);
                clock += 20;
                const marker = member === "worker-alpha" ? "ALPHA_TOKEN_42" : "BETA_TOKEN_99";
                collectedMarkers.push(marker);
                onEvent?.({
                  type: "tool_execution_end",
                  toolCallId: `${member}-r1`,
                  toolName: "read",
                  isError: false,
                  durationMs: 20,
                  result: { content: [{ type: "text", text: marker }] },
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
                run.post(member, { summary: `${member} inspected`, detail: marker, assign: ["coordinator"] });
              },
              async abort() {},
              async close() {},
            };
          },
        });

        try {
          swarm.currentRun().post("coordinator", { summary: "Inspect alpha", detail: "Read alpha.md", assign: ["worker-alpha"], track: true });
          swarm.currentRun().post("coordinator", { summary: "Inspect beta", detail: "Read beta.md", assign: ["worker-beta"], track: true });
          for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
          clock = Math.max(clock, 120);
          collector.main().onTurnEnd(false, clock);
          collector.main().onAgentEnd(clock);
          parallelTask.setFinalAnswer(collectedMarkers.join(" "));
          return collector.snapshot(clock);
        } finally {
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

function applyPendingExtensionProviders(
  extRuntime: ReturnType<DefaultResourceLoader["getExtensions"]>["runtime"],
  modelRuntime: ModelRuntime,
): boolean {
  const hasPending =
    extRuntime.pendingProviderRegistrations.length > 0
    || extRuntime.pendingNativeProviderRegistrations.length > 0
    || extRuntime.pendingVirtualModelRegistrations.length > 0;

  for (const { name, config } of extRuntime.pendingProviderRegistrations) {
    modelRuntime.registerProvider(name, config);
  }
  extRuntime.pendingProviderRegistrations = [];

  for (const { provider } of extRuntime.pendingNativeProviderRegistrations) {
    modelRuntime.registerNativeProvider(provider);
  }
  extRuntime.pendingNativeProviderRegistrations = [];

  for (const { definition } of extRuntime.pendingVirtualModelRegistrations) {
    modelRuntime.registerVirtualModel(definition);
  }
  extRuntime.pendingVirtualModelRegistrations = [];

  return hasPending;
}

/**
 * Opt-in live benchmark runner against any configured Pi provider/model (or custom provider
 * extensions passed explicitly via `providerExtensions` / `--extension`). Never invoked during
 * offline CI.
 */
export async function runLiveBenchmarkSuite(
  options: LiveBenchmarkOptions,
): Promise<{ readonly trials: readonly BenchmarkTrialRecord[]; readonly summaries: readonly BenchmarkSummary[]; readonly markdown: string }> {
  const agentDir = options.agentDir ?? getAgentDir();
  const repoRevision = options.repoRevision ?? detectRepoRevision(process.cwd());
  const tasks: readonly BenchmarkTaskCategory[] = options.tasks ?? [
    "locate-unfamiliar-code",
    "edit-multiple-files",
    "fix-failing-test",
    "review-repository",
  ];
  const trialsPerTask = Math.max(1, options.trialsPerTask ?? 1);
  const thinkingLevel = options.thinkingLevel ?? "medium";
  const hasProviderExtensions = Boolean(options.providerExtensions && options.providerExtensions.length > 0);

  const trials: BenchmarkTrialRecord[] = [];
  for (const category of tasks) {
    for (let trialIndex = 0; trialIndex < trialsPerTask; trialIndex++) {
      const provisioned = await provisionBenchmarkFixture(category);
      const collector = new SessionMetricsCollector();
      const useCodemode = options.variant === "codemode";
      let modelRuntime: ModelRuntime | undefined;
      let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
      let unsub: (() => void) | undefined;

      try {
        modelRuntime = await ModelRuntime.create({
          authPath: join(agentDir, "auth.json"),
          modelsPath: join(agentDir, "models.json"),
        });
        const resolveConfiguredModel = () =>
          modelRuntime!.getModel(options.provider, options.model)
          ?? modelRuntime!.getPhysicalModel(options.provider, options.model);

        const settingsManager = SettingsManager.inMemory(
          useCodemode ? { codemode: { mode: "on", inlineBudget: 0 } } : {},
        );
        const resourceLoader = new DefaultResourceLoader({
          cwd: provisioned.cwd,
          agentDir,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          ...(hasProviderExtensions
            ? { additionalExtensionPaths: [...options.providerExtensions!] }
            : {}),
          extensionFactories: [
            ...(useCodemode ? [createCodemodeExtension({ mode: "on", inlineBudget: 0 })] : []),
            (pi) => setupExtension(pi, { child: false, metrics: collector }),
          ],
          settingsManager,
        });
        await resourceLoader.reload();

        const extRuntime = resourceLoader.getExtensions().runtime;
        const flushedProviders = applyPendingExtensionProviders(extRuntime, modelRuntime);
        if (flushedProviders) {
          await modelRuntime.refresh({ allowNetwork: false });
        }

        let resolvedModel = resolveConfiguredModel();
        if (!resolvedModel && flushedProviders) {
          await modelRuntime.refresh({ providers: [options.provider], allowNetwork: true });
          resolvedModel = resolveConfiguredModel();
        }
        if (!resolvedModel) {
          throw new Error(
            hasProviderExtensions
              ? `Model ${options.provider}/${options.model} not found in Pi ModelRuntime (${agentDir}) after loading extensions`
              : `Model ${options.provider}/${options.model} not found in Pi ModelRuntime (${agentDir}); pass --extension <path> for extension-registered providers`,
          );
        }

        const created = await createAgentSession({
          cwd: provisioned.cwd,
          agentDir,
          modelRuntime,
          model: resolvedModel,
          thinkingLevel,
          sessionManager: SessionManager.inMemory(),
          settingsManager,
          resourceLoader,
          ...(useCodemode ? { tools: ["+codemode"] } : {}),
        });
        session = created.session;

        let finalText = "";
        unsub = session.subscribe((ev) => {
          observeRetryEvent(collector.main(), ev);
          if (ev.type === "message_end" && ev.message.role === "assistant") {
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
        if (options.cacheCondition === "warm") {
          await session.prompt("Acknowledge workspace readiness briefly without modifying files.");
          // Reset metrics and answer after warmup so cold warmup cost/turns do not pollute warm trial metrics.
          collector.reset();
          finalText = "";
        }

        const env: BenchmarkEnvironmentSpec = {
          repoRevision,
          variant: options.variant,
          model: resolvedModel.id,
          provider: resolvedModel.provider,
          thinkingLevel,
          activeTools: session.getActiveToolNames(),
          sandboxPolicy: "gear-config",
          cacheCondition: options.cacheCondition,
        };

        const activeSession = session;
        const record = await runBenchmarkTrial(
          provisioned.fixture,
          trialIndex,
          env,
          async (fixture) => {
            await activeSession.prompt(fixture.prompt);
            provisioned.setFinalAnswer(finalText);
            return collector.snapshot();
          },
          () => collector.snapshot(),
        );
        trials.push(record);
      } finally {
        if (session) {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        }
        unsub?.();
        session?.dispose();
        await modelRuntime?.dispose();
        await provisioned.cleanup();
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

function parseCliArgs(argv: readonly string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const VALID_BENCHMARK_CATEGORIES = new Set<BenchmarkTaskCategory>([
  "locate-unfamiliar-code",
  "edit-multiple-files",
  "fix-failing-test",
  "review-repository",
  "parallel-team-work",
  "long-session",
]);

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
  const args = parseCliArgs(argv);

  let trialsPerTask = 1;
  if (args.trials !== undefined) {
    if (typeof args.trials !== "string" || !/^\d+$/.test(args.trials.trim())) {
      throw new Error("--trials must be a positive integer");
    }
    trialsPerTask = Number(args.trials.trim());
    if (!Number.isInteger(trialsPerTask) || trialsPerTask < 1) {
      throw new Error("--trials must be a positive integer");
    }
  }

  let outPath: string | undefined;
  if (args.out !== undefined) {
    if (typeof args.out !== "string" || args.out.trim().length === 0) {
      throw new Error("--out requires a non-empty file path");
    }
    outPath = args.out;
  }

  if (args.live !== true) {
    return { live: false, trialsPerTask, outPath };
  }

  const provider = typeof args.provider === "string" ? args.provider.trim() : "";
  const model = typeof args.model === "string" ? args.model.trim() : "";
  if (!provider || !model) {
    throw new Error("--live requires --provider <provider> and --model <model>");
  }

  const rawVariant = args.variant === undefined ? "direct" : String(args.variant);
  if (rawVariant !== "direct" && rawVariant !== "codemode") {
    throw new Error(`--variant must be "direct" or "codemode", got "${rawVariant}"`);
  }

  const rawCache = args.cache === undefined ? "cold" : String(args.cache);
  if (rawCache !== "cold" && rawCache !== "warm") {
    throw new Error(`--cache must be "cold" or "warm", got "${rawCache}"`);
  }

  let providerExtensions: readonly string[] | undefined;
  if (args.extension !== undefined) {
    if (typeof args.extension !== "string") {
      throw new Error("--extension requires a non-empty extension path");
    }
    const parsedExtensions = args.extension.split(",").map((s) => s.trim()).filter(Boolean);
    if (parsedExtensions.length === 0) {
      throw new Error("--extension requires a non-empty extension path");
    }
    providerExtensions = parsedExtensions;
  }

  let tasks: readonly BenchmarkTaskCategory[] | undefined;
  if (args.tasks !== undefined) {
    if (typeof args.tasks !== "string") {
      throw new Error("--tasks requires at least one benchmark task category");
    }
    const parsedTasks = args.tasks.split(",").map((s) => s.trim()).filter(Boolean);
    if (parsedTasks.length === 0) {
      throw new Error("--tasks requires at least one benchmark task category");
    }
    tasks = parsedTasks.map((item) => {
      if (!VALID_BENCHMARK_CATEGORIES.has(item as BenchmarkTaskCategory)) {
        throw new Error(`Unknown benchmark task category: ${item}`);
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
