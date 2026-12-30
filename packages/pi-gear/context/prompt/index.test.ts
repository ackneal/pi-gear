import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type BeforeAgentStartEvent,
  type BeforeAgentStartEventResult,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  applyGearPromptSection,
  buildGearPromptSection,
  GEAR_PROMPT_SECTION,
  setupPromptComposer,
} from "./index.ts";

const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
const {
  buildSystemPrompt,
  buildSystemPromptSections,
  buildSystemPromptState,
  diffSystemPromptSections,
  normalizeBuildSystemPromptOptions,
} = await import(new URL("./core/system-prompt.js", sdk).href);

test("buildGearPromptSection composes only selected pi-gear capability sections in Plan-before-Team order", () => {
  const cases: Array<{
    name: string;
    tools: string[] | undefined;
    plan: boolean;
    team: boolean;
  }> = [
    { name: "undefined", tools: undefined, plan: false, team: false },
    { name: "none", tools: [], plan: false, team: false },
    { name: "task_state", tools: ["task_state"], plan: true, team: false },
    { name: "team", tools: ["team"], plan: false, team: true },
    { name: "team_board_post only (child teammate)", tools: ["team_board_post"], plan: false, team: false },
    { name: "both team and plan", tools: ["team", "task_state"], plan: true, team: true },
    { name: "unrelated tool", tools: ["bash"], plan: false, team: false },
  ];

  for (const current of cases) {
    const section = buildGearPromptSection(current.tools);
    if (!current.plan && !current.team) {
      assert.equal(section, undefined, current.name);
      continue;
    }

    assert.ok(section, current.name);
    assert.equal(section.includes("Plan:\n"), current.plan, current.name);
    assert.equal(section.includes("Team:\n"), current.team, current.name);
    assert.doesNotMatch(section, /<task_state_snapshot>/, current.name);
    assert.doesNotMatch(section, /Working memory:/, current.name);
    if (current.plan && current.team) {
      assert.ok(section.indexOf("Plan:\n") < section.indexOf("Team:\n"), current.name);
    }
  }
});

test("setupPromptComposer mutates only sections.pi_gear_context and never returns a forced systemPrompt", () => {
  let handler: ((event: BeforeAgentStartEvent) => BeforeAgentStartEventResult | void) | undefined;
  const pi = {
    on(event: string, fn: typeof handler) {
      if (event === "before_agent_start") handler = fn;
    },
  } as unknown as ExtensionAPI;

  setupPromptComposer(pi);
  assert.ok(handler);

  const options = normalizeBuildSystemPromptOptions({
    cwd: "/workspace",
    customPrompt: "Custom SYSTEM.md",
    appendSystemPrompt: "User appended instruction",
    contextFiles: [{ path: "/workspace/AGENTS.md", content: "Project rules" }],
    selectedTools: ["task_state"],
    sections: { other_extension: "keep me" },
  });

  const result = handler({
    type: "before_agent_start",
    prompt: "hello",
    systemPrompt: buildSystemPrompt(options),
    systemPromptOptions: options,
  } as BeforeAgentStartEvent);

  assert.equal(result, undefined);
  assert.equal(options.forceSystemPrompt, undefined);
  assert.equal(options.sections.other_extension, "keep me");
  assert.match(options.sections[GEAR_PROMPT_SECTION] ?? "", /^Plan:\nUse task_state/);

  const state = buildSystemPromptState(options);
  assert.equal(state.content, "");
  assert.ok(state.sections);
  assert.equal(state.sections.preamble, "Custom SYSTEM.md");
  assert.equal(state.sections.addendum, "<addendum>\nUser appended instruction\n</addendum>");
  assert.match(state.sections.project_context ?? "", /Project rules/);
  assert.equal(state.sections.other_extension, "<other_extension>\nkeep me\n</other_extension>");
  assert.match(
    state.sections[GEAR_PROMPT_SECTION] ?? "",
    /^<pi_gear_context>\nPlan:\nUse task_state[\s\S]*<\/pi_gear_context>$/,
  );
});

test("native section diff emits no delta on stable turns and section-only patches on capability changes", () => {
  const makeOptions = (selectedTools: string[]) => {
    const options = normalizeBuildSystemPromptOptions({
      cwd: "/workspace",
      selectedTools,
      sections: { other_extension: "stable" },
    });
    applyGearPromptSection(options);
    return options;
  };

  const turn1 = buildSystemPromptSections(makeOptions(["read"]));
  assert.equal(turn1[GEAR_PROMPT_SECTION], undefined);

  const turn2Same = buildSystemPromptSections(makeOptions(["read"]));
  assert.equal(diffSystemPromptSections(turn1, turn2Same), undefined);

  const turn3AddPlan = buildSystemPromptSections(makeOptions(["read", "task_state"]));
  const addPatch = diffSystemPromptSections(turn2Same, turn3AddPlan);
  assert.ok(addPatch);
  assert.deepEqual(Object.keys(addPatch), [GEAR_PROMPT_SECTION]);
  assert.match(addPatch[GEAR_PROMPT_SECTION] ?? "", /Plan:\n/);

  const turn4StablePlan = buildSystemPromptSections(makeOptions(["read", "task_state"]));
  assert.equal(diffSystemPromptSections(turn3AddPlan, turn4StablePlan), undefined);

  const turn5AddTeam = buildSystemPromptSections(makeOptions(["read", "task_state", "team"]));
  const teamPatch = diffSystemPromptSections(turn4StablePlan, turn5AddTeam);
  assert.ok(teamPatch);
  assert.deepEqual(Object.keys(teamPatch), [GEAR_PROMPT_SECTION]);
  assert.match(teamPatch[GEAR_PROMPT_SECTION] ?? "", /Plan:\n[\s\S]*Team:\n/);

  const turn6RemoveGear = buildSystemPromptSections(makeOptions(["read"]));
  const removePatch = diffSystemPromptSections(turn5AddTeam, turn6RemoveGear);
  assert.deepEqual(removePatch, { [GEAR_PROMPT_SECTION]: null });
});

test("applyGearPromptSection preserves explicit external forceSystemPrompt overrides without transcript section churn", () => {
  const options = normalizeBuildSystemPromptOptions({
    cwd: "/workspace",
    forceSystemPrompt: "Explicit external override",
    selectedTools: ["task_state", "team"],
    sections: { other_extension: "keep" },
  });

  applyGearPromptSection(options);

  assert.equal(options.forceSystemPrompt, "Explicit external override");
  assert.match(options.sections[GEAR_PROMPT_SECTION] ?? "", /Plan:\n[\s\S]*Team:\n/);
  assert.equal(options.sections.other_extension, "keep");
  assert.deepEqual(buildSystemPromptState(options), {
    content: "Explicit external override",
  });
});

test("plan guidance is concise and completion-oriented", () => {
  const section = buildGearPromptSection(["task_state"]);
  assert.equal(
    section,
    "Plan:\nUse task_state for multi-step tasks that require tracking progress. Mark a step complete only after its doneWhen condition is met. Update the plan only when the remaining steps are no longer valid.",
  );
});

test("team guidance defines coordinator role, teammate permissions, user skills, and workflows", () => {
  const section = buildGearPromptSection(["team", "team_board_post"]);
  assert.ok(section);
  assert.match(section, /You are coordinator on the session's shared team board/);
  assert.match(section, /researcher \(read-only workspace, GitHub, and web search\)/);
  assert.match(section, /worker \(read-write implementation and shell commands\)/);
  assert.match(section, /reviewer \(read-only code inspection and verification\)/);
  assert.match(section, /All teammates inherit user skills/);
  assert.match(section, /team\(action: "status"\) to see the active team's configured aliases, roles, and agent IDs/);
  assert.match(section, /team_board_post\(\{ summary, detail\?, assign:[^}]+targetFiles\?, track\?/);
  assert.match(section, /one managed member per post with non-overlapping targetFiles/);
  assert.match(section, /overlapping declared scopes for different members/);
  assert.match(section, /does not restrict file access/);
  assert.match(section, /track: true to create a single-owner Work Item atomically/);
  assert.match(section, /report: "active" \| "blocked" \| "completed"/);
  assert.match(section, /start_workflow/);
  assert.match(section, /implement-review, fix-verify, research-synthesis/);
  assert.match(section, /switching named teams \(reset with team\)/);
  assert.match(section, /end your turn/);
  assert.match(section, /assigning coordinator/);
  assert.match(section, /notifies you if a teammate turn fails or ends without a handoff/);
  assert.match(section, /team_board_read with detailRef/);
});

test("setupPromptComposer integrates with createAgentSession without spurious system prompt churn across turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-gear-prompt-session-"));
  try {
    const model = {
      id: "test-offline-model",
      name: "Test Offline Model",
      api: "openai-completions",
      provider: "openai",
      baseUrl: "http://127.0.0.1:0",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    } as any;

    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        (pi) => {
          pi.registerTool({
            name: "task_state",
            label: "Plan",
            description: "Plan tool",
            parameters: { type: "object", properties: {} } as any,
            execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
          });
          setupPromptComposer(pi);
        },
      ],
    });
    await resourceLoader.reload();

    writeFileSync(
      join(dir, "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: "test-offline-key" } }),
    );

    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      model,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(dir),
    });

    await session.bindExtensions({});

    const observedSystemMessages: Array<Array<Record<string, unknown>>> = [];
    (session.agent as any).streamFunction = (
      _m: unknown,
      context: { systemPrompt?: string; messages: Array<Record<string, unknown>> },
    ) => {
      observedSystemMessages.push(
        context.messages
          .filter((msg) => msg.role === "system")
          .map((msg) => ({ ...msg })),
      );
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "done" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
      const events = [
        { type: "start", partial: message },
        { type: "done", reason: "stop", message },
      ];
      return {
        async *[Symbol.asyncIterator]() {
          for (const ev of events) yield ev;
        },
        result: async () => message,
      };
    };

    await session.prompt("turn 1");
    await session.prompt("turn 2");

    assert.equal(observedSystemMessages.length, 2);
    assert.equal(observedSystemMessages[0]!.length, 1);
    const turn1Sections = observedSystemMessages[0]![0]!.sections as Record<string, string | null> | undefined;
    assert.match(turn1Sections?.[GEAR_PROMPT_SECTION] ?? "", /^<pi_gear_context>\nPlan:/);
    // Unchanged turn 2 must NOT append any additional system prompt patch message
    assert.equal(observedSystemMessages[1]!.length, 1);
    assert.deepEqual(observedSystemMessages[1], observedSystemMessages[0]);

    // Disable task_state and verify Pi emits a section-only removal patch for pi_gear_context
    session.setActiveToolsByName(session.getActiveToolNames().filter((n) => n !== "task_state"));
    await session.prompt("turn 3");
    assert.equal(observedSystemMessages.length, 3);
    assert.equal(observedSystemMessages[2]!.length, 2);
    const patchSections = observedSystemMessages[2]![1]!.sections as Record<string, string | null> | undefined;
    assert.deepEqual(patchSections, { [GEAR_PROMPT_SECTION]: null });
    assert.doesNotMatch(session.systemPrompt, /<pi_gear_context>/);

    session.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setupPromptComposer preserves extension ordering, reload, legacy resume, branch, and compaction behavior", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-gear-prompt-lifecycle-"));
  const agentDir = dir;
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "offline-key" } }));
  const model = {
    id: "offline-prompt-lifecycle",
    name: "Offline Prompt Lifecycle",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "http://127.0.0.1:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  } as const;

  const makeStreamFn = (observed: Array<{ systemPrompt: string; sections: Array<Record<string, string | null> | undefined> }>) =>
    (_m: unknown, context: { systemPrompt?: string; messages: Array<Record<string, unknown>> }) => {
      const sysMsgs = context.messages.filter((msg) => msg.role === "system");
      observed.push({
        systemPrompt: context.systemPrompt ?? "",
        sections: sysMsgs.map((msg) => msg.sections as Record<string, string | null> | undefined),
      });
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ack" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: message };
          yield { type: "done", reason: "stop", message };
        },
        result: async () => message,
      };
    };

  const makeResourceLoader = async (gearFirst: boolean) => {
    const otherExt = (pi: ExtensionAPI) => {
      pi.on("before_agent_start", (event) => {
        event.systemPromptOptions.sections.other_extension = "Other extension guidance.";
      });
    };
    const gearExt = (pi: ExtensionAPI) => {
      pi.registerTool({
        name: "task_state",
        label: "Plan",
        description: "Manage task plan",
        parameters: { type: "object", properties: {} } as any,
        async execute() {
          return { content: [{ type: "text", text: "ok" }], details: {} };
        },
      });
      setupPromptComposer(pi);
    };
    const loader = new DefaultResourceLoader({
      cwd: dir,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: gearFirst ? [gearExt, otherExt] : [otherExt, gearExt],
    });
    await loader.reload();
    return loader;
  };

  try {
    // 1. Extension ordering (both before and after) preserves both pi_gear_context and other_extension
    for (const gearFirst of [true, false]) {
      const observed: Array<{ systemPrompt: string; sections: Array<Record<string, string | null> | undefined> }> = [];
      const { session } = await createAgentSession({
        cwd: dir,
        agentDir,
        model: model as any,
        sessionManager: SessionManager.inMemory(),
        settingsManager: SettingsManager.inMemory(),
        resourceLoader: await makeResourceLoader(gearFirst),
      });
      await session.bindExtensions({});
      (session.agent as any).streamFunction = makeStreamFn(observed);

      await session.prompt("check ordering");
      await session.prompt("check stable repeat");

      assert.equal(observed.length, 2);
      assert.equal(observed[0]!.sections.length, 1);
      assert.match(observed[0]!.sections[0]?.[GEAR_PROMPT_SECTION] ?? "", /^<pi_gear_context>\nPlan:/);
      assert.match(observed[0]!.sections[0]?.other_extension ?? "", /Other extension guidance/);
      assert.equal(observed[1]!.sections.length, 1, `gearFirst=${gearFirst}: repeat turn must not emit extra prompt patch`);
      session.dispose();
    }

    // 2. Reload, branch, compaction, and resume (including a legacy transcript entry containing a prior Gear block)
    const sessionManager = SessionManager.inMemory();
    const observed: Array<{ systemPrompt: string; sections: Array<Record<string, string | null> | undefined> }> = [];
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir,
      model: model as any,
      sessionManager,
      settingsManager: SettingsManager.inMemory(),
      resourceLoader: await makeResourceLoader(true),
    });
    await session.bindExtensions({});
    (session.agent as any).streamFunction = makeStreamFn(observed);

    await session.prompt("turn A");
    const leafAfterA = sessionManager.getLeafId();
    assert.ok(leafAfterA);

    // Reload extension resources and disable task_state on Turn B so navigateTree(leafAfterA) actually crosses a prompt-section boundary
    await session.reload();
    session.setActiveToolsByName(session.getActiveToolNames().filter((n) => n !== "task_state"));
    await session.prompt("turn B after reload without task_state");
    assert.equal(observed.length, 2);
    assert.equal(observed[1]!.sections.length, 2);
    assert.deepEqual(observed[1]!.sections[1], { [GEAR_PROMPT_SECTION]: null });

    // Navigate back to leafAfterA using Pi's real navigateTree() (which restores tools & rebuilds messages)
    const navResult = await session.navigateTree(leafAfterA, { summarize: false });
    assert.equal(navResult.cancelled, false);
    session.setActiveToolsByName(session.getActiveToolNames().filter((n) => n !== "task_state"));
    await session.prompt("turn C on navigated branch without task_state");
    assert.equal(observed.length, 3);
    assert.equal(observed[2]!.sections.length, 2);
    assert.deepEqual(observed[2]!.sections[1], { [GEAR_PROMPT_SECTION]: null });
    assert.match(observed[2]!.sections[0]?.other_extension ?? "", /Other extension guidance/);

    // Append compaction entry and refresh session context so Pi rebuilds messages from the compacted branch
    sessionManager.appendCompaction("Compacted summary", leafAfterA, 120);
    session.refreshContext();
    session.setActiveToolsByName([...session.getActiveToolNames(), "task_state"]);
    await session.prompt("turn D after compaction");
    assert.equal(observed.length, 4);
    const turnDSections = observed[3]!.sections.reduce<Record<string, string | null>>(
      (acc, patch) => ({ ...acc, ...(patch ?? {}) }),
      {},
    );
    assert.match(turnDSections[GEAR_PROMPT_SECTION] ?? "", /^<pi_gear_context>\nPlan:/);
    assert.match(turnDSections.other_extension ?? "", /Other extension guidance/);
    session.dispose();

    // Resume a separate legacy transcript containing an unstructured forced system prompt (no `sections` object)
    const legacyManager = SessionManager.inMemory();
    legacyManager.appendMessage({
      role: "system",
      content: "Legacy Pi system prompt\n\nPlan:\nUse task_state for tracking.",
      timestamp: Date.now() - 2000,
    } as any);
    legacyManager.appendMessage({
      role: "user",
      content: "earlier legacy question",
      timestamp: Date.now() - 1000,
    });
    const resumedObserved: Array<{ systemPrompt: string; sections: Array<Record<string, string | null> | undefined> }> = [];
    const { session: resumed } = await createAgentSession({
      cwd: dir,
      agentDir,
      model: model as any,
      sessionManager: legacyManager,
      settingsManager: SettingsManager.inMemory(),
      resourceLoader: await makeResourceLoader(true),
    });
    await resumed.bindExtensions({});
    (resumed.agent as any).streamFunction = makeStreamFn(resumedObserved);
    await resumed.prompt("turn E after legacy resume");
    assert.equal(resumedObserved.length, 1);
    const resumedSections = resumedObserved[0]!.sections.reduce<Record<string, string | null>>(
      (acc, patch) => ({ ...acc, ...(patch ?? {}) }),
      {},
    );
    assert.match(resumedSections[GEAR_PROMPT_SECTION] ?? "", /^<pi_gear_context>\nPlan:/);
    assert.match(resumedSections.other_extension ?? "", /Other extension guidance/);
    resumed.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
