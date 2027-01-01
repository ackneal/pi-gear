import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatDoctor } from "../../commands/doctor.ts";
import { parseExtensionConfig } from "../../config/index.ts";
import { setupExecution } from "../index.ts";
import { setupSandbox } from "./index.ts";

const enabled = {
  configured: true,
  enabled: true,
  workspace: "/workspace",
  reason: undefined,
  network: { allowedDomains: ["github.com"], deniedDomains: [], strictAllowlist: false },
} as const;

test("doctor reports only actionable sandbox diagnostics", () => {
  const output = formatDoctor(enabled, [], [], "darwin");
  assert.equal(output, [
    "Sandbox: enabled",
    "SRT: 0.0.84 (macOS Seatbelt; violation monitor active)",
    "Platform: darwin",
    "Workspace: /workspace",
    "Bash: sandboxed",
    "Filesystem: read/edit/write application-guarded; Bash OS-isolated when sandboxed",
    "Network mode: observe (callback logs proxied destinations; direct localhost bypasses proxy)",
    "Network allow: github.com",
    "Network deny: (none)",
    "Network other hosts: observed and allowed",
    "",
    "Subagents:",
  ].join("\n"));
  assert.doesNotMatch(output, /TOKEN|SECRET|KEY|env/i);
});

test("doctor includes the failure reason when sandbox is unavailable", () => {
  const output = formatDoctor({ configured: true, enabled: false, workspace: "unavailable", reason: "sandbox dependency missing", network: undefined }, [], [], "darwin");
  assert.match(output, /^Sandbox: unavailable\nReason: sandbox dependency missing\nSRT: 0\.0\.84/);
});

test("sandbox exposes diagnostics without owning commands", () => {
  let registeredCommand = false;
  const pi = {
    on: () => undefined,
    registerTool: () => undefined,
    registerCommand: () => { registeredCommand = true; },
    sendMessage: () => { assert.fail("sandbox must not send model messages"); },
  } as unknown as ExtensionAPI;

  const diagnostics = setupSandbox(pi, {
    version: 1,
    sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
    filesystem: { rules: [] },
  });

  assert.equal(registeredCommand, false);
  assert.match(diagnostics.status().reason ?? "", /starting/);
});

test("disabled sandbox leaves Bash untouched, does not create a controller, and warns once per interactive session", async () => {
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
  const notifications: string[] = [];
  let controllers = 0;
  let registeredTools = 0;
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: any) => unknown) => {
      const entries = handlers.get(event) ?? [];
      entries.push(handler);
      handlers.set(event, entries);
    },
    registerTool: () => { registeredTools += 1; },
  } as unknown as ExtensionAPI;

  const diagnostics = setupSandbox(pi, {
    version: 1,
    sandbox: { enabled: false, network: { rules: [], strictAllowlist: false } },
    filesystem: { rules: [] },
  }, { createController: () => { controllers += 1; throw new Error("must not create controller"); } });

  assert.equal(controllers, 0);
  assert.equal(registeredTools, 0);
  assert.equal(handlers.has("user_bash"), false);
  assert.equal(handlers.has("session_shutdown"), false);
  assert.equal(diagnostics.status().configured, false);

  const start = handlers.get("session_start")?.[0];
  assert.ok(start);
  await start({}, { hasUI: true, ui: { notify: (message: string) => notifications.push(message) } });
  assert.deepEqual(notifications, ["pi-gear sandbox is disabled. Bash commands run directly on the host."]);

  await start({}, { hasUI: false, ui: { notify: () => { throw new Error("headless notification"); } } });
  assert.equal(notifications.length, 1);
});

test("doctor reports disabled sandbox separately from unavailable", () => {
  const output = formatDoctor({ configured: false, enabled: false, workspace: "host", reason: undefined, network: undefined }, [], [], "darwin");
  assert.match(output, /^Sandbox: disabled by configuration\nSRT: 0\.0\.84/);
  assert.match(output, /Bash: host \(sandbox disabled\)/);
  assert.match(output, /Network: not applied; Bash runs on the host/);
  assert.doesNotMatch(output, /Reason:/);
});

test("setupExecution preserves inherited frozenModes for child sessions and scopes request_command to main sandboxed sessions", async () => {
  const cases = [
    {
      name: "main session with enabled sandbox registers request_command",
      child: false,
      diskSandboxEnabled: true,
      frozenModes: undefined,
      expectRequestCommand: true,
      expectFrozenEnabled: true,
      expectFrozenNetwork: "observe" as const,
    },
    {
      name: "child session keeps parent frozenModes even when disk config changed",
      child: true,
      diskSandboxEnabled: false,
      frozenModes: { enabled: true, networkMode: "strict" as const, externalRead: "deny" as const, externalWrite: "deny" as const },
      expectRequestCommand: false,
      expectFrozenEnabled: true,
      expectFrozenNetwork: "strict" as const,
    },
    {
      name: "main session with disabled sandbox omits request_command",
      child: false,
      diskSandboxEnabled: false,
      frozenModes: undefined,
      expectRequestCommand: false,
      expectFrozenEnabled: false,
      expectFrozenNetwork: "observe" as const,
    },
  ];

  for (const row of cases) {
    const tools: string[] = [];
    const pi = {
      on: () => undefined,
      registerTool: (tool: { name: string }) => { tools.push(tool.name); },
      registerCommand: () => undefined,
    } as unknown as ExtensionAPI;

    const diskConfig = parseExtensionConfig({
      version: 1,
      filesystem: { externalRead: "ask", externalWrite: "ask", rules: [] },
      sandbox: { enabled: row.diskSandboxEnabled, network: { mode: "observe", rules: [] } },
    });

    const execution = setupExecution(pi, diskConfig, {
      child: row.child,
      frozenModes: row.frozenModes,
    });
    try {
      assert.equal(tools.includes("request_command"), row.expectRequestCommand, row.name);
      assert.equal(execution.frozenModes.enabled, row.expectFrozenEnabled, row.name);
      assert.equal(execution.frozenModes.networkMode, row.expectFrozenNetwork, row.name);
      if (row.frozenModes) {
        assert.equal(execution.frozenModes.externalRead, row.frozenModes.externalRead, row.name);
        assert.equal(execution.frozenModes.externalWrite, row.frozenModes.externalWrite, row.name);
      }
    } finally {
      await execution.shutdown();
    }
  }
});

test("read-only children block host Bash even when another extension supplies the tool", () => {
  let check: ((event: { toolName: string }) => unknown) | undefined;
  const pi = {
    on(event: string, handler: typeof check) {
      if (event === "tool_call") check = handler;
    },
  } as unknown as ExtensionAPI;
  setupSandbox(pi, {
    version: 1,
    sandbox: { enabled: false, network: { rules: [], strictAllowlist: false } },
    filesystem: { rules: [] },
  }, { child: true, readOnly: true });
  assert.ok(check);
  assert.equal(check({ toolName: "read" }), undefined);
  assert.deepEqual(check({ toolName: "bash" }), { block: true, reason: "Read-only teammates cannot run host Bash." });
});
