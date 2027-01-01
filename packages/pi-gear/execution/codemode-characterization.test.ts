import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AccessPolicy } from "../config/index.ts";
import { setupFilesystemGuard } from "./filesystem/guard.ts";
import { FilesystemAccess } from "./filesystem/access.ts";
import { setupRequestCommand } from "./request-command.ts";
import { setupTaskState } from "../context/state/index.ts";
import { setupSubagents } from "../team/index.ts";
import { setupLsp } from "../lsp/index.ts";
import { LspManager } from "../lsp/manager.ts";
import { registerWorkspaceTools } from "../workspace/tools.ts";
import { attachSessionMetrics, SessionMetricsObserver } from "../ui/monitor/metrics.ts";
import { createToolStatsTracker, type SessionEntryLike } from "../ui/monitor/state.ts";
import { registerTaskTools } from "pi-rostrix";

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
        { path: "**/.env", access: "deny" },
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
  readonly headless?: boolean;
  readonly uiSelect?: () => Promise<string | undefined>;
  readonly uiConfirm?: () => Promise<boolean>;
  readonly onSessionReady?: (session: AgentSession) => void;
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

  await session.bindExtensions(
    options.headless
      ? {}
      : {
          uiContext: {
            select: options.uiSelect ?? (async () => undefined),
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
        },
  );

  options.onSessionReady?.(session);

  try {
    await session.prompt("run characterization");
    const entries = session.sessionManager.getEntries() as readonly SessionEntryLike[];
    return { session, events, entries };
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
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
  await writeFile(join(workspace, "second.txt"), "second file\n");
  await writeFile(join(workspace, "secret.txt"), "SECRET=123\n");
  await writeFile(join(workspace, "readonly.txt"), "immutable\n");
  await writeFile(join(outside, "external.txt"), "external data\n");
  await symlink(join(outside, "external.txt"), join(workspace, "escape-link.txt"));

  let promptCalls = 0;
  const metrics = new SessionMetricsObserver({ identity: { role: "characterization" } });
  const toolTracker = createToolStatsTracker();

  const script = `
    const results = {};
    // Real multi-item parallel authorized reads (>= 2 concurrent reads)
    const [firstRead, secondRead] = await Promise.all([
      tools.read({ path: "allowed.txt" }),
      tools.read({ path: "second.txt" }),
    ]);
    results.parallelReadsOk =
      JSON.stringify(firstRead).includes("hello world") &&
      JSON.stringify(secondRead).includes("second file");

    // Denied .env and secret.txt reads
    try { await tools.read({ path: ".env" }); results.envBlocked = false; }
    catch (e) { results.envBlocked = String(e).includes("not permitted"); }

    try { await tools.read({ path: "secret.txt" }); results.secretBlocked = false; }
    catch (e) { results.secretBlocked = String(e).includes("not permitted"); }

    // Denied read-only write and edit
    try { await tools.write({ path: "readonly.txt", content: "hack" }); results.roWriteBlocked = false; }
    catch (e) { results.roWriteBlocked = String(e).includes("not permitted"); }

    try { await tools.edit({ path: "readonly.txt", oldText: "immutable", newText: "mutated" }); results.roEditBlocked = false; }
    catch (e) { results.roEditBlocked = String(e).includes("not permitted"); }

    // Denied .env edit
    try { await tools.edit({ path: ".env", oldText: "top-secret", newText: "exposed" }); results.envEditBlocked = false; }
    catch (e) { results.envEditBlocked = String(e).includes("not permitted"); }

    // Authorized nested edit succeeds
    await tools.edit({ path: "allowed.txt", oldText: "hello world", newText: "hello edited" });
    results.allowedEditOk = true;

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
      uiSelect: async () => {
        promptCalls += 1;
        return "Allow";
      },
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

    // Nested Ask never opened a UI prompt (select or confirm)
    assert.equal(promptCalls, 0);

    // Partial write and edit persisted despite later script throw
    assert.equal(toolResultEnd.isError, true, resultText);
    assert.match(resultText, /"parallelReadsOk":true/, resultText);
    assert.match(resultText, /"envBlocked":true/, resultText);
    assert.match(resultText, /"secretBlocked":true/, resultText);
    assert.match(resultText, /"roWriteBlocked":true/, resultText);
    assert.match(resultText, /"roEditBlocked":true/, resultText);
    assert.match(resultText, /"envEditBlocked":true/, resultText);
    assert.match(resultText, /"allowedEditOk":true/, resultText);
    assert.match(resultText, /"symlinkBlocked":true/, resultText);
    assert.match(resultText, /"externalBlocked":true/, resultText);
    assert.equal(await readFile(join(workspace, "allowed.txt"), "utf8"), "hello edited\n");
    assert.equal(await readFile(join(workspace, "written.txt"), "utf8"), "persisted");

    // Live vs rebuilt outer/nested tool stats reconcile identically
    const liveStats = toolTracker.snapshot();
    assert.equal(liveStats.total, 1);
    assert.ok((liveStats.nestedTotal ?? 0) >= 10);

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

test("control-plane mutating tools are model-only while read-only board and status tools remain available to Code Mode scripts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-ctrl-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const script = `
    const isExposed = (name) => ALL_TOOLS.some((t) => t.name === name) || name in tools;
    console.log(JSON.stringify({
      hasTaskState: isExposed("task_state"),
      hasTeam: isExposed("team"),
      hasBoardPost: isExposed("team_board_post"),
      hasDelegate: isExposed("delegate"),
      hasTaskCancel: isExposed("task_cancel"),
      hasTaskWait: isExposed("task_wait"),
      hasBoardList: typeof tools.team_board_list === "function",
      hasBoardRead: typeof tools.team_board_read === "function",
      hasTaskStatus: typeof tools.task_status === "function",
    }));
  `;

  try {
    const { events } = await runOfflineSession({
      cwd: workspace,
      agentDir,
      tools: [
        "read",
        "codemode",
        "task_state",
        "team",
        "team_board_post",
        "team_board_list",
        "team_board_read",
        "delegate",
        "task_status",
        "task_wait",
        "task_cancel",
      ],
      turns: [
        { kind: "toolCall", id: "cm-3", name: "codemode", arguments: { code: script } },
        { kind: "text", text: "done" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          setupTaskState(pi);
          setupSubagents(pi);
          registerTaskTools({
            pi,
            taskController: {} as any,
            agentResolver: {} as any,
          });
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
    assert.match(text, /"hasTeam":false/);
    assert.match(text, /"hasBoardPost":false/);
    assert.match(text, /"hasDelegate":false/);
    assert.match(text, /"hasTaskCancel":false/);
    assert.match(text, /"hasTaskWait":false/);
    assert.match(text, /"hasBoardList":true/);
    assert.match(text, /"hasBoardRead":true/);
    assert.match(text, /"hasTaskStatus":true/);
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
      uiSelect: async () => {
        promptCalls += 1;
        return "Allow";
      },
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

test("nested cooperative tool receives aborted signal and cleans up on Code Mode cancellation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-abort-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  let sessionRef: AgentSession | undefined;
  let sawAbort = false;
  let cleanedUp = false;

  const script = `await tools.cooperative_wait({});`;

  try {
    const { events } = await runOfflineSession({
      cwd: workspace,
      agentDir,
      tools: ["codemode", "cooperative_wait"],
      turns: [
        { kind: "toolCall", id: "cm-5", name: "codemode", arguments: { code: script } },
        { kind: "text", text: "done" },
      ],
      onSessionReady: (session) => {
        sessionRef = session;
      },
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          pi.registerTool({
            name: "cooperative_wait",
            label: "Cooperative Wait",
            description: "Waits until aborted and records cleanup",
            parameters: Type.Object({}),
            execute: async (_id, _params, signal) => {
              return await new Promise<{ content: []; details: undefined }>((_resolve, reject) => {
                const onAbort = () => {
                  sawAbort = signal?.aborted === true;
                  cleanedUp = true;
                  reject(new Error("cooperative_wait aborted"));
                };
                if (signal?.aborted) {
                  onAbort();
                  return;
                }
                signal?.addEventListener("abort", onAbort, { once: true });
                queueMicrotask(() => {
                  void sessionRef?.abort();
                });
              });
            },
          });
        },
      ],
    });

    assert.equal(sawAbort, true);
    assert.equal(cleanedUp, true);
    const toolResultEnd = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolName === "codemode",
    ) as { isError?: boolean } | undefined;
    assert.ok(toolResultEnd);
    assert.equal(toolResultEnd.isError, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native Code Mode spill files allow session-owned read (direct and nested), block write/edit and cross-session read, and clean up on shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-spill-"));
  const workspace = join(root, "workspace");
  const agentDirA = join(root, "agent-a");
  const agentDirB = join(root, "agent-b");
  await Promise.all([mkdir(workspace, { recursive: true }), mkdir(agentDirA, { recursive: true }), mkdir(agentDirB, { recursive: true })]);

  let spilledPath: string | undefined;
  let sessionA: AgentSession | undefined;
  try {
    // Emit >10k tokens of stdout so Pi Code Mode spills full text to os.tmpdir()/pi-codemode-<hex>.txt
    const spillScript = `
      const lines = [];
      for (let i = 0; i < 1500; i++) {
        lines.push("SPILL_MARKER_" + i + " " + "x".repeat(40));
      }
      console.log(lines.join("\\n"));
    `;

    const settingsA = SettingsManager.inMemory({ codemode: { mode: "on", inlineBudget: 0 } });
    const loaderA = new DefaultResourceLoader({
      cwd: workspace,
      agentDir: agentDirA,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          setupFilesystemGuard(pi, { loadConfig: async () => defaultPolicy() });
        },
      ],
      settingsManager: settingsA,
    });
    await loaderA.reload();
    await writeFile(join(agentDirA, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "offline-key" } }));

    const createdA = await createAgentSession({
      cwd: workspace,
      agentDir: agentDirA,
      model: TEST_MODEL as any,
      sessionManager: SessionManager.inMemory(),
      settingsManager: settingsA,
      resourceLoader: loaderA,
      tools: ["read", "write", "edit", "codemode"],
    });
    sessionA = createdA.session;
    const eventsA: AgentSessionEvent[] = [];
    sessionA.subscribe((ev) => eventsA.push(ev));
    await sessionA.bindExtensions({});

    // Turn 1: produce a real Code Mode spill file
    (sessionA.agent as any).streamFunction = makeOfflineStreamFn([
      { kind: "toolCall", id: "cm-spill-1", name: "codemode", arguments: { code: spillScript } },
      { kind: "text", text: "spilled" },
    ]);
    await sessionA.prompt("generate spill");

    const spillEnd = eventsA.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "cm-spill-1",
    ) as { result?: { details?: { fullOutputPath?: string } } } | undefined;
    spilledPath = spillEnd?.result?.details?.fullOutputPath;
    assert.ok(spilledPath, "expected Code Mode to spill oversized output to fullOutputPath");
    assert.equal(existsSync(spilledPath), true);

    // Turn 2 (Session A): direct read AND nested Code Mode read succeed; nested write/edit stay blocked (read-only)
    const verifyOwnedScript = `
      const out = {};
      const readRes = await tools.read({ path: ${JSON.stringify(spilledPath)}, limit: 5 });
      out.nestedReadOk = JSON.stringify(readRes).includes("SPILL_MARKER_0");
      try {
        await tools.write({ path: ${JSON.stringify(spilledPath)}, content: "overwrite" });
        out.writeBlocked = false;
      } catch (e) {
        out.writeBlocked = String(e).includes("Nested tool calls cannot prompt") || String(e).includes("not permitted");
      }
      try {
        await tools.edit({ path: ${JSON.stringify(spilledPath)}, oldText: "SPILL_MARKER_0", newText: "MUTATED" });
        out.editBlocked = false;
      } catch (e) {
        out.editBlocked = String(e).includes("Nested tool calls cannot prompt") || String(e).includes("not permitted");
      }
      console.log(JSON.stringify(out));
    `;
    (sessionA.agent as any).streamFunction = makeOfflineStreamFn([
      { kind: "toolCall", id: "direct-read-spill", name: "read", arguments: { path: spilledPath, limit: 5 } },
      { kind: "toolCall", id: "cm-verify-spill", name: "codemode", arguments: { code: verifyOwnedScript } },
      { kind: "text", text: "verified" },
    ]);
    await sessionA.prompt("read owned spill");

    const directReadEnd = eventsA.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "direct-read-spill",
    ) as { isError?: boolean; result?: { content?: Array<{ text?: string }> } } | undefined;
    assert.ok(directReadEnd);
    assert.equal(directReadEnd.isError, false);
    assert.match(directReadEnd.result?.content?.[0]?.text ?? "", /SPILL_MARKER_0/);

    const cmVerifyEnd = eventsA.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "cm-verify-spill",
    ) as { isError?: boolean; result?: { content?: Array<{ text?: string }> } } | undefined;
    assert.ok(cmVerifyEnd);
    assert.equal(cmVerifyEnd.isError, false);
    const verifyText = (cmVerifyEnd.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    assert.match(verifyText, /"nestedReadOk":true/, verifyText);
    assert.match(verifyText, /"writeBlocked":true/, verifyText);
    assert.match(verifyText, /"editBlocked":true/, verifyText);

    // Separate Session B (headless): cross-session read of Session A's spill path is denied by #39 policy
    const resB = await runOfflineSession({
      cwd: workspace,
      agentDir: agentDirB,
      headless: true,
      tools: ["read", "codemode"],
      turns: [
        { kind: "toolCall", id: "b-direct-read", name: "read", arguments: { path: spilledPath, limit: 5 } },
        {
          kind: "toolCall",
          id: "b-nested-read",
          name: "codemode",
          arguments: {
            code: `
              try {
                await tools.read({ path: ${JSON.stringify(spilledPath)}, limit: 5 });
                console.log(JSON.stringify({ blocked: false }));
              } catch (e) {
                console.log(JSON.stringify({ blocked: true, msg: String(e) }));
              }
            `,
          },
        },
        { kind: "text", text: "done" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          setupFilesystemGuard(pi, { loadConfig: async () => defaultPolicy() });
        },
      ],
    });
    const bDirectEnd = resB.events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "b-direct-read",
    ) as { isError?: boolean; result?: { content?: Array<{ text?: string }> } } | undefined;
    assert.equal(bDirectEnd?.isError, true, "Session B direct read of Session A spill must be blocked");
    assert.match(
      (bDirectEnd?.result?.content ?? []).map((c) => c.text ?? "").join("\n"),
      /Outside-workspace access requires interactive UI confirmation|not permitted/i,
    );
    const bNestedEnd = resB.events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "b-nested-read",
    ) as { result?: { content?: Array<{ text?: string }> } } | undefined;
    const bNestedText = (bNestedEnd?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    assert.match(bNestedText, /"blocked":true/, bNestedText);
    assert.match(bNestedText, /Nested tool calls cannot prompt|not permitted/i, bNestedText);

    // Session A shutdown cleans up its owned spill file
    await sessionA.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    sessionA.dispose();
    sessionA = undefined;
    assert.equal(existsSync(spilledPath), false, "session shutdown must clean up owned native spill file");
  } finally {
    sessionA?.dispose();
    if (spilledPath) await rm(spilledPath, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized nested grep filters denied FFF matches identically to direct grep and nested LSP diagnostics works inside Code Mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-fff-lsp-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await Promise.all([mkdir(workspace, { recursive: true }), mkdir(agentDir, { recursive: true })]);
  await writeFile(join(workspace, "app.ts"), "export const token = 'needle';\n");
  await writeFile(join(workspace, ".env"), "SECRET='needle'\n");

  const fakeSearch = {
    root: workspace,
    glob: async () => ({ items: [{ relativePath: "app.ts" }], totalMatched: 1 }),
    grep: async () => ({
      items: [
        { relativePath: ".env", lineNumber: 1, lineContent: "SECRET='needle'" },
        { relativePath: "app.ts", lineNumber: 1, lineContent: "export const token = 'needle';" },
      ],
      nextCursor: null,
    }),
  } as any;

  const origStartWatching = LspManager.prototype.startWatching;
  const origDiagnostics = LspManager.prototype.diagnostics;
  LspManager.prototype.startWatching = () => {};
  LspManager.prototype.diagnostics = async () => [
    {
      path: "app.ts",
      line: 1,
      column: 14,
      endLine: 1,
      endColumn: 20,
      severity: "error",
      code: "TS2322",
      message: "Type mismatch in app.ts",
      source: "ts",
    },
  ];

  try {
    const script = `
      const grepRes = await tools.grep({ pattern: "needle" });
      const diagRes = await tools.diagnostics({ scope: "workspace" });
      console.log(JSON.stringify({
        grepHasApp: JSON.stringify(grepRes).includes("app.ts"),
        grepHasSecret: JSON.stringify(grepRes).includes("SECRET") || JSON.stringify(grepRes).includes(".env"),
        diagHasError: JSON.stringify(diagRes).includes("TS2322") && JSON.stringify(diagRes).includes("app.ts"),
      }));
    `;

    const { events } = await runOfflineSession({
      cwd: workspace,
      agentDir,
      tools: ["find", "grep", "diagnostics", "codemode"],
      turns: [
        { kind: "toolCall", id: "direct-grep", name: "grep", arguments: { pattern: "needle" } },
        { kind: "toolCall", id: "cm-fff-lsp", name: "codemode", arguments: { code: script } },
        { kind: "text", text: "done" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          const filesystem = setupFilesystemGuard(pi, { loadConfig: async () => defaultPolicy() });
          pi.on("session_start", () => {
            registerWorkspaceTools(pi, fakeSearch, filesystem.forWorkspace(workspace));
          });
          setupLsp(pi, {
            workspace: {
              current: () => ({
                initialize: async () => undefined,
                files: async () => [{ relativePath: "app.ts" }],
                dirtyFiles: async () => [{ relativePath: "app.ts" }],
                onChange: () => () => undefined,
              }) as never,
              status: async () => undefined,
              endpoint: () => undefined,
            },
            filesystem,
            loadConfig: (async () => ({
              version: 1,
              ...defaultPolicy(),
              lsp: {
                servers: [{ extensions: [".ts"], languageIds: { ".ts": "typescript" }, command: ["fake-lsp"] }],
                idleTimeoutMinutes: 0,
              },
            })) as never,
          });
        },
      ],
    });

    const directGrep = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "direct-grep",
    ) as { result?: { content?: Array<{ text?: string }> } } | undefined;
    const directText = (directGrep?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    assert.match(directText, /app\.ts/);
    assert.doesNotMatch(directText, /SECRET|\.env/);

    const cmEnd = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "cm-fff-lsp",
    ) as { isError?: boolean; result?: { content?: Array<{ text?: string }> } } | undefined;
    assert.equal(cmEnd?.isError, false);
    const cmText = (cmEnd?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    assert.match(cmText, /"grepHasApp":true/, cmText);
    assert.match(cmText, /"grepHasSecret":false/, cmText);
    assert.match(cmText, /"diagHasError":true/, cmText);
  } finally {
    LspManager.prototype.startWatching = origStartWatching;
    LspManager.prototype.diagnostics = origDiagnostics;
    await rm(root, { recursive: true, force: true });
  }
});

test("nested external write/edit Ask and headless nested Ask fail closed without prompting, and direct-fallback approval enables subsequent nested access", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-ask-fallback-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  const agentDir = join(root, "agent");
  await Promise.all([mkdir(workspace, { recursive: true }), mkdir(outside, { recursive: true }), mkdir(agentDir, { recursive: true })]);
  const extFile = join(outside, "note.txt");
  await writeFile(extFile, "original outside\n");

  try {
    // 1. Headless nested write/edit/read Ask all fail closed without prompting
    const headlessScript = `
      const out = {};
      for (const [key, fn] of [
        ["read", () => tools.read({ path: ${JSON.stringify(extFile)} })],
        ["write", () => tools.write({ path: ${JSON.stringify(extFile)}, content: "hack" })],
        ["edit", () => tools.edit({ path: ${JSON.stringify(extFile)}, oldText: "original", newText: "hacked" })],
      ]) {
        try { await fn(); out[key] = "allowed"; }
        catch (e) { out[key] = String(e); }
      }
      console.log(JSON.stringify(out));
    `;
    const headlessRes = await runOfflineSession({
      cwd: workspace,
      agentDir,
      headless: true,
      turns: [
        { kind: "toolCall", id: "cm-headless", name: "codemode", arguments: { code: headlessScript } },
        { kind: "text", text: "done" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => { setupFilesystemGuard(pi, { loadConfig: async () => defaultPolicy() }); },
      ],
    });
    const headlessEnd = headlessRes.events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "cm-headless",
    ) as { result?: { content?: Array<{ text?: string }> } } | undefined;
    const headlessText = (headlessEnd?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    assert.match(headlessText, /"read":".*Nested tool calls cannot prompt/);
    assert.match(headlessText, /"write":".*Nested tool calls cannot prompt/);
    assert.match(headlessText, /"edit":".*Nested tool calls cannot prompt/);
    assert.equal(await readFile(extFile, "utf8"), "original outside\n");

    // 2. Interactive session: nested write/edit blocked with 0 prompts -> direct read approved -> subsequent nested read succeeds
    let promptCount = 0;
    const resInteractive = await runOfflineSession({
      cwd: workspace,
      agentDir,
      uiSelect: async () => { promptCount += 1; return "Allow"; },
      uiConfirm: async () => { promptCount += 1; return true; },
      turns: [
        {
          kind: "toolCall",
          id: "cm-before-approval",
          name: "codemode",
          arguments: {
            code: `
              const out = {};
              try { await tools.read({ path: ${JSON.stringify(extFile)} }); out.beforeRead = false; }
              catch (e) { out.beforeRead = String(e).includes("Nested tool calls cannot prompt"); }
              try { await tools.write({ path: ${JSON.stringify(extFile)}, content: "nope" }); out.beforeWrite = false; }
              catch (e) { out.beforeWrite = String(e).includes("Nested tool calls cannot prompt"); }
              try { await tools.edit({ path: ${JSON.stringify(extFile)}, oldText: "original", newText: "nope" }); out.beforeEdit = false; }
              catch (e) { out.beforeEdit = String(e).includes("Nested tool calls cannot prompt"); }
              console.log(JSON.stringify(out));
            `,
          },
        },
        { kind: "toolCall", id: "direct-approve-read", name: "read", arguments: { path: extFile } },
        {
          kind: "toolCall",
          id: "cm-after-approval",
          name: "codemode",
          arguments: {
            code: `
              const r = await tools.read({ path: ${JSON.stringify(extFile)} });
              console.log(JSON.stringify({ afterReadOk: JSON.stringify(r).includes("original outside") }));
            `,
          },
        },
        { kind: "text", text: "done" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => { setupFilesystemGuard(pi, { loadConfig: async () => defaultPolicy() }); },
      ],
    });

    assert.equal(promptCount, 1, "only the direct fallback read should open a confirmation prompt");
    const beforeText = ((resInteractive.events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "cm-before-approval") as any)?.result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
    assert.match(beforeText, /"beforeRead":true/);
    assert.match(beforeText, /"beforeWrite":true/);
    assert.match(beforeText, /"beforeEdit":true/);

    const afterText = ((resInteractive.events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "cm-after-approval") as any)?.result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
    assert.match(afterText, /"afterReadOk":true/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("model-only lifecycle tools remain callable directly by the model while hidden from Code Mode scripts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-cm-direct-parity-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await Promise.all([mkdir(workspace, { recursive: true }), mkdir(agentDir, { recursive: true })]);

  try {
    const { events } = await runOfflineSession({
      cwd: workspace,
      agentDir,
      tools: ["read", "codemode", "task_state", "team", "team_board_post", "team_board_list"],
      turns: [
        {
          kind: "toolCall",
          id: "direct-task-state",
          name: "task_state",
          arguments: {
            action: "set_plan",
            goal: "Verify direct parity",
            steps: [{ outcome: "Step 1 completed", doneWhen: "done" }],
          },
        },
        { kind: "toolCall", id: "direct-team-status", name: "team", arguments: { action: "status" } },
        {
          kind: "toolCall",
          id: "direct-board-post",
          name: "team_board_post",
          arguments: { summary: "Direct coordinator update", detail: "Works with Code Mode active" },
        },
        {
          kind: "toolCall",
          id: "cm-check-board",
          name: "codemode",
          arguments: {
            code: `
              const posts = await tools.team_board_list({});
              console.log(JSON.stringify({
                hiddenInCodemode: !("task_state" in tools) && !("team" in tools) && !("team_board_post" in tools),
                seesDirectPost: JSON.stringify(posts).includes("Direct coordinator update"),
              }));
            `,
          },
        },
        { kind: "text", text: "done" },
      ],
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          setupTaskState(pi);
          setupSubagents(pi);
        },
      ],
    });

    for (const id of ["direct-task-state", "direct-team-status", "direct-board-post"]) {
      const end = events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === id) as { isError?: boolean } | undefined;
      assert.ok(end, `expected direct tool ${id} to execute`);
      assert.equal(end.isError, false, `expected direct tool ${id} to succeed`);
    }
    const cmEnd = events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === "cm-check-board") as { isError?: boolean; result?: { content?: Array<{ text?: string }> } } | undefined;
    assert.equal(cmEnd?.isError, false);
    const cmText = (cmEnd?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    assert.match(cmText, /"hiddenInCodemode":true/, cmText);
    assert.match(cmText, /"seesDirectPost":true/, cmText);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
