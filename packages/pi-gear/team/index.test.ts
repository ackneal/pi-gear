import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { init, type Runtime } from "pi-rostrix";
import { builtinAgentDefinitions } from "../agents/definitions.ts";
import { resolveSubagentExtensionOptions, setupSubagents, TEAM_TOOLS } from "./index.ts";

function createHarness() {
  const tools = new Map<string, {
    name: string;
    label: string;
    description: string;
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

  const services = setupSubagents(pi, undefined, runtime);
  const ctx = { cwd: process.cwd(), modelRegistry: undefined } as unknown as ExtensionContext;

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
    assert.deepEqual([...h.tools.keys()].sort(), [...TEAM_TOOLS].sort());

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
