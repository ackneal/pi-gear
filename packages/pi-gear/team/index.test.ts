import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession, ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { init, type Runtime } from "pi-rostrix";
import { builtinAgentDefinitions } from "../agents/definitions.ts";
import { parseExtensionConfig } from "../config/index.ts";
import type { ExtensionConfig } from "../config/types.ts";
import { resolveSubagentExtensionOptions, setupSubagents } from "./index.ts";
import { createGearWorkflow } from "./workflows.ts";

function createHarness(context?: Pick<ExtensionContext, "cwd" | "model" | "modelRegistry">, config?: ExtensionConfig) {
  const tools = new Map<string, {
    name: string;
    label: string;
    description: string;
    executionMode?: string;
    execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<{
      content: Array<{ type: string; text: string }>;
      details: unknown;
    }>;
  }>();
  const handlers = new Map<string, Array<(event: unknown, ctx?: ExtensionContext) => unknown>>();

  const pi = {
    registerTool(tool: typeof tools extends Map<string, infer T> ? T : never) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    on(event: string, fn: (event: unknown, ctx?: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    sendMessage() {},
  } as unknown as ExtensionAPI;

  const runtime: Runtime = init(pi, { autoRegisterTaskTools: false, autoRegisterAgentControls: false, autoLoadDefinitions: false });
  for (const def of builtinAgentDefinitions()) runtime.registerAgent(def);

  const services = setupSubagents(pi, undefined, runtime, config);
  const ctx = (context ?? { cwd: process.cwd() }) as ExtensionContext;

  return {
    tools,
    handlers,
    runtime,
    services,
    async execute(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      assert.ok(tool, `Expected tool ${name}`);
      return tool.execute("call-1", params, undefined, undefined, ctx);
    },
    async shutdown() {
      for (const fn of handlers.get("session_shutdown") ?? []) await fn({ type: "session_shutdown" });
      await runtime.dispose();
    },
  };
}

test("setupSubagents registers session-scoped team and board tools and supports workflow & reset", async () => {
  const h = createHarness();
  try {
    assert.deepEqual([...h.tools.keys()].sort(), ["team", "team_board_list", "team_board_post", "team_board_read"]);
    assert.equal(h.tools.get("team")?.executionMode, "sequential");

    const initial = await h.execute("team", { action: "status" });
    const statusData = JSON.parse(initial.content[0]!.text) as { members: Array<{ id: string }>; workflow?: unknown };
    assert.deepEqual(statusData.members.map((m) => m.id), ["coordinator"]);
    assert.equal(statusData.workflow, undefined);

    // Post passive update on board as coordinator and read detail back
    const posted = await h.execute("team_board_post", { summary: "Kickoff", detail: "Full architecture brief" });
    const post = JSON.parse(posted.content[0]!.text) as { sequence: number; author: string; detailRef: string };
    assert.equal(post.author, "coordinator");
    assert.equal(post.sequence, 1);

    const listed = await h.execute("team_board_list", {});
    const posts = JSON.parse(listed.content[0]!.text) as Array<{ summary: string }>;
    assert.deepEqual(posts.map((p) => p.summary), ["Kickoff"]);

    const detail = await h.execute("team_board_read", { ref: post.detailRef });
    assert.equal(detail.content[0]!.text, "Full architecture brief");

    // Start workflow and advance
    const wfStarted = await h.execute("team", { action: "start_workflow", workflow: "research-synthesis", goal: "Compare designs" });
    const wf = JSON.parse(wfStarted.content[0]!.text) as { workflowId: string; currentStage: string };
    assert.equal(wf.workflowId, "research-synthesis");
    assert.equal(wf.currentStage, "investigate");

    const advanced = await h.execute("team", { action: "advance" });
    const adv = JSON.parse(advanced.content[0]!.text) as { advanced: boolean; snapshot: { currentStage: string } };
    assert.equal(adv.advanced, true);
    assert.equal(adv.snapshot.currentStage, "synthesize");

    // Reset clears old board posts and workflow, and board tools seamlessly use the new run
    await h.execute("team", { action: "reset", goal: "Fresh task" });
    const afterResetList = await h.execute("team_board_list", {});
    assert.deepEqual(JSON.parse(afterResetList.content[0]!.text), []);

    // Subsequent session_start (e.g. /new or /resume) resets prior session state
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ type: "session_start" }, { cwd: process.cwd() } as unknown as ExtensionContext);
    await h.execute("team_board_post", { summary: "Session 1 post" });
    for (const fn of h.handlers.get("session_start") ?? []) await fn({ type: "session_start" }, { cwd: process.cwd() } as unknown as ExtensionContext);
    const afterSwitchList = await h.execute("team_board_list", {});
    assert.deepEqual(JSON.parse(afterSwitchList.content[0]!.text), []);
  } finally {
    await h.shutdown();
  }
});

test("fix-verify permits reviewer handoffs in the verify stage", async () => {
  const workflow = createGearWorkflow("fix-verify", { goal: "Verify the fix" });
  const transition = await workflow.advance();

  assert.equal(transition.snapshot.currentStage, "verify");
  assert.doesNotThrow(() => workflow.validateHandoff("coordinator", ["reviewer-independent"]));
  assert.throws(() => workflow.validateHandoff("coordinator", ["researcher"]), /Stage "verify" does not allow handoff/);
});

test("retained teammates resolve parent-only models without sharing child provider changes", async (t) => {
  for (const isolated of [false, true]) {
    await t.test(isolated ? "isolated child provider" : "shared parent runtime", { timeout: 10_000 }, async (t) => {
      const cwd = await mkdtemp(join(tmpdir(), "gear-team-model-"));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      const parentRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
      const modelConfig = {
        baseUrl: "https://parent.invalid", apiKey: "test-key", api: "openai-completions" as const,
        models: [{ id: "custom", name: "Custom", reasoning: false, input: ["text" as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
      };
      const provider = "gear-test-runtime-only";
      const childBaseUrl = "https://child.invalid";
      const childExtension = join(cwd, "child.ts");
      if (isolated) {
        const childConfig = { ...modelConfig, baseUrl: childBaseUrl };
        await writeFile(childExtension, `export default (pi) => pi.registerProvider(${JSON.stringify(provider)}, ${JSON.stringify(childConfig)});`);
      }
      parentRuntime.registerProvider(provider, modelConfig);
      const registry = new ModelRegistry(parentRuntime);
      const model = registry.find(provider, "custom");
      assert.ok(model);
      const config = parseExtensionConfig({ version: 1, filesystem: { rules: [] }, subagents: {
        inheritExtensions: "none",
        ...(isolated ? { extensionPaths: [childExtension] } : {}),
      } });
      const h = createHarness({ cwd, model, modelRegistry: registry }, config);
      const sessions: AgentSession[] = [];
      t.mock.method(AgentSession.prototype, "prompt", async function (this: AgentSession) {
        sessions.push(this);
      });
      let resolve!: () => void;
      const settled = new Promise<void>((done) => { resolve = done; });
      const unsubscribe = h.services.swarm.subscribeTurns(() => {
        const turn = h.services.swarm.getTurnForPost(1, "worker");
        if (turn && turn.run.status !== "running") resolve();
      });

      try {
        await h.execute("team_board_post", { summary: "Use the selected model", assign: ["worker"] });
        await settled;

        const turn = h.services.swarm.getTurnForPost(1, "worker");
        assert.equal(turn?.run.status, "success", turn?.run.error ?? "Expected a successful teammate turn");
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0]?.model?.id, model.id);
        assert.equal(sessions[0]?.model?.provider, provider);
        assert.equal(sessions[0]?.model?.baseUrl, isolated ? childBaseUrl : model.baseUrl);
        assert.equal(sessions[0]?.modelRuntime === parentRuntime, !isolated);
      } finally {
        unsubscribe();
        await h.shutdown();
      }
      assert.equal(registry.find(provider, model.id)?.baseUrl, modelConfig.baseUrl);
    });
  }
});

test("retained teammates still open cleanly when ExtensionContext omits modelRegistry", { timeout: 10_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "gear-team-no-registry-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const config = parseExtensionConfig({ version: 1, filesystem: { rules: [] }, subagents: { inheritExtensions: "none" } });
  const h = createHarness({ cwd } as Pick<ExtensionContext, "cwd" | "model" | "modelRegistry">, config);
  let prompted = 0;
  t.mock.method(AgentSession.prototype, "prompt", async () => { prompted++; });
  let resolve!: () => void;
  const settled = new Promise<void>((done) => { resolve = done; });
  const unsubscribe = h.services.swarm.subscribeTurns(() => {
    const turn = h.services.swarm.getTurnForPost(1, "worker");
    if (turn && turn.run.status !== "running") resolve();
  });

  try {
    await h.execute("team_board_post", { summary: "Run without registry", assign: ["worker"] });
    await settled;

    const turn = h.services.swarm.getTurnForPost(1, "worker");
    assert.equal(turn?.run.status, "success", turn?.run.error ?? "Expected teammate turn to succeed without modelRegistry");
    assert.equal(prompted, 1);
  } finally {
    unsubscribe();
    await h.shutdown();
  }
});

test("all three builtin teammates inherit user skills and resolve extension options cleanly", () => {
  const definitions = builtinAgentDefinitions();
  assert.deepEqual(definitions.map((d) => d.id), ["gear:worker", "gear:researcher", "gear:reviewer"]);
  for (const def of definitions) {
    assert.deepEqual(def.skills, { inherit: "user" }, `${def.id} should inherit user skills`);
  }

  const stubPi = { registerTool() {}, registerCommand() {}, on() { return () => {}; } } as unknown as ExtensionAPI;
  const runtime = init(stubPi, { autoRegisterTaskTools: false, autoRegisterAgentControls: false, autoLoadDefinitions: false });
  try {
    for (const def of definitions) runtime.registerAgent(def);
    const resolved = runtime.resolveAgent("gear:worker");
    const extOpts = resolveSubagentExtensionOptions(resolved, { subagents: { inheritExtensions: "none" } }, []);
    assert.equal(extOpts.agent.extensions?.inherit, "none");
    assert.equal(extOpts.additionalExtensionPaths, undefined);
  } finally {
    void runtime.dispose();
  }
});

test("gear:member-turn entry renderer returns undefined for settled/malformed entries and degrades unsettled anchors", async () => {
  const entryRenderers = new Map<string, (entry: { data?: unknown }, options: { expanded: boolean }, theme: unknown) => unknown>();
  const handlers = new Map<string, Array<(event: unknown, ctx?: ExtensionContext) => unknown>>();
  const pi = {
    registerTool() {},
    registerCommand() {},
    registerEntryRenderer(type: string, fn: (entry: { data?: unknown }, options: { expanded: boolean }, theme: unknown) => unknown) {
      entryRenderers.set(type, fn);
    },
    on(event: string, fn: (event: unknown, ctx?: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    sendMessage() {},
  } as unknown as ExtensionAPI;

  const runtime: Runtime = init(pi, { autoRegisterTaskTools: false, autoRegisterAgentControls: false, autoLoadDefinitions: false });
  setupSubagents(pi, undefined, runtime);
  try {
    const renderer = entryRenderers.get("gear:member-turn");
    assert.ok(renderer, "Expected gear:member-turn entry renderer");

    const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    assert.equal(renderer({ data: undefined }, { expanded: false }, plainTheme), undefined);
    assert.equal(
      renderer(
        {
          data: {
            kind: "settled",
            runId: "r1",
            anchorId: "t1",
            turn: { turnId: "t1", member: "worker-1", role: "worker", task: "Done", run: { status: "success", startedAt: 1, finishedAt: 2, activities: [] } },
          },
        },
        { expanded: false },
        plainTheme,
      ),
      undefined,
    );

    const anchorComp = renderer(
      {
        data: {
          kind: "anchor",
          runId: "r1",
          anchorId: "t-orphan",
          turn: { turnId: "t-orphan", member: "worker-1", role: "worker", task: "Crashed turn", run: { status: "running", startedAt: 1, activities: [] } },
        },
      },
      { expanded: false },
      plainTheme,
    ) as { render(width: number): string[] } | undefined;
    assert.ok(anchorComp);
    const renderedAnchor = anchorComp.render(100);
    assert.match(renderedAnchor.join("\n").trim(), /^\? worker-1 · Crashed turn\s+unknown/);
    assert.doesNotMatch(renderedAnchor[0]!, /└─ /);
  } finally {
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({ type: "session_shutdown" });
    await runtime.dispose();
  }
});
