import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatDoctor } from "./doctor.ts";
import { COMMANDS, setupCommands, type CommandServices } from "./index.ts";

const sandboxStatus = {
  configured: true,
  enabled: true,
  workspace: "/workspace",
  reason: undefined,
  network: { allowedDomains: [], deniedDomains: [], strictAllowlist: false },
} as const;

test("doctor reports active subagents and their resolved model settings", () => {
  const output = formatDoctor(
    sandboxStatus,
    [
      { id: "researcher", mode: "inherit", source: "main", modelSelection: { model: "main/model-a", thinkingLevel: "low" }, available: true },
      { id: "worker", mode: "override", source: "runtime", modelSelection: { model: "provider/model-b", thinkingLevel: "high" }, available: false },
    ],
    ["researcher"],
    "darwin",
    "invalid JSON",
  );

  assert.match(output, /Runtime config: invalid · invalid JSON/);
  assert.match(output, /- researcher: enabled · main inherit · \(main\) model-a • low/);
  assert.match(output, /- worker: disabled · runtime override · \(provider\) model-b • high · model unavailable/);
  assert.doesNotMatch(output, /\nLSP:/);

  const withTeamTool = formatDoctor(
    sandboxStatus,
    [
      { id: "gear:researcher", mode: "inherit", source: "main", modelSelection: { model: "main/model-a", thinkingLevel: "low" }, available: true, teamStatus: "active", agentExists: true },
      { id: "custom:audit", mode: "override", source: "definition", modelSelection: { model: "provider/model-b", thinkingLevel: "low" }, available: true, teamStatus: "inactive", agentExists: false },
      { id: "custom:extra", mode: "inherit", source: "main", modelSelection: { model: "main/model-a", thinkingLevel: "low" }, available: true, teamStatus: "unassigned", agentExists: true },
    ],
    ["team"],
    "darwin",
  );
  assert.match(withTeamTool, /- gear:researcher: enabled · main inherit · \(main\) model-a • low/);
  assert.match(withTeamTool, /- custom:audit: inactive · definition override · \(provider\) model-b • low · missing agent/);
  assert.match(withTeamTool, /- custom:extra: disabled · main inherit · \(main\) model-a • low/);
});

test("doctor formats configured LSP server statuses", () => {
  const output = formatDoctor(
    sandboxStatus,
    [],
    [],
    "linux",
    undefined,
    [
      { extensions: [".ts", ".tsx"], executable: "typescript-language-server", available: true, running: true },
      { extensions: [".py"], executable: "pyright-langserver", available: true, running: false },
      { extensions: [".rs"], executable: "rust-analyzer", available: false, running: false },
    ],
  );

  assert.equal(output, [
    "Sandbox: enabled",
    "SRT: 0.0.84 (unsupported on linux)",
    "Platform: linux",
    "Workspace: /workspace",
    "Bash: sandboxed",
    "Filesystem: read/edit/write application-guarded; Bash OS-isolated when sandboxed",
    "Network mode: observe (callback logs proxied destinations; direct localhost bypasses proxy)",
    "Network allow: (none)",
    "Network deny: (none)",
    "Network other hosts: observed and allowed",
    "",
    "Subagents:",
    "",
    "LSP:",
    "- running .ts .tsx · typescript-language-server",
    "- available .py · pyright-langserver",
    "- not found .rs · rust-analyzer",
  ].join("\n"));
});

test("doctor reports strict network allowlist mode accurately", () => {
  const output = formatDoctor(
    {
      ...sandboxStatus,
      network: {
        allowedDomains: ["api.github.com"],
        deniedDomains: ["evil.example"],
        strictAllowlist: true,
      },
    },
    [],
    [],
    "darwin",
  );

  assert.match(output, /Network mode: strict \(allowlist enforced; direct localhost bypasses proxy\)/);
  assert.match(output, /Network allow: api\.github\.com/);
  assert.match(output, /Network deny: evil\.example/);
  assert.match(output, /Network other hosts: denied/);
});

test("doctor lists deduplicated observed hosts grouped by risk tier", () => {
  const output = formatDoctor(
    {
      ...sandboxStatus,
      observer: {
        retained: 3,
        allowed: 2,
        denied: 1,
        knownRisk: 1,
        hosts: {
          knownRisk: ["pastebin.com"],
          unknown: ["registry.npmjs.org"],
          denied: ["metadata.google.internal"],
        },
      },
    },
    [],
    [],
    "darwin",
  );

  assert.match(output, /Security observer: 3 events \(2 allowed, 1 denied, 1 known-risk\)/);
  assert.match(output, /Observed known-risk hosts: pastebin\.com/);
  assert.match(output, /Observed unknown hosts: registry\.npmjs\.org/);
  assert.match(output, /Observed denied hosts: metadata\.google\.internal/);
});

test("doctor reports workspace search health without normal-session status noise", () => {
  const output = formatDoctor(sandboxStatus, [], [], "darwin", undefined, [], {
    version: "0.10.5",
    state: "ready",
    indexedFiles: 42,
    watcherReady: true,
    contentIndex: true,
    sharedSidecar: true,
  });

  assert.match(output, /Workspace search:\n- backend FFF 0\.10\.5\n- ready/);
  assert.match(output, /42 indexed files · watcher ready/);
  assert.match(output, /content index enabled · shared sidecar connected/);
  assert.match(output, /frecency\/history session-only/);
});

test("doctor reports the preserved FFF startup failure", () => {
  const output = formatDoctor(sandboxStatus, [], [], "darwin", undefined, [], {
    version: "0.10.5",
    state: "error",
    indexedFiles: 0,
    watcherReady: false,
    contentIndex: true,
    sharedSidecar: false,
    error: "FFF sidecar unavailable: Bun executable not found",
  });

  assert.match(output, /error · FFF sidecar unavailable: Bun executable not found/);
});

test("gear commands are centrally registered and delegate to their services", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const calls: string[] = [];
  const pi = {
    registerCommand: (name: string, definition: { handler: (args: string, ctx: any) => Promise<void> }) => {
      commands.set(name, definition);
    },
    getActiveTools: () => ["researcher", "worker"],
    sendMessage: (message: { customType: string; content: string; display: boolean }, options: unknown) => {
      assert.equal(message.customType, COMMANDS.doctor);
      assert.equal(message.display, true);
      assert.equal(options, undefined);
      calls.push(`doctor:${message.content.split("\n")[0]}`);
    },
  } as unknown as ExtensionAPI;
  const services = {
    execution: { sandbox: { status: () => sandboxStatus } },
    lsp: { statuses: async (cwd: string) => { calls.push(`lsp:${cwd}`); return []; } },
    subagents: {
      settings: {
        configure: async (args: string) => { calls.push(`model:${args}`); },
        resolve: () => ({}),
        summaries: () => [],
        settingsError: () => undefined,
      },
    },
  } as unknown as CommandServices;
  const ctx = { cwd: "/workspace", ui: { notify: () => { assert.fail("doctor should render a custom message, not a notification"); } } };

  setupCommands(pi, services);

  assert.deepEqual([...commands.keys()].sort(), Object.values(COMMANDS).sort());
  assert.equal(commands.has("gear:subagent-inspect"), false);
  assert.equal(commands.has(COMMANDS.agents), true);
  await commands.get(COMMANDS.agentModel)?.handler("worker", ctx);
  await commands.get(COMMANDS.doctor)?.handler("", ctx);
  assert.deepEqual(calls, ["model:worker", "lsp:/workspace", "doctor:Sandbox: enabled"]);
});

test("gear:agents command delegates to runtime when services.runtime is provided", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const pi = {
    registerCommand: (name: string, definition: { handler: (args: string, ctx: any) => Promise<void> }) => {
      commands.set(name, definition);
    },
  } as unknown as ExtensionAPI;

  let deactivated = false;
  const mockRuntime = {
    discoveredAgents: [
      { agent: { id: "test-agent", label: "Test Agent" } },
    ],
    getActiveAgent: () => undefined,
    activateAgent: async () => {},
    deactivateAgent: () => { deactivated = true; },
  };

  const services = {
    execution: { sandbox: { status: () => sandboxStatus } },
    lsp: { statuses: async () => [] },
    subagents: { settings: { configure: async () => {}, resolve: () => ({}), summaries: () => [], settingsError: () => undefined } },
    runtime: mockRuntime,
  } as unknown as CommandServices;

  setupCommands(pi, services);

  assert.equal(commands.has(COMMANDS.agents), true);
  const cmd = commands.get(COMMANDS.agents);
  assert.ok(cmd);

  await cmd.handler("default", { ui: { notify: () => {}, setStatus: () => {} } });
  assert.equal(deactivated, true);
});
