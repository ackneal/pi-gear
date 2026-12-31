import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initTheme, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parseExtensionConfig } from "../config/index.ts";
import { setupExecution } from "./index.ts";

initTheme("dark", false);

test("setupExecution forwards approvals.timeoutSeconds (ms) and notifier to filesystem and request_command approvals", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-exec-wiring-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent-dir");
  const outsideFile = join(root, "outside.txt");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  let services: ReturnType<typeof setupExecution> | undefined;

  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await mkdir(workspace, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(outsideFile, "secret\n");

    const tools = new Map<string, ToolDefinition>();
    const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<any> | any>>();
    const pi = {
      on(event: string, handler: (event: any, ctx: any) => Promise<any> | any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerTool(tool: ToolDefinition) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      getActiveTools: () => [],
    } as unknown as ExtensionAPI;

    const events: string[] = [];
    const config = parseExtensionConfig({
      version: 1,
      filesystem: { externalRead: "ask", externalWrite: "ask", rules: [] },
      approvals: { timeoutSeconds: 45 },
    });

    services = setupExecution(pi, config, {
      deferShutdown: true,
      notifier: {
        status: () => ({
          platform: "darwin",
          enabled: true,
          onAgentSettled: true,
          sshSession: false,
          available: true,
        }),
        notifyApproval: (_ctx, payload) => {
          events.push(`notify:${payload.title}`);
          return () => events.push(`clear:${payload.title}`);
        },
      },
    });
    // 1. Verify request_command receives approvalTimeoutMs (45_000) and notifier.
    const requestCommand = tools.get("request_command");
    assert.ok(requestCommand, "request_command tool should be registered");
    let commandTimeout: number | undefined;
    const commandCtx = {
      cwd: workspace,
      hasUI: true,
      mode: "tui",
      ui: {
        select: async (_title: string, _options: string[], opts?: { timeout?: number }) => {
          commandTimeout = opts?.timeout;
          return "Cancel";
        },
        notify: () => {},
      },
    } as unknown as ExtensionToolContext;

    await requestCommand.execute("cmd-1", { command: "git status" }, undefined, undefined, commandCtx);
    assert.ok(commandTimeout !== undefined && commandTimeout > 0 && commandTimeout <= 45_000);
    assert.deepEqual(events, [
      "notify:Command approval required",
      "clear:Command approval required",
    ]);

    // 2. Verify filesystem guard receives approvalTimeoutMs (45_000) and notifier.
    events.length = 0;
    let fsTimeout: number | undefined;
    let fsBlockedKind: string | undefined;
    const fsCtx = {
      cwd: workspace,
      hasUI: true,
      mode: "tui",
      ui: {
        select: async (_title: string, _options: string[], opts?: { timeout?: number; blockedKind?: string }) => {
          fsTimeout = opts?.timeout;
          fsBlockedKind = opts?.blockedKind;
          return "Deny";
        },
        notify: () => {},
      },
    } as unknown as ExtensionContext;

    const toolCallHandlers = handlers.get("tool_call") ?? [];
    assert.ok(toolCallHandlers.length > 0);
    for (const handler of toolCallHandlers) {
      await handler({ type: "tool_call", toolCallId: "fs-1", toolName: "read", input: { path: outsideFile } }, fsCtx);
    }
    assert.equal(fsTimeout, 45_000);
    assert.equal(fsBlockedKind, "permission");
    assert.deepEqual(events, [
      "notify:Outside workspace access",
      "clear:Outside workspace access",
    ]);
  } finally {
    await services?.shutdown();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
