import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { AccessPolicy } from "../config/index.ts";
import { setupFilesystemGuard } from "./filesystem/guard.ts";
import { FilesystemAccess } from "./filesystem/access.ts";
import { setupRequestCommand } from "./request-command.ts";
import { setupTaskState } from "../context/state/index.ts";
import { createTeamBoardTools } from "../team/board-tools.ts";
import { registerWorkspaceTools } from "../workspace/tools.ts";
import { attachSessionMetrics, SessionMetricsObserver } from "../ui/monitor/metrics.ts";
import { createToolStatsTracker, type SessionEntryLike } from "../ui/monitor/state.ts";
import { TeamRun } from "pi-rostrix";

const TEST_MODEL = {
  id: "offline-test-model",
  name: "Offline Test Model",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "http://127.0.0.1:0",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
} as const;

type ScriptedAssistantTurn =
  | { readonly kind: "toolCall"; readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }
  | { readonly kind: "text"; readonly text: string };

function makeOfflineStreamFn(turns: readonly ScriptedAssistantTurn[]) {
  let index = 0;
  return () => {
    const turn = turns[index++] ?? { kind: "text", text: "done" };
    const message = turn.kind === "toolCall"
      ? {
          role: "assistant" as const,
          content: [{ type: "toolCall" as const, id: turn.id, name: turn.name, arguments: turn.arguments }],
          api: TEST_MODEL.api,
          provider: TEST_MODEL.provider,
          model: TEST_MODEL.id,
          usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, totalTokens: 170, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse" as const,
          timestamp: Date.now(),
        }
      : {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: turn.text }],
          api: TEST_MODEL.api,
          provider: TEST_MODEL.provider,
          model: TEST_MODEL.id,
          usage: { input: 120, output: 10, cacheRead: 100, cacheWrite: 0, totalTokens: 230, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop" as const,
          timestamp: Date.now(),
        };

    const events = [
      { type: "start", partial: message },
      { type: "done", reason: message.stopReason, message },
    ];
    return {
      async *[Symbol.asyncIterator]() {
        for (const ev of events) yield ev;
      },
      async result() {
        return message;
      },
    };
  };
}

function defaultPolicy(): AccessPolicy {
  return {
    filesystem: {
      externalRead: "ask",
      externalWrite: "ask",
      rules: [
        { path: "**/secret.txt", access: "deny" },
        { path: "readonly.txt", access: "read-only" },
      ],
    },
    sandbox: {
      enabled: false,
      network: {
        mode: "strict",
        rules: [],
        strictAllowlist: true,
      },
    },
  };
}

async function runOfflineSession(options: {
  readonly cwd: string;
  readonly agentDir: string;
  readonly turns: readonly ScriptedAssistantTurn[];
  readonly extensionFactories: readonly ExtensionFactory[];
  readonly tools?: string[];
  readonly uiConfirm?: () => Promise<boolean>;
}) {
  const settingsManager = SettingsManager.inMemory({
    codemode: { mode: "on", inlineBudget: 0 },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [...options.extensionFactories],
    settingsManager,
  });
  await resourceLoader.reload();

  await writeFile(
    join(options.agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-test-key" } }),
  );

  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    model: TEST_MODEL as any,
    sessionManager: SessionManager.inMemory(),
    settingsManager,
    resourceLoader,
    tools: options.tools ?? ["read", "write", "edit", "codemode"],
  });

  const events: AgentSessionEvent[] = [];
  const unsubscribe = session.subscribe((ev) => {
    events.push(ev);
  });
  (session.agent as any).streamFunction = makeOfflineStreamFn(options.turns);

  await session.bindExtensions({
    uiContext: {
      select: async () => undefined,
      confirm: options.uiConfirm ?? (async () => false),
      input: async () => undefined,
      notify: () => {},
      onTerminalInput: () => () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: () => {},
      setFooter: () => {},
      setHeader: () => {},
      setTitle: () => {},
      custom: (async () => undefined) as any,
      pasteToEditor: () => {},
      setEditorText: () => {},
      getEditorText: () => "",
      editor: async () => undefined,
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      get theme() {
        return {} as any;
      },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "no ui" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    },
  });

  try {
    await session.prompt("run characterization");
    const entries = session.sessionManager.getEntries() as readonly SessionEntryLike[];
    return { session, events, entries };
  } finally {
    unsubscribe();
    session.dispose();
  }
}

test("nested Code Mode read/write/edit enforces FilesystemGuard, blocks .env/read-only/symlinks/external Ask, and preserves partial writes without rollback", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  await writeFile(join(workspace, "allowed.txt"), "hello world\n");
  await writeFile(join(workspace, "secret.txt"), "SECRET=123\n");
  await writeFile(join(workspace, "readonly.txt"), "immutable\n");
  await writeFile(join(outside, "external.txt"), "external data\n");
  await symlink(join(outside, "external.txt"), join(workspace, "escape-link.txt"));

  let promptCalls = 0;
  const metrics = new SessionMetricsObserver({ identity: { role: "characterization" } });
  const toolTracker = createToolStatsTracker();

  const script = `
    const results = {};
    // Parallel authorized reads
    const [okRead] = await Promise.all([
      tools.read({ path: "allowed.txt" }),
    ]);
    results.okRead = JSON.stringify(okRead).includes("hello world");

    // Denied policy file read
    try { await tools.read({ path: "secret.txt" }); results.secretBlocked = false; }
    catch (e) { results.secretBlocked = String(e).includes("not permitted"); }

    // Denied read-only write
    try { await tools.write({ path: "readonly.txt", content: "hack" }); results.roBlocked = false; }
    catch (e) { results.roBlocked = String(e).includes("not permitted"); }

    // Escaping symlink / external read must fail closed without prompting
    try { await tools.read({ path: "escape-link.txt" }); results.symlinkBlocked = false; }
    catch (e) { results.symlinkBlocked = String(e).includes("Nested tool calls cannot prompt") || String(e).includes("not permitted"); }

    try { await tools.read({ path: ${JSON.stringify(join(outside, "external.txt"))} }); results.externalBlocked = false; }
    catch (e) { results.externalBlocked = String(e).includes("Nested tool calls cannot prompt"); }

    // Authorized write followed by script failure -> write persists (no implicit rollback)
    await tools.write({ path: "written.txt", content: "persisted" });
    console.log(JSON.stringify(results));
    throw new Error("intentional script failure after write");
  `;

  try {
    const { events, entries } = await runOfflineSession({
      cwd: workspace,
      agentDir,
      turns: [
        { kind: "toolCall", id: "cm-1", name: "codemode", arguments: { code: script } },
        { kind: "text", text: "finished" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          setupFilesystemGuard(pi, { loadConfig: async () => defaultPolicy() });
          attachSessionMetrics(pi, metrics);
          pi.on("tool_execution_start", (ev) => toolTracker.recordStart(ev.toolCallId, ev.toolName, ev.parentToolCallId));
          pi.on("tool_execution_end", (ev) => toolTracker.recordEnd(ev.toolCallId, ev.toolName, ev.isError, ev.parentToolCallId));
        },
      ],
      uiConfirm: async () => {
        promptCalls += 1;
        return true;
      },
    });

    // Verify script stdout results from the codemode tool result
    const toolResultEnd = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolName === "codemode",
    ) as { result?: { content?: Array<{ type: string; text?: string }> }; isError?: boolean } | undefined;
    assert.ok(toolResultEnd);
    const resultText = (toolResultEnd.result?.content ?? [])
      .map((c) => (c.type === "text" ? c.text ?? "" : ""))
      .join("\n");

    // Nested Ask never opened a UI prompt
    assert.equal(promptCalls, 0);

    // Partial write persisted despite later script throw
    assert.equal(toolResultEnd.isError, true, resultText);
    assert.match(resultText, /"okRead":true/, resultText);
    assert.match(resultText, /"secretBlocked":true/, resultText);
    assert.match(resultText, /"roBlocked":true/, resultText);
    assert.match(resultText, /"symlinkBlocked":true/, resultText);
    assert.match(resultText, /"externalBlocked":true/, resultText);
    assert.equal(await readFile(join(workspace, "written.txt"), "utf8"), "persisted");

    // Live vs rebuilt outer/nested tool stats reconcile identically
    const liveStats = toolTracker.snapshot();
    assert.equal(liveStats.total, 1);
    assert.ok((liveStats.nestedTotal ?? 0) >= 6);

    const rebuiltTracker = createToolStatsTracker();
    rebuiltTracker.resetFromEntries(entries);
    const rebuiltStats = rebuiltTracker.snapshot();
    assert.equal(rebuiltStats.total, 1);
    assert.equal(rebuiltStats.nestedTotal, liveStats.nestedTotal);

    const metricSnap = metrics.snapshot();
    assert.equal(metricSnap.tools.outerTotal, 1);
    assert.equal(metricSnap.tools.nestedTotal, liveStats.nestedTotal);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Code Mode with models: false omits models namespace and model-only request_command is unavailable to scripts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-models-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const script = `
    console.log(JSON.stringify({
      hasModels: typeof models !== "undefined",
      hasRequestCommand: ALL_TOOLS.some((t) => t.name === "request_command") || "request_command" in tools,
      hasRead: typeof tools.read === "function",
    }));
  `;

  try {
    const { events } = await runOfflineSession({
      cwd: workspace,
      agentDir,
      tools: ["read", "codemode", "request_command"],
      turns: [
        { kind: "toolCall", id: "cm-2", name: "codemode", arguments: { code: script } },
        { kind: "text", text: "done" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          setupRequestCommand(pi);
        },
      ],
    });

    const toolResultEnd = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolName === "codemode",
    ) as { result?: { content?: Array<{ type: string; text?: string }> }; isError?: boolean } | undefined;
    assert.ok(toolResultEnd);
    assert.equal(toolResultEnd.isError, false);
    const text = (toolResultEnd.result?.content ?? [])
      .map((c) => (c.type === "text" ? c.text ?? "" : ""))
      .join("\n");
    assert.match(text, /"hasModels":false/);
    assert.match(text, /"hasRequestCommand":false/);
    assert.match(text, /"hasRead":true/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("control-plane mutating tools are model-only while read-only board tools remain available to Code Mode scripts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-ctrl-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const run = new TeamRun({ goal: "test", members: ["coordinator"] });
  const boardTools = createTeamBoardTools(run, "coordinator");

  const script = `
    console.log(JSON.stringify({
      hasTaskState: ALL_TOOLS.some((t) => t.name === "task_state") || "task_state" in tools,
      hasBoardPost: ALL_TOOLS.some((t) => t.name === "team_board_post") || "team_board_post" in tools,
      hasBoardList: typeof tools.team_board_list === "function",
      hasBoardRead: typeof tools.team_board_read === "function",
    }));
  `;

  try {
    const { events } = await runOfflineSession({
      cwd: workspace,
      agentDir,
      tools: ["read", "codemode", "task_state", "team_board_post", "team_board_list", "team_board_read"],
      turns: [
        { kind: "toolCall", id: "cm-3", name: "codemode", arguments: { code: script } },
        { kind: "text", text: "done" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          setupTaskState(pi);
          pi.registerTool(boardTools.list);
          pi.registerTool(boardTools.read);
          pi.registerTool(boardTools.post);
        },
      ],
    });

    const toolResultEnd = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolName === "codemode",
    ) as { result?: { content?: Array<{ type: string; text?: string }> }; isError?: boolean } | undefined;
    assert.ok(toolResultEnd);
    assert.equal(toolResultEnd.isError, false);
    const text = (toolResultEnd.result?.content ?? [])
      .map((c) => (c.type === "text" ? c.text ?? "" : ""))
      .join("\n");
    assert.match(text, /"hasTaskState":false/);
    assert.match(text, /"hasBoardPost":false/);
    assert.match(text, /"hasBoardList":true/);
    assert.match(text, /"hasBoardRead":true/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("nested workspace find/grep on external root fails closed without prompting", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-search-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(outside, "ext.txt"), "needle\n");

  let promptCalls = 0;
  const fakeSearch = {
    root: workspace,
    glob: async () => ({ items: [], totalMatched: 0 }),
    grep: async () => ({ items: [], nextCursor: null }),
  } as any;

  const script = `
    const out = {};
    try { const r = await tools.find({ pattern: "*", path: ${JSON.stringify(outside)} }); out.findRes = r; out.findBlocked = false; }
    catch (e) { out.findErr = String(e); out.findBlocked = String(e).includes("Nested tool calls cannot prompt"); }
    try { const r = await tools.grep({ pattern: "needle", path: ${JSON.stringify(outside)} }); out.grepRes = r; out.grepBlocked = false; }
    catch (e) { out.grepErr = String(e); out.grepBlocked = String(e).includes("Nested tool calls cannot prompt"); }
    console.log(JSON.stringify(out));
  `;

  try {
    const { events } = await runOfflineSession({
      cwd: workspace,
      agentDir,
      tools: ["find", "grep", "codemode"],
      turns: [
        { kind: "toolCall", id: "cm-4", name: "codemode", arguments: { code: script } },
        { kind: "text", text: "done" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          const access = new FilesystemAccess(workspace, { loadConfig: async () => defaultPolicy() });
          pi.on("session_start", () => {
            registerWorkspaceTools(pi, fakeSearch, access);
          });
        },
      ],
      uiConfirm: async () => {
        promptCalls += 1;
        return true;
      },
    });

    assert.equal(promptCalls, 0);
    const toolResultEnd = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolName === "codemode",
    ) as { result?: { content?: Array<{ type: string; text?: string }> }; isError?: boolean } | undefined;
    assert.ok(toolResultEnd);
    assert.equal(toolResultEnd.isError, false);
    const text = (toolResultEnd.result?.content ?? [])
      .map((c) => (c.type === "text" ? c.text ?? "" : ""))
      .join("\n");
    assert.match(text, /"findBlocked":true/);
    assert.match(text, /"grepBlocked":true/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
