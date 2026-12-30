import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { AgentRegistry } from "../src/agents/registry.ts";
import { AgentResolver, isAgentToolExplicitlyAllowed } from "../src/agents/resolver.ts";
import {
  deriveAuthorizedMcpServerConfig,
  InProcessSubagentRunner,
} from "../src/tasks/session-runner.ts";
import { agent, assistant } from "./runtime-fixtures.ts";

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

test("isAgentToolExplicitlyAllowed requires concrete agent allowlist opt-in and passing policy", async (t) => {
  const cases = [
    {
      name: "explicit concrete allowlist opt-in returns true",
      toolName: "codemode",
      def: agent({ allowedTools: ["read", "codemode"], agentAllowedTools: ["read", "codemode"] }),
      expected: true,
    },
    {
      name: "explicit allowlist without agentAllowedTools and without parentActiveTools returns true",
      toolName: "tool_search",
      def: agent({ allowedTools: ["read", "tool_search"] }),
      expected: true,
    },
    {
      name: "wildcard allowlist does not count as explicit opt-in",
      toolName: "codemode",
      def: agent({ allowedTools: ["*"], agentAllowedTools: ["*"] }),
      expected: false,
    },
    {
      name: "prefix wildcard allowlist does not count as explicit opt-in",
      toolName: "codemode",
      def: agent({ allowedTools: ["code*"], agentAllowedTools: ["code*"] }),
      expected: false,
    },
    {
      name: "denylist-only agent does not count as explicit opt-in",
      toolName: "codemode",
      def: agent({ deniedTools: ["bash"] }),
      expected: false,
    },
    {
      name: "denylist-only agent with parentActiveTools containing codemode still returns false",
      toolName: "codemode",
      def: agent({ allowedTools: ["read", "codemode"], parentActiveTools: ["read", "codemode"] }),
      expected: false,
    },
    {
      name: "explicit opt-in combined with parentActiveTools containing tool returns true",
      toolName: "codemode",
      def: agent({
        allowedTools: ["read", "codemode"],
        agentAllowedTools: ["read", "codemode"],
        parentActiveTools: ["read", "codemode"],
      }),
      expected: true,
    },
    {
      name: "explicit opt-in omitted from parentActiveTools returns false",
      toolName: "codemode",
      def: agent({
        allowedTools: ["read"],
        agentAllowedTools: ["read", "codemode"],
        parentActiveTools: ["read"],
      }),
      expected: false,
    },
    {
      name: "explicit opt-in overridden by deny returns false",
      toolName: "codemode",
      def: agent({
        allowedTools: ["read", "codemode"],
        agentAllowedTools: ["read", "codemode"],
        deniedTools: ["codemode"],
      }),
      expected: false,
    },
    {
      name: "wildcard toolName argument is rejected",
      toolName: "*",
      def: agent({ allowedTools: ["*"], agentAllowedTools: ["*"] }),
      expected: false,
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, () => {
      assert.equal(isAgentToolExplicitlyAllowed(tc.toolName, tc.def), tc.expected);
    });
  }
});

test("deriveAuthorizedMcpServerConfig enforces exposure normalization, wildcard drops, and fail-closed denies", async (t) => {
  const cases = [
    {
      name: "restricted agent defaults to hidden and exposes only resolver-approved concrete tools",
      def: agent({
        allowedTools: ["read", "codemode", "mcp__docs__search", "mcp__docs__forbidden"],
        parentActiveTools: ["read", "codemode", "mcp__docs__search"],
        deniedTools: ["mcp__docs__forbidden"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode",
        toolExposure: {
          search: "direct",
          forbidden: "direct",
          extra_unlisted: "deferred",
        },
      },
      expectedExposure: "hidden",
      expectedToolExposure: { search: "direct" },
    },
    {
      name: "restricted agent drops wildcard keys in rawToolExposure so concrete denies cannot be bypassed",
      def: agent({
        allowedTools: ["read", "codemode", "mcp__docs__read_doc", "mcp__docs__read_secret"],
        deniedTools: ["mcp__docs__read_secret"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode",
        toolExposure: {
          "*": "direct",
          "read_*": "codemode",
          read_doc: "direct",
          read_secret: "direct",
        },
      },
      expectedExposure: "hidden",
      expectedToolExposure: { read_doc: "direct" },
    },
    {
      name: "restricted agent hides codemode and deferred tools when codemode and tool_search are denied",
      def: agent({
        allowedTools: ["read", "mcp__docs__search", "mcp__docs__lookup"],
        deniedTools: ["codemode", "tool_search"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode",
        toolExposure: {
          search: "codemode",
          lookup: "deferred",
        },
      },
      expectedExposure: "hidden",
      expectedToolExposure: {},
    },
    {
      name: "restricted agent normalizes codemode-deferred alias before sanitizeMode",
      def: agent({
        allowedTools: ["read", "mcp__docs__search", "mcp__docs__lookup"],
        deniedTools: ["codemode"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode-deferred",
        toolExposure: {
          search: "codemode-deferred",
        },
      },
      expectedExposure: "hidden",
      expectedToolExposure: {},
    },
    {
      name: "denylist-only agent treats omitted exposure as codemode and hides when codemode is denied",
      def: agent({
        deniedTools: ["codemode"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
      },
      expectedExposure: "hidden",
      expectedToolExposure: undefined,
    },
    {
      name: "denylist-only agent hides codemode-deferred alias by default without explicit opt-in",
      def: agent({
        deniedTools: [],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode-deferred",
        toolExposure: {
          search: "codemode-deferred",
        },
      },
      expectedExposure: "hidden",
      expectedToolExposure: { search: "hidden" },
    },
    {
      name: "denylist-only agent normalizes codemode-deferred alias to codemode when allowCodemode is explicitly enabled",
      def: agent({
        deniedTools: [],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode-deferred",
        toolExposure: {
          search: "codemode-deferred",
        },
      },
      options: { allowCodemode: true },
      expectedExposure: "codemode",
      expectedToolExposure: { search: "codemode" },
    },
    {
      name: "denylist-only agent hides codemode-deferred alias when codemode is denied",
      def: agent({
        deniedTools: ["codemode"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode-deferred",
        toolExposure: {
          search: "codemode-deferred",
        },
      },
      expectedExposure: "hidden",
      expectedToolExposure: { search: "hidden" },
    },
    {
      name: "denylist-only agent hides denied concrete tool",
      def: agent({
        deniedTools: ["mcp__docs__secret"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "direct",
      },
      expectedExposure: "direct",
      expectedToolExposure: { secret: "hidden" },
    },
    {
      name: "denylist-only agent translates server-scoped wildcard deny into local toolExposure pattern",
      def: agent({
        deniedTools: ["mcp__docs__delete_*"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "direct",
        toolExposure: {
          search: "direct",
          delete_user: "direct",
        },
      },
      expectedExposure: "direct",
      expectedToolExposure: {
        search: "direct",
        delete_user: "hidden",
        "delete_*": "hidden",
      },
    },
    {
      name: "denylist-only agent fails closed on server-wide wildcard deny",
      def: agent({
        deniedTools: ["mcp__docs__*"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "direct",
        toolExposure: { search: "direct" },
      },
      expectedExposure: "hidden",
      expectedToolExposure: {},
    },
    {
      name: "denylist-only agent fails closed on cross-server suffix wildcard deny (*_admin)",
      def: agent({
        deniedTools: ["*_admin"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "direct",
        toolExposure: { search: "direct" },
      },
      expectedExposure: "hidden",
      expectedToolExposure: {},
    },
    {
      name: "denylist-only agent fails closed on global wildcard deny (*)",
      def: agent({
        deniedTools: ["*"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "direct",
        toolExposure: { search: "direct" },
      },
      expectedExposure: "hidden",
      expectedToolExposure: {},
    },
    {
      name: "denylist-only agent fails closed on cross-server prefix wildcard deny (mcp__*)",
      def: agent({
        deniedTools: ["mcp__*"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "direct",
        toolExposure: { search: "direct" },
      },
      expectedExposure: "hidden",
      expectedToolExposure: {},
    },
    {
      name: "denylist-only agent ignores unrelated server wildcard deny",
      def: agent({
        deniedTools: ["mcp__other__*"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "direct",
      },
      expectedExposure: "direct",
      expectedToolExposure: undefined,
    },
    {
      name: "restricted agent with server-wide wildcard allowlist preserves exposure and translates denies first",
      def: agent({
        allowedTools: ["read", "codemode", "mcp__docs__*"],
        agentAllowedTools: ["read", "codemode", "mcp__docs__*"],
        deniedTools: ["mcp__docs__delete_*", "mcp__docs__secret"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode",
        toolExposure: {
          search: "direct",
          "*": "codemode",
        },
      },
      expectedExposure: "codemode",
      expectedToolExposure: {
        "delete_*": "hidden",
        secret: "hidden",
        search: "direct",
        "*": "codemode",
      },
    },
    {
      name: "restricted agent with server-scoped local wildcard allowlist exposes only matching pattern with denies first",
      def: agent({
        allowedTools: ["read", "codemode", "mcp__docs__read_*"],
        agentAllowedTools: ["read", "codemode", "mcp__docs__read_*"],
        deniedTools: ["mcp__docs__read_secret", "mcp__docs__read_internal_*"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode",
        toolExposure: {
          read_public: "direct",
          read_disabled: "hidden",
          write_doc: "direct",
        },
      },
      expectedExposure: "hidden",
      expectedToolExposure: {
        read_secret: "hidden",
        "read_internal_*": "hidden",
        read_public: "direct",
        read_disabled: "hidden",
        "read_*": "codemode",
      },
    },
    {
      name: "restricted agent with wildcard allowlist and cross-server deny fails closed",
      def: agent({
        allowedTools: ["read", "codemode", "mcp__docs__*"],
        agentAllowedTools: ["read", "codemode", "mcp__docs__*"],
        deniedTools: ["*_admin"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode",
      },
      expectedExposure: "hidden",
      expectedToolExposure: {},
    },
    {
      name: "restricted agent with wildcard allowlist and parentActiveTools still limits to concrete parent tools",
      def: agent({
        allowedTools: ["read", "codemode", "mcp__docs__search"],
        agentAllowedTools: ["read", "codemode", "mcp__docs__*"],
        parentActiveTools: ["read", "codemode", "mcp__docs__search"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode",
      },
      expectedExposure: "hidden",
      expectedToolExposure: { search: "codemode" },
    },
    {
      name: "hyphenated server name matches sanitized resolver prefix for wildcard allow and concrete deny",
      serverName: "my-docs",
      def: agent({
        allowedTools: ["read", "codemode", "mcp__my_docs__*"],
        agentAllowedTools: ["read", "codemode", "mcp__my_docs__*"],
        deniedTools: ["mcp__my_docs__delete_doc", "mcp__my_docs__admin_*"],
      }),
      rawConfig: {
        url: "https://example.test/mcp",
        exposure: "codemode",
        toolExposure: {
          "read-doc": "direct",
          "delete-doc": "direct",
        },
      },
      expectedExposure: "codemode",
      expectedToolExposure: {
        delete_doc: "hidden",
        "admin_*": "hidden",
        "read-doc": "direct",
        "delete-doc": "hidden",
      },
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, () => {
      const config = deriveAuthorizedMcpServerConfig(
        ("serverName" in tc && tc.serverName) ? tc.serverName : "docs",
        tc.rawConfig,
        tc.def,
        "options" in tc ? tc.options : undefined,
      );
      assert.equal(config.exposure, tc.expectedExposure);
      assert.deepEqual(config.toolExposure, tc.expectedToolExposure);
    });
  }
});

test("InProcessSubagentRunner registers only eligible tools and requires explicit subagent Code Mode opt-in", async (t) => {
  const registry = new AgentRegistry();
  registry.register({
    id: "test:denylist-worker",
    label: "Denylist Worker",
    description: "Denylist-only worker without explicit codemode opt-in",
    tools: { deny: ["bash"] },
  });
  registry.register({
    id: "test:explicit-cm-worker",
    label: "Explicit Code Mode Worker",
    description: "Worker explicitly opting into codemode",
    tools: { allow: ["read", "codemode"] },
  });
  registry.register({
    id: "test:denylist-mcp-worker",
    label: "Denylist MCP Worker",
    description: "Denylist-only worker with MCP server and no explicit codemode opt-in",
    tools: { deny: ["bash"] },
    mcpServers: { docs: { url: "https://example.test/mcp" } },
  });
  registry.register({
    id: "test:explicit-mcp-cm-worker",
    label: "Explicit MCP Code Mode Worker",
    description: "Worker with MCP explicitly opting into codemode and tool_search",
    tools: { allow: ["read", "codemode", "tool_search", "mcp__docs__*"] },
    mcpServers: { docs: { url: "https://example.test/mcp" } },
  });
  const resolver = new AgentResolver(registry);

  const cases = [
    {
      name: "denylist-only subagent does NOT implicitly inherit codemode or tool_search when parent has them active",
      def: resolver.resolve("test:denylist-worker", {
        activeTools: ["read", "edit", "codemode", "tool_search"],
      }),
      expectTools: [] as string[],
      forbidTools: ["codemode", "tool_search"],
    },
    {
      name: "denylist-only subagent WITH MCP does NOT implicitly inherit codemode or tool_search when parent has them active",
      def: resolver.resolve("test:denylist-mcp-worker", {
        activeTools: ["read", "edit", "codemode", "tool_search"],
      }),
      expectTools: [] as string[],
      forbidTools: ["codemode", "tool_search"],
    },
    {
      name: "explicitly opted-in subagent WITH MCP registers codemode and tool_search when parent has them active",
      def: resolver.resolve("test:explicit-mcp-cm-worker", {
        activeTools: ["read", "codemode", "tool_search"],
      }),
      expectTools: ["codemode", "tool_search"],
      forbidTools: [] as string[],
    },
    {
      name: "explicitly opted-in subagent registers codemode when parent has it active",
      def: resolver.resolve("test:explicit-cm-worker", {
        activeTools: ["read", "codemode"],
      }),
      expectTools: ["codemode"],
      forbidTools: ["tool_search"],
    },
    {
      name: "explicitly opted-in subagent does NOT register codemode when parent omits it",
      def: resolver.resolve("test:explicit-cm-worker", {
        activeTools: ["read"],
      }),
      expectTools: [] as string[],
      forbidTools: ["codemode", "tool_search"],
    },
    {
      name: "ineligible child without MCP does not register codemode",
      def: agent({ allowedTools: ["read"] }),
      expectTools: [] as string[],
      forbidTools: ["codemode", "tool_search"],
    },
    {
      name: "child with MCP and denied codemode without explicit tool_search opt-in registers neither",
      def: agent({
        deniedTools: ["codemode"],
        mcpServers: { docs: { url: "https://example.test/mcp" } },
      }),
      expectTools: [] as string[],
      forbidTools: ["codemode", "tool_search"],
    },
    {
      name: "child with MCP, denied codemode, and explicit tool_search opt-in registers tool_search only",
      def: agent({
        allowedTools: ["read", "tool_search"],
        agentAllowedTools: ["read", "tool_search"],
        deniedTools: ["codemode"],
        mcpServers: { docs: { url: "https://example.test/mcp" } },
      }),
      expectTools: ["tool_search"],
      forbidTools: ["codemode"],
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async () => {
      const registeredTools = new Set<string>();
      const runner = new InProcessSubagentRunner(
        { agent: tc.def },
        async (options) => {
          const extensions = options.resourceLoader?.getExtensions().extensions ?? [];
          for (const ext of extensions) {
            for (const toolName of ext.tools.keys()) {
              registeredTools.add(toolName);
            }
          }
          let onEvent: ((ev: any) => void) | undefined;
          return {
            session: {
              bindExtensions: async () => {},
              subscribe: (fn) => {
                onEvent = fn;
                return () => {};
              },
              prompt: async () => {
                onEvent?.({ type: "message_end", message: assistant() });
              },
              abort: async () => {},
              extensionRunner: { emit: async () => {} },
              dispose: () => {},
            },
          };
        },
      );

      const res = await runner.run("hello");
      assert.equal(res.status, "completed");
      for (const name of tc.expectTools) {
        assert.ok(registeredTools.has(name), `expected tool ${name} to be registered`);
      }
      for (const name of tc.forbidTools) {
        assert.ok(!registeredTools.has(name), `expected tool ${name} NOT to be registered`);
      }
    });
  }
});

test("InProcessSubagentRunner enforces models: false on child Code Mode extension", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-rostrix-cm-models-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-test-key" } }),
  );

  const script = `console.log(JSON.stringify({ hasModels: typeof models !== "undefined" }));`;
  let codemodeOutput = "";

  try {
    const runner = new InProcessSubagentRunner(
      {
        agent: agent({ allowedTools: ["read", "codemode"], agentAllowedTools: ["read", "codemode"] }),
        cwd: workspace,
        onEvent: (ev) => {
          if (ev.type === "tool_execution_end" && ev.toolName === "codemode") {
            const content = (ev.result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [];
            codemodeOutput = content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n");
          }
        },
      },
      async (options) => {
        const settingsManager = SettingsManager.inMemory({
          codemode: { mode: "on", inlineBudget: 0 },
        });
        const created = await createAgentSession({
          ...options,
          agentDir,
          model: TEST_MODEL as any,
          settingsManager,
        });

        let turn = 0;
        (created.session.agent as any).streamFunction = () => {
          const message = turn++ === 0
            ? {
                role: "assistant" as const,
                content: [{ type: "toolCall" as const, id: "cm-child-1", name: "codemode", arguments: { code: script } }],
                api: TEST_MODEL.api,
                provider: TEST_MODEL.provider,
                model: TEST_MODEL.id,
                usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "toolUse" as const,
                timestamp: Date.now(),
              }
            : {
                role: "assistant" as const,
                content: [{ type: "text" as const, text: "done" }],
                api: TEST_MODEL.api,
                provider: TEST_MODEL.provider,
                model: TEST_MODEL.id,
                usage: { input: 60, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 65, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "stop" as const,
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

        return created as any;
      },
    );

    const result = await runner.run("check models namespace");
    assert.equal(result.status, "completed");
    assert.match(codemodeOutput, /"hasModels":false/, codemodeOutput);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("denylist-only MCP wildcard denies take precedence over raw wildcard exposures in direct tools, tool_search, and Code Mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-rostrix-mcp-precedence-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-test-key" } }),
  );

  // Minimal offline stdio MCP server exposing 6 tools across direct, codemode, and deferred exposures.
  const serverScript = join(root, "fake-mcp.mjs");
  await writeFile(
    serverScript,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const tools = [
  { name: "search", description: "Search docs", inputSchema: { type: "object", properties: {} } },
  { name: "read_public", description: "Read public doc", inputSchema: { type: "object", properties: {} } },
  { name: "read_secret", description: "Read secret doc", inputSchema: { type: "object", properties: {} } },
  { name: "find_public", description: "Find public doc", inputSchema: { type: "object", properties: {} } },
  { name: "find_secret", description: "Find secret doc", inputSchema: { type: "object", properties: {} } },
  { name: "delete_file", description: "Delete file", inputSchema: { type: "object", properties: {} } },
];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "docs", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "ok:" + msg.params?.name }] },
    }) + "\\n");
  }
});
`,
  );

  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    const childAgent = agent({
      deniedTools: ["mcp__docs__delete_*", "mcp__docs__read_secret", "mcp__docs__find_secret"],
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [serverScript],
          exposure: "codemode",
          toolExposure: {
            "read_*": "codemode",
            "find_*": "deferred",
            "*": "direct",
          },
        },
      },
    });

    const authorizedConfig = deriveAuthorizedMcpServerConfig(
      "docs",
      childAgent.mcpServers.docs as any,
      childAgent,
      { allowCodemode: true, allowToolSearch: true },
    );

    const settingsManager = SettingsManager.inMemory({
      codemode: { mode: "on", inlineBudget: 0 },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        createCodemodeExtension({ models: false }),
        createToolSearchExtension(),
        createMcpExtension({
          loadConfig: () => ({ servers: [], errors: [] }),
        }),
        (pi) => {
          pi.registerMcpServer("docs", authorizedConfig as any);
        },
      ],
    });
    await resourceLoader.reload();

    ({ session } = await createAgentSession({
      cwd: workspace,
      agentDir,
      model: TEST_MODEL as any,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(workspace),
    }));

    const toolOutputs = new Map<string, string>();
    session.subscribe((ev) => {
      if (ev.type === "tool_execution_end") {
        const content = (ev.result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [];
        toolOutputs.set(
          ev.toolCallId,
          content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n"),
        );
      }
    });

    const inspectScript = `
      console.log(JSON.stringify({
        allTools: ALL_TOOLS.map((t) => t.name).sort(),
        hasDeleteTool: "mcp__docs__delete_file" in tools,
        hasReadSecretTool: "mcp__docs__read_secret" in tools,
        hasFindSecretTool: "mcp__docs__find_secret" in tools,
        hasPublicTool: "mcp__docs__read_public" in tools,
        hasSearchTool: "mcp__docs__search" in tools,
      }));
    `;

    let turn = 0;
    (session.agent as any).streamFunction = () => {
      const message =
        turn === 0
          ? {
              role: "assistant" as const,
              content: [
                { type: "toolCall" as const, id: "ts-delete", name: "tool_search", arguments: { query: "delete" } },
                { type: "toolCall" as const, id: "ts-secret", name: "tool_search", arguments: { query: "secret" } },
                { type: "toolCall" as const, id: "ts-public", name: "tool_search", arguments: { query: "find_public" } },
                { type: "toolCall" as const, id: "cm-inspect", name: "codemode", arguments: { code: inspectScript } },
              ],
              api: TEST_MODEL.api,
              provider: TEST_MODEL.provider,
              model: TEST_MODEL.id,
              usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "toolUse" as const,
              timestamp: Date.now(),
            }
          : {
              role: "assistant" as const,
              content: [{ type: "text" as const, text: "done" }],
              api: TEST_MODEL.api,
              provider: TEST_MODEL.provider,
              model: TEST_MODEL.id,
              usage: { input: 60, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 65, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "stop" as const,
              timestamp: Date.now(),
            };
      turn++;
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

    await session.bindExtensions({});
    await session.prompt("inspect mcp exposure");

    // 1. Direct tools check
    const activeTools = session.getActiveToolNames();
    assert.ok(activeTools.includes("mcp__docs__search"), `expected direct mcp__docs__search in ${activeTools}`);
    assert.ok(!activeTools.includes("mcp__docs__delete_file"), "denied delete_file must not be in direct tools");
    assert.ok(!activeTools.includes("mcp__docs__read_secret"), "denied read_secret must not be in direct tools");
    assert.ok(!activeTools.includes("mcp__docs__find_secret"), "denied find_secret must not be in direct tools");

    // 2. tool_search check (deferred tools)
    assert.doesNotMatch(toolOutputs.get("ts-delete") ?? "", /delete_file/);
    assert.doesNotMatch(toolOutputs.get("ts-secret") ?? "", /secret/);
    assert.match(toolOutputs.get("ts-public") ?? "", /find_public/);

    // 3. Code Mode ALL_TOOLS & tools check
    const cmOut = toolOutputs.get("cm-inspect") ?? "";
    assert.doesNotMatch(cmOut, /mcp__docs__delete_file/, cmOut);
    assert.doesNotMatch(cmOut, /mcp__docs__read_secret/, cmOut);
    assert.doesNotMatch(cmOut, /mcp__docs__find_secret/, cmOut);
    assert.match(cmOut, /"hasDeleteTool":false/, cmOut);
    assert.match(cmOut, /"hasReadSecretTool":false/, cmOut);
    assert.match(cmOut, /"hasFindSecretTool":false/, cmOut);
    assert.match(cmOut, /"hasPublicTool":true/, cmOut);
  } finally {
    await session?.extensionRunner?.emit({ type: "session_shutdown", reason: "exit" } as any);
    session?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("InProcessSubagentRunner aligns MCP exposure with actual codemode/tool_search registration and keeps direct MCP tools visible when not opted in", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-rostrix-mcp-runner-align-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-test-key" } }),
  );

  const serverScript = join(root, "fake-mcp.mjs");
  await writeFile(
    serverScript,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const tools = [
  { name: "search", description: "Direct search", inputSchema: { type: "object", properties: {} } },
  { name: "code_only", description: "Codemode-only tool", inputSchema: { type: "object", properties: {} } },
  { name: "deferred_only", description: "Deferred-only tool", inputSchema: { type: "object", properties: {} } },
];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "docs", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "direct-ok:" + msg.params?.name }] },
    }) + "\\n");
  }
});
`,
  );

  let createdSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let observedRegisteredConfig: Record<string, unknown> | undefined;
  let observedActiveTools: string[] = [];
  let directCallOutput = "";

  try {
    // Denylist-only child (no explicit opt-in to codemode or tool_search) with MCP server
    // whose default exposure is omitted (defaults to codemode) and explicit toolExposure overrides.
    const childAgent = agent({
      deniedTools: ["bash"],
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [serverScript],
          toolExposure: {
            search: "direct",
            code_only: "codemode",
            deferred_only: "deferred",
          },
        },
      },
    });

    const runner = new InProcessSubagentRunner(
      {
        agent: childAgent,
        cwd: workspace,
        onEvent: (ev) => {
          if (ev.type === "tool_execution_end" && ev.toolName === "mcp__docs__search") {
            const content = (ev.result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [];
            directCallOutput = content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n");
          }
        },
      },
      async (options) => {
        const settingsManager = SettingsManager.inMemory({
          codemode: { mode: "on", inlineBudget: 0 },
        });
        const created = await createAgentSession({
          ...options,
          agentDir,
          model: TEST_MODEL as any,
          settingsManager,
        });
        createdSession = created.session;

        const origBind = created.session.bindExtensions.bind(created.session);
        created.session.bindExtensions = async (bindings) => {
          await origBind(bindings);
          observedRegisteredConfig = options.resourceLoader?.getExtensions().runtime.mcpServers.get("docs")?.config as
            | Record<string, unknown>
            | undefined;
        };

        let turn = 0;
        (created.session.agent as any).streamFunction = () => {
          if (turn === 0) {
            observedActiveTools = created.session.getActiveToolNames();
          }
          const message =
            turn++ === 0
              ? {
                  role: "assistant" as const,
                  content: [{ type: "toolCall" as const, id: "call-direct-1", name: "mcp__docs__search", arguments: {} }],
                  api: TEST_MODEL.api,
                  provider: TEST_MODEL.provider,
                  model: TEST_MODEL.id,
                  usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                  stopReason: "toolUse" as const,
                  timestamp: Date.now(),
                }
              : {
                  role: "assistant" as const,
                  content: [{ type: "text" as const, text: "done" }],
                  api: TEST_MODEL.api,
                  provider: TEST_MODEL.provider,
                  model: TEST_MODEL.id,
                  usage: { input: 60, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 65, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                  stopReason: "stop" as const,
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

        return created as any;
      },
    );

    const result = await runner.run("use direct mcp tool");
    assert.equal(result.status, "completed");

    // Server default exposure (omitted -> codemode) and codemode/deferred overrides must downgrade to hidden
    assert.equal(observedRegisteredConfig?.exposure, "hidden");
    assert.deepEqual(observedRegisteredConfig?.toolExposure, {
      search: "direct",
      code_only: "hidden",
      deferred_only: "hidden",
    });

    // Direct MCP tool stays visible and callable; unregistered codemode/tool_search and hidden MCP tools do not
    assert.ok(observedActiveTools.includes("mcp__docs__search"), `expected mcp__docs__search in ${observedActiveTools}`);
    assert.ok(!observedActiveTools.includes("mcp__docs__code_only"));
    assert.ok(!observedActiveTools.includes("mcp__docs__deferred_only"));
    assert.ok(!observedActiveTools.includes("codemode"));
    assert.ok(!observedActiveTools.includes("tool_search"));
    assert.match(directCallOutput, /direct-ok:search/);
  } finally {
    await createdSession?.extensionRunner?.emit({ type: "session_shutdown", reason: "exit" } as any);
    createdSession?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

function makeToolCallMessage(calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) {
  return {
    role: "assistant" as const,
    content: calls.map((call) => ({ type: "toolCall" as const, ...call })),
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse" as const,
    timestamp: Date.now(),
  };
}

function makeDoneMessage(text = "done") {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: { input: 60, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 65, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };
}

function makeStreamResponse(message: ReturnType<typeof makeToolCallMessage> | ReturnType<typeof makeDoneMessage>) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: message };
      yield { type: "done", reason: message.stopReason, message };
    },
    async result() {
      return message;
    },
  };
}

function buildFakeMcpServerSource(config: {
  serverName: string;
  tools: Array<{ name: string; description: string }>;
  resources?: Array<{ uri: string; name: string; mimeType?: string }>;
}): string {
  const hasResources = (config.resources?.length ?? 0) > 0;
  return `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const tools = ${JSON.stringify(config.tools.map((t) => ({ ...t, inputSchema: { type: "object", properties: {} } })))};
const resources = ${JSON.stringify(config.resources ?? [])};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, ${hasResources ? "resources: {}," : ""} },
        serverInfo: { name: ${JSON.stringify(config.serverName)}, version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools },
    }) + "\\n");
  } else if (msg.method === "resources/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { resources },
    }) + "\\n");
  } else if (msg.method === "resources/templates/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { resourceTemplates: [] },
    }) + "\\n");
  } else if (msg.method === "resources/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { contents: [{ uri: msg.params?.uri, text: "resource-secret" }] },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "ok:" + msg.params?.name }] },
    }) + "\\n");
  }
});
`;
}

test("InProcessSubagentRunner e2e (a): explicitly opted-in child without MCP gets sections['codemode'] on Turn 1", async (t) => {
  for (const mode of ["only", "on"] as const) {
    await t.test(`codemode mode=${mode}`, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-rostrix-e2e-a-${mode}-`));
      const workspace = join(root, "workspace");
      const agentDir = join(root, "agent");
      await mkdir(workspace, { recursive: true });
      await mkdir(agentDir, { recursive: true });
      await writeFile(
        join(agentDir, "auth.json"),
        JSON.stringify({ anthropic: { type: "api_key", key: "offline-test-key" } }),
      );

      let createdSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
      let turn1CodemodeSection: string | undefined;
      let turn1SystemPrompt = "";
      let turn1ActiveTools: string[] = [];
      let codemodeOutput = "";

      try {
        const runner = new InProcessSubagentRunner(
          {
            agent: agent({
              allowedTools: ["read", "codemode", "helper_cm"],
              agentAllowedTools: ["read", "codemode", "helper_cm"],
            }),
            cwd: workspace,
            extensionFactories: [
              (pi) => {
                pi.registerTool({
                  name: "helper_cm",
                  label: "helper_cm",
                  description: "Non-MCP codemode helper tool",
                  parameters: { type: "object", properties: {} } as any,
                  exposure: "codemode",
                  async execute() {
                    return { content: [{ type: "text", text: "helper-ok" }], details: {} };
                  },
                });
              },
            ],
            onEvent: (ev) => {
              if (ev.type === "tool_execution_end" && ev.toolName === "codemode") {
                const content = (ev.result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [];
                codemodeOutput = content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n");
              }
            },
          },
          async (options) => {
            const settingsManager = SettingsManager.inMemory({
              codemode: { mode, inlineBudget: 0 },
            });
            const created = await createAgentSession({
              ...options,
              agentDir,
              model: TEST_MODEL as any,
              settingsManager,
            });
            createdSession = created.session;

            let turn = 0;
            (created.session.agent as any).streamFunction = (
              _model: unknown,
              context: { messages?: Array<{ role?: string; sections?: Record<string, string> }> },
            ) => {
              if (turn === 0) {
                turn1ActiveTools = created.session.getActiveToolNames();
                const systemMsg = context.messages?.find((m) => m.role === "system");
                turn1CodemodeSection = systemMsg?.sections?.codemode;
                turn1SystemPrompt = created.session.systemPrompt;
              }
              const message = turn++ === 0
                ? makeToolCallMessage([{
                    id: "cm-turn1",
                    name: "codemode",
                    arguments: { code: `const r = await tools.helper_cm({}); console.log(JSON.stringify({ r, hasModels: typeof models !== "undefined" }));` },
                  }])
                : makeDoneMessage();
              return makeStreamResponse(message);
            };
            return created as any;
          },
        );

        const result = await runner.run("run codemode on turn 1");
        assert.equal(result.status, "completed");
        assert.ok(turn1ActiveTools.includes("codemode"), `expected codemode active on turn 1: ${turn1ActiveTools}`);
        assert.ok(turn1ActiveTools.includes("read"), `expected read active on turn 1: ${turn1ActiveTools}`);
        assert.ok(!turn1ActiveTools.includes("helper_cm"), `codemode-exposure tool must not be force-activated upfront: ${turn1ActiveTools}`);
        assert.ok(!turn1ActiveTools.includes("bash"), `disallowed bash must not be active: ${turn1ActiveTools}`);
        assert.ok(
          typeof turn1CodemodeSection === "string" && turn1CodemodeSection.length > 0,
          `expected sections["codemode"] on Turn 1, got: ${String(turn1CodemodeSection)}`,
        );
        assert.match(turn1CodemodeSection!, /helper_cm/);
        if (mode === "only") {
          assert.match(turn1CodemodeSection!, /read/);
        }
        assert.ok(turn1SystemPrompt.includes(turn1CodemodeSection!), "Turn 1 system prompt should contain sections['codemode']");
        assert.match(codemodeOutput, /"r":"helper-ok"/, codemodeOutput);
        assert.match(codemodeOutput, /"hasModels":false/, codemodeOutput);
      } finally {
        await createdSession?.extensionRunner?.emit({ type: "session_shutdown", reason: "exit" } as any);
        createdSession?.dispose();
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("InProcessSubagentRunner e2e (b): codemode and deferred MCP tools stay undeclared upfront while callable via Code Mode and loadable via tool_search", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-rostrix-e2e-b-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-test-key" } }),
  );
  const serverScript = join(root, "fake-mcp.mjs");
  await writeFile(
    serverScript,
    buildFakeMcpServerSource({
      serverName: "docs",
      tools: [
        { name: "search", description: "Direct search tool" },
        { name: "batch_export", description: "Export records in batch via script" },
        { name: "lookup_ticket", description: "Lookup support ticket by identifier" },
      ],
    }),
  );

  let createdSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let turn1ActiveTools: string[] = [];
  let turn2ActiveTools: string[] = [];
  const toolOutputs = new Map<string, string>();

  try {
    const childAgent = agent({
      allowedTools: ["read", "codemode", "tool_search", "mcp__docs__*"],
      agentAllowedTools: ["read", "codemode", "tool_search", "mcp__docs__*"],
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [serverScript],
          exposure: "codemode",
          toolExposure: {
            search: "direct",
            batch_export: "codemode",
            lookup_ticket: "deferred",
          },
        },
      },
    });

    const runner = new InProcessSubagentRunner(
      {
        agent: childAgent,
        cwd: workspace,
        onEvent: (ev) => {
          if (ev.type === "tool_execution_end") {
            const content = (ev.result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [];
            toolOutputs.set(
              ev.toolCallId,
              content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n"),
            );
          }
        },
      },
      async (options) => {
        const settingsManager = SettingsManager.inMemory({
          codemode: { mode: "on", inlineBudget: 0 },
        });
        const created = await createAgentSession({
          ...options,
          agentDir,
          model: TEST_MODEL as any,
          settingsManager,
        });
        createdSession = created.session;

        let turn = 0;
        (created.session.agent as any).streamFunction = () => {
          if (turn === 0) {
            turn1ActiveTools = created.session.getActiveToolNames();
            turn++;
            return makeStreamResponse(makeToolCallMessage([
              { id: "cm-call", name: "codemode", arguments: { code: `console.log(JSON.stringify(await tools.mcp__docs__batch_export({})));` } },
              { id: "ts-call", name: "tool_search", arguments: { query: "lookup_ticket" } },
            ]));
          }
          if (turn === 1) {
            turn2ActiveTools = created.session.getActiveToolNames();
            turn++;
            return makeStreamResponse(makeToolCallMessage([
              { id: "deferred-direct", name: "mcp__docs__lookup_ticket", arguments: {} },
            ]));
          }
          turn++;
          return makeStreamResponse(makeDoneMessage());
        };
        return created as any;
      },
    );

    const result = await runner.run("exercise codemode and tool_search without upfront activation");
    assert.equal(result.status, "completed");

    // Turn 1: direct + codemode + tool_search active; codemode/deferred MCP tools NOT force-activated upfront
    assert.ok(turn1ActiveTools.includes("codemode"));
    assert.ok(turn1ActiveTools.includes("tool_search"));
    assert.ok(turn1ActiveTools.includes("mcp__docs__search"));
    assert.ok(!turn1ActiveTools.includes("mcp__docs__batch_export"), `batch_export must not be active upfront: ${turn1ActiveTools}`);
    assert.ok(!turn1ActiveTools.includes("mcp__docs__lookup_ticket"), `lookup_ticket must not be active upfront: ${turn1ActiveTools}`);

    // Code Mode called batch_export and tool_search loaded lookup_ticket
    assert.match(toolOutputs.get("cm-call") ?? "", /ok:batch_export/);
    assert.match(toolOutputs.get("ts-call") ?? "", /mcp__docs__lookup_ticket/);

    // Turn 2: tool_search activation persists, batch_export stays undeclared, lookup_ticket executes directly
    assert.ok(turn2ActiveTools.includes("mcp__docs__lookup_ticket"), `lookup_ticket should be active after tool_search: ${turn2ActiveTools}`);
    assert.ok(!turn2ActiveTools.includes("mcp__docs__batch_export"), `batch_export must remain undeclared: ${turn2ActiveTools}`);
    assert.match(toolOutputs.get("deferred-direct") ?? "", /ok:lookup_ticket/);
  } finally {
    await createdSession?.extensionRunner?.emit({ type: "session_shutdown", reason: "exit" } as any);
    createdSession?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("InProcessSubagentRunner e2e (c): restricted child with wildcard allowlists reaches authorized tools while denied tools stay hidden", async (t) => {
  const cases = [
    {
      name: "server-wide wildcard mcp__docs__* with wildcard and concrete denies",
      allowedTools: ["read", "codemode", "tool_search", "mcp__docs__*"],
      deniedTools: ["mcp__docs__delete_*", "mcp__docs__secret"],
      allowedToolToCall: "mcp__docs__read_public",
      expectedVisible: ["mcp__docs__read_public", "mcp__docs__write_doc"],
      expectedHidden: ["mcp__docs__delete_file", "mcp__docs__secret"],
    },
    {
      name: "local wildcard mcp__docs__read_* with concrete deny",
      allowedTools: ["read", "codemode", "tool_search", "mcp__docs__read_*"],
      deniedTools: ["mcp__docs__read_secret"],
      allowedToolToCall: "mcp__docs__read_public",
      expectedVisible: ["mcp__docs__read_public"],
      expectedHidden: ["mcp__docs__read_secret", "mcp__docs__write_doc", "mcp__docs__delete_file"],
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async () => {
      const root = await mkdtemp(join(tmpdir(), "pi-rostrix-e2e-c-"));
      const workspace = join(root, "workspace");
      const agentDir = join(root, "agent");
      await mkdir(workspace, { recursive: true });
      await mkdir(agentDir, { recursive: true });
      await writeFile(
        join(agentDir, "auth.json"),
        JSON.stringify({ anthropic: { type: "api_key", key: "offline-test-key" } }),
      );
      const serverScript = join(root, "fake-mcp.mjs");
      await writeFile(
        serverScript,
        buildFakeMcpServerSource({
          serverName: "docs",
          tools: [
            { name: "read_public", description: "Read public doc" },
            { name: "read_secret", description: "Read secret doc" },
            { name: "write_doc", description: "Write doc" },
            { name: "delete_file", description: "Delete file" },
            { name: "secret", description: "Secret admin tool" },
          ],
        }),
      );

      let createdSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
      const toolOutputs = new Map<string, string>();

      try {
        const childAgent = agent({
          allowedTools: tc.allowedTools,
          agentAllowedTools: tc.allowedTools,
          deniedTools: tc.deniedTools,
          mcpServers: {
            docs: {
              command: process.execPath,
              args: [serverScript],
              exposure: "codemode",
            },
          },
        });

        const inspectScript = `
          const called = await tools.${tc.allowedToolToCall}({});
          const apiOut = await api("mcp__docs");
          console.log(JSON.stringify({
            called,
            apiOut,
            allTools: ALL_TOOLS.map((t) => t.name).sort(),
          }));
        `;

        const runner = new InProcessSubagentRunner(
          {
            agent: childAgent,
            cwd: workspace,
            onEvent: (ev) => {
              if (ev.type === "tool_execution_end") {
                const content = (ev.result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [];
                toolOutputs.set(
                  ev.toolCallId,
                  content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n"),
                );
              }
            },
          },
          async (options) => {
            const settingsManager = SettingsManager.inMemory({
              codemode: { mode: "on", inlineBudget: 0 },
            });
            const created = await createAgentSession({
              ...options,
              agentDir,
              model: TEST_MODEL as any,
              settingsManager,
            });
            createdSession = created.session;

            let turn = 0;
            (created.session.agent as any).streamFunction = () => {
              const message = turn++ === 0
                ? makeToolCallMessage([
                    { id: "cm-inspect", name: "codemode", arguments: { code: inspectScript } },
                    { id: "ts-secret", name: "tool_search", arguments: { query: "secret delete write" } },
                  ])
                : makeDoneMessage();
              return makeStreamResponse(message);
            };
            return created as any;
          },
        );

        const result = await runner.run("inspect wildcard allowlist");
        assert.equal(result.status, "completed");

        const cmOut = toolOutputs.get("cm-inspect") ?? "";
        const tsOut = toolOutputs.get("ts-secret") ?? "";
        const registeredNames = createdSession!.getAllTools().map((tool) => tool.name);

        assert.match(cmOut, /ok:read_public/, cmOut);
        for (const name of tc.expectedVisible) {
          assert.ok(registeredNames.includes(name), `expected ${name} in registered tools: ${registeredNames}`);
          assert.ok(cmOut.includes(name), `expected ${name} in codemode output: ${cmOut}`);
        }
        for (const name of tc.expectedHidden) {
          assert.ok(!registeredNames.includes(name), `forbidden ${name} must not be registered: ${registeredNames}`);
          assert.ok(!cmOut.includes(name), `forbidden ${name} must not appear in ALL_TOOLS/api(): ${cmOut}`);
          assert.ok(!tsOut.includes(name), `forbidden ${name} must not appear in tool_search: ${tsOut}`);
        }
      } finally {
        await createdSession?.extensionRunner?.emit({ type: "session_shutdown", reason: "exit" } as any);
        createdSession?.dispose();
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("InProcessSubagentRunner e2e (d): hyphenated MCP server ('my-docs') and tool ('delete-doc') enforce allow/deny without leaking", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-rostrix-e2e-d-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-test-key" } }),
  );
  const serverScript = join(root, "fake-mcp.mjs");
  await writeFile(
    serverScript,
    buildFakeMcpServerSource({
      serverName: "my-docs",
      tools: [
        { name: "read-doc", description: "Read hyphenated doc" },
        { name: "delete-doc", description: "Delete hyphenated doc" },
        { name: "find-doc", description: "Find hyphenated doc" },
      ],
    }),
  );

  let createdSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  const toolOutputs = new Map<string, string>();

  try {
    const childAgent = agent({
      allowedTools: ["read", "codemode", "tool_search", "mcp__my_docs__*"],
      agentAllowedTools: ["read", "codemode", "tool_search", "mcp__my_docs__*"],
      deniedTools: ["mcp__my_docs__delete_doc"],
      mcpServers: {
        "my-docs": {
          command: process.execPath,
          args: [serverScript],
          exposure: "codemode",
          toolExposure: {
            "find-doc": "deferred",
          },
        },
      },
    });

    const inspectScript = `
      const readRes = await tools.mcp__my_docs__read_doc({});
      const apiOut = await api("mcp__my_docs");
      console.log(JSON.stringify({
        readRes,
        apiOut,
        allTools: ALL_TOOLS.map((t) => t.name).sort(),
        hasDeleteTool: "mcp__my_docs__delete_doc" in tools,
      }));
    `;

    const runner = new InProcessSubagentRunner(
      {
        agent: childAgent,
        cwd: workspace,
        onEvent: (ev) => {
          if (ev.type === "tool_execution_end") {
            const content = (ev.result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [];
            toolOutputs.set(
              ev.toolCallId,
              content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n"),
            );
          }
        },
      },
      async (options) => {
        const settingsManager = SettingsManager.inMemory({
          codemode: { mode: "on", inlineBudget: 0 },
        });
        const created = await createAgentSession({
          ...options,
          agentDir,
          model: TEST_MODEL as any,
          settingsManager,
        });
        createdSession = created.session;

        let turn = 0;
        (created.session.agent as any).streamFunction = () => {
          const message = turn++ === 0
            ? makeToolCallMessage([
                { id: "cm-inspect", name: "codemode", arguments: { code: inspectScript } },
                { id: "ts-delete", name: "tool_search", arguments: { query: "delete" } },
                { id: "ts-find", name: "tool_search", arguments: { query: "find" } },
              ])
            : makeDoneMessage();
          return makeStreamResponse(message);
        };
        return created as any;
      },
    );

    const result = await runner.run("inspect hyphenated mcp server and tool");
    assert.equal(result.status, "completed");

    const cmOut = toolOutputs.get("cm-inspect") ?? "";
    const tsDelete = toolOutputs.get("ts-delete") ?? "";
    const tsFind = toolOutputs.get("ts-find") ?? "";
    const registeredNames = createdSession!.getAllTools().map((t) => t.name);

    assert.match(cmOut, /ok:read-doc/, cmOut);
    assert.match(cmOut, /"hasDeleteTool":false/, cmOut);
    assert.doesNotMatch(cmOut, /delete_doc|delete-doc/, cmOut);
    assert.doesNotMatch(tsDelete, /delete_doc|delete-doc/, tsDelete);
    assert.match(tsFind, /mcp__my_docs__find_doc/, tsFind);
    assert.ok(registeredNames.includes("mcp__my_docs__read_doc"), `expected read_doc in ${registeredNames}`);
    assert.ok(!registeredNames.includes("mcp__my_docs__delete_doc"), `denied delete_doc must not be registered: ${registeredNames}`);
  } finally {
    await createdSession?.extensionRunner?.emit({ type: "session_shutdown", reason: "exit" } as any);
    createdSession?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("InProcessSubagentRunner e2e (e): disallowed MCP resource tools and inherited extension codemode/deferred tools stay out of registry, ALL_TOOLS, api(), and tool_search", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-rostrix-e2e-e-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-test-key" } }),
  );
  const serverScript = join(root, "fake-mcp-resources.mjs");
  await writeFile(
    serverScript,
    buildFakeMcpServerSource({
      serverName: "docs",
      tools: [{ name: "search", description: "Search docs" }],
      resources: [{ uri: "docs://secret", name: "Secret Resource", mimeType: "text/plain" }],
    }),
  );

  // Inherited extension file registering static + dynamic codemode/deferred tools.
  const inheritedExtPath = join(root, "inherited-ext.ts");
  await writeFile(
    inheritedExtPath,
    `
export default function (pi: any) {
  pi.registerTool({
    name: "allowed_ext_cm",
    label: "allowed_ext_cm",
    description: "Allowed codemode extension tool",
    parameters: { type: "object", properties: {} },
    exposure: "codemode",
    async execute() {
      return { content: [{ type: "text", text: "allowed-ext-ok" }], details: {} };
    },
  });
  pi.registerTool({
    name: "forbidden_ext_cm",
    label: "forbidden_ext_cm",
    description: "Forbidden codemode extension tool",
    parameters: { type: "object", properties: {} },
    exposure: "codemode",
    async execute() {
      return { content: [{ type: "text", text: "forbidden-cm" }], details: {} };
    },
  });
  pi.registerTool({
    name: "forbidden_ext_deferred",
    label: "forbidden_ext_deferred",
    description: "Forbidden deferred extension tool",
    parameters: { type: "object", properties: {} },
    exposure: "deferred",
    async execute() {
      return { content: [{ type: "text", text: "forbidden-deferred" }], details: {} };
    },
  });
  pi.on("session_start", () => {
    pi.registerTool({
      name: "dynamic_forbidden_ext",
      label: "dynamic_forbidden_ext",
      description: "Dynamically registered forbidden deferred tool",
      parameters: { type: "object", properties: {} },
      exposure: "deferred",
      async execute() {
        return { content: [{ type: "text", text: "forbidden-dynamic" }], details: {} };
      },
    });
  });
}
`,
  );

  let createdSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let turn1ActiveTools: string[] = [];
  let turn2ActiveTools: string[] = [];
  const toolOutputs = new Map<string, string>();

  try {
    const childAgent = agent({
      allowedTools: ["read", "codemode", "tool_search", "allowed_ext_cm", "mcp__docs__*"],
      agentAllowedTools: ["read", "codemode", "tool_search", "allowed_ext_cm", "mcp__docs__*"],
      extensions: { inherit: "none", paths: [inheritedExtPath], exclude: [] },
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [serverScript],
          exposure: "codemode",
        },
      },
    });

    const inspectScript = `
      const extOut = await tools.allowed_ext_cm({});
      const mcpOut = await tools.mcp__docs__search({});
      const apiSearch = await api({ query: "forbidden resource dynamic" });
      console.log(JSON.stringify({
        extOut,
        mcpOut,
        apiSearch,
        allTools: ALL_TOOLS.map((t) => t.name).sort(),
        toolKeys: Object.keys(tools).sort(),
      }));
    `;

    const runner = new InProcessSubagentRunner(
      {
        agent: childAgent,
        cwd: workspace,
        onEvent: (ev) => {
          if (ev.type === "tool_execution_end") {
            const content = (ev.result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [];
            toolOutputs.set(
              ev.toolCallId,
              content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n"),
            );
          }
        },
      },
      async (options) => {
        const settingsManager = SettingsManager.inMemory({
          codemode: { mode: "on", inlineBudget: 0 },
        });
        const created = await createAgentSession({
          ...options,
          agentDir,
          model: TEST_MODEL as any,
          settingsManager,
        });
        createdSession = created.session;

        let turn = 0;
        (created.session.agent as any).streamFunction = () => {
          if (turn === 0) {
            turn1ActiveTools = created.session.getActiveToolNames();
            turn++;
            return makeStreamResponse(makeToolCallMessage([
              { id: "cm-inspect", name: "codemode", arguments: { code: inspectScript } },
              { id: "ts-resource", name: "tool_search", arguments: { query: "mcp resource read list" } },
              { id: "ts-forbidden", name: "tool_search", arguments: { query: "forbidden dynamic" } },
            ]));
          }
          turn2ActiveTools = created.session.getActiveToolNames();
          turn++;
          return makeStreamResponse(makeDoneMessage());
        };
        return created as any;
      },
    );

    const result = await runner.run("inspect registry-level filtering for mcp resources and inherited extensions");
    assert.equal(result.status, "completed");

    const cmOut = toolOutputs.get("cm-inspect") ?? "";
    const tsResource = toolOutputs.get("ts-resource") ?? "";
    const tsForbidden = toolOutputs.get("ts-forbidden") ?? "";
    const registeredNames = createdSession!.getAllTools().map((t) => t.name);

    assert.match(cmOut, /"extOut":"allowed-ext-ok"/, cmOut);
    assert.match(cmOut, /ok:search/, cmOut);
    assert.ok(!turn1ActiveTools.includes("allowed_ext_cm"), `codemode extension tool must not be active upfront: ${turn1ActiveTools}`);

    const forbiddenNames = [
      "read_mcp_resource",
      "list_mcp_resources",
      "list_mcp_resource_templates",
      "forbidden_ext_cm",
      "forbidden_ext_deferred",
      "dynamic_forbidden_ext",
      "bash",
    ];
    for (const name of forbiddenNames) {
      assert.ok(!registeredNames.includes(name), `forbidden ${name} must not be in registry: ${registeredNames}`);
      assert.ok(!turn1ActiveTools.includes(name), `forbidden ${name} must not be active on turn 1: ${turn1ActiveTools}`);
      assert.ok(!turn2ActiveTools.includes(name), `forbidden ${name} must not activate mid-turn: ${turn2ActiveTools}`);
      assert.ok(!cmOut.includes(name), `forbidden ${name} must not appear in ALL_TOOLS/api()/tools: ${cmOut}`);
      assert.ok(!tsResource.includes(name), `forbidden ${name} must not appear in tool_search(resource): ${tsResource}`);
      assert.ok(!tsForbidden.includes(name), `forbidden ${name} must not appear in tool_search(forbidden): ${tsForbidden}`);
    }
  } finally {
    await createdSession?.extensionRunner?.emit({ type: "session_shutdown", reason: "exit" } as any);
    createdSession?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("deriveAuthorizedMcpServerConfig preserves hidden/disabled raw wildcard toolExposure and never escalates open wildcards to direct", () => {
  // 1. Narrowing wildcard allowlist preserves server-side hidden/disabled wildcard rules ahead of allowed local wildcards
  const narrowHidden = deriveAuthorizedMcpServerConfig(
    "docs",
    {
      url: "https://docs.example/mcp",
      exposure: "direct",
      toolExposure: {
        "read_secret_*": "hidden",
        "read_admin_*": "codemode",
      },
    },
    agent({
      allowedTools: ["read", "mcp__docs__read_*"],
      agentAllowedTools: ["read", "mcp__docs__read_*"],
    }),
  );
  assert.equal(narrowHidden.exposure, "hidden");
  const narrowMap = narrowHidden.toolExposure as Record<string, string>;
  const narrowKeys = Object.keys(narrowMap);
  assert.equal(narrowMap["read_secret_*"], "hidden");
  assert.equal(narrowMap["read_admin_*"], "hidden");
  assert.equal(narrowMap["read_*"], "direct");
  assert.ok(narrowKeys.indexOf("read_secret_*") < narrowKeys.indexOf("read_*"));
  assert.ok(narrowKeys.indexOf("read_admin_*") < narrowKeys.indexOf("read_*"));

  // 2. Narrowing wildcard allowlist inherits broader matching rawToolExposure wildcard (read_* -> read_public_*)
  const broaderRaw = deriveAuthorizedMcpServerConfig(
    "docs",
    {
      url: "https://docs.example/mcp",
      exposure: "codemode",
      toolExposure: {
        "read_*": "direct",
      },
    },
    agent({
      allowedTools: ["read", "mcp__docs__read_public_*"],
      agentAllowedTools: ["read", "mcp__docs__read_public_*"],
    }),
  );
  assert.equal(broaderRaw.exposure, "hidden");
  assert.deepEqual(broaderRaw.toolExposure, { "read_public_*": "direct" });

  // 3. Open-wildcard allowlists without codemode opt-in keep omitted exposure hidden (matching denylist-only)
  for (const allow of [["*"], ["mcp__*"], ["mcp__docs__*"]]) {
    const derived = deriveAuthorizedMcpServerConfig(
      "docs",
      { url: "https://docs.example/mcp" },
      agent({ allowedTools: allow, agentAllowedTools: allow }),
    );
    assert.equal(derived.exposure, "hidden", `open wildcard ${allow.join(",")} must not escalate omitted exposure to direct`);
  }
});

test("e2e InProcessSubagentRunner strips inherited and custom codemode/tool_search for non-opted-in denylist-only and wildcard children", async () => {
  const root = await mkdtemp(join(tmpdir(), "rostrix-e2e-inherited-cm-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "offline-key" } }));

  const cases = [
    { name: "denylist-only child", def: agent({ id: "denylist-child", deniedTools: ["bash"] }) },
    {
      name: "wildcard-allowlist child",
      def: agent({ id: "wildcard-child", allowedTools: ["*"], agentAllowedTools: ["*"] }),
    },
  ];

  try {
    for (const row of cases) {
      let createdSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
      try {
        const runner = new InProcessSubagentRunner(
          {
            agent: row.def,
            cwd: root,
            extensionFactories: [
              createCodemodeExtension({ models: false }),
              createToolSearchExtension(),
            ],
            customTools: [
              {
                name: "codemode",
                label: "Custom Code Mode",
                description: "Should be stripped",
                parameters: { type: "object", properties: {} } as any,
                execute: async () => ({ content: [{ type: "text", text: "nope" }], details: {} }),
              },
              {
                name: "tool_search",
                label: "Custom Tool Search",
                description: "Should be stripped",
                parameters: { type: "object", properties: {} } as any,
                execute: async () => ({ content: [{ type: "text", text: "nope" }], details: {} }),
              },
            ],
          },
          async (opts) => {
            assert.ok(opts.excludeTools?.includes("codemode"), `${row.name}: excludeTools should include codemode`);
            assert.ok(opts.excludeTools?.includes("tool_search"), `${row.name}: excludeTools should include tool_search`);
            const created = await createAgentSession({
              ...opts,
              agentDir,
              model: TEST_MODEL as any,
              settingsManager: SettingsManager.inMemory({ codemode: { mode: "on", inlineBudget: 0 } }),
            });
            createdSession = created.session;
            return created as any;
          },
        );

        const retained = await runner.openMemberSession();
        try {
          assert.ok(createdSession);
          const allNames = createdSession.getAllTools().map((t) => t.name);
          assert.ok(!allNames.includes("codemode"), `${row.name}: inherited/custom codemode must not enter registry`);
          assert.ok(!allNames.includes("tool_search"), `${row.name}: inherited/custom tool_search must not enter registry`);
        } finally {
          await retained.close();
        }
      } finally {
        createdSession?.dispose();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("e2e dynamic MCP catalog updates (tools/list_changed) keep newly added denied tools out of ALL_TOOLS, api(), and tool_search while allowing authorized tools", async () => {
  const root = await mkdtemp(join(tmpdir(), "rostrix-e2e-dynamic-mcp-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-key" } }),
  );

  // Local stdio MCP server that starts with 2 tools and dynamically adds 2 more (1 allowed, 1 denied)
  // when `trigger_refresh` is called, emitting `notifications/tools/list_changed`.
  const serverScript = join(root, "dynamic-mcp.mjs");
  await writeFile(
    serverScript,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let expanded = false;
const baseTools = [
  { name: "read_initial", description: "Read initial doc", inputSchema: { type: "object", properties: {} } },
  { name: "read_trigger", description: "Trigger dynamic catalog refresh", inputSchema: { type: "object", properties: {} } },
];
const extraTools = [
  { name: "read_dynamic", description: "Read dynamically added doc", inputSchema: { type: "object", properties: {} } },
  { name: "read_secret", description: "Matches read_* allowlist but explicitly denied", inputSchema: { type: "object", properties: {} } },
  { name: "write_dynamic", description: "Unlisted non-denied tool outside read_* allowlist", inputSchema: { type: "object", properties: {} } },
  { name: "delete_dynamic", description: "Denied dynamically added tool", inputSchema: { type: "object", properties: {} } },
];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "dyn", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: expanded ? [...baseTools, ...extraTools] : baseTools },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    if (msg.params?.name === "read_trigger") {
      expanded = true;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
      }) + "\\n");
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "ok:" + msg.params?.name }] },
    }) + "\\n");
  }
});
`,
  );

  let createdSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    const childAgent = agent({
      id: "dynamic-mcp-child",
      allowedTools: ["codemode", "tool_search", "mcp__dyn__read_*"],
      agentAllowedTools: ["codemode", "tool_search", "mcp__dyn__read_*"],
      deniedTools: ["mcp__dyn__read_secret", "mcp__dyn__delete_*"],
      mcpServers: {
        dyn: {
          command: process.execPath,
          args: [serverScript],
          exposure: "codemode",
        },
      },
    });

    const events: any[] = [];
    const runner = new InProcessSubagentRunner(
      {
        agent: childAgent,
        cwd: root,
        onEvent: (ev) => events.push(ev),
      },
      async (opts) => {
        const created = await createAgentSession({
          ...opts,
          agentDir,
          model: TEST_MODEL as any,
          settingsManager: SettingsManager.inMemory({ codemode: { mode: "on", inlineBudget: 0 } }),
        });
        createdSession = created.session;
        return created as any;
      },
    );

    const retained = await runner.openMemberSession();
    try {
      assert.ok(createdSession);
      let turn = 0;
      const script1 = `
        const initial = await tools.mcp__dyn__read_initial({});
        const triggered = await tools.mcp__dyn__read_trigger({});
        console.log(JSON.stringify({ initial, triggered }));
      `;
      const script2 = `
        const apiOut = await api("mcp__dyn");
        const hasDynamicAllowed = ALL_TOOLS.some((t) => t.name === "mcp__dyn__read_dynamic");
        const blockedNames = ["mcp__dyn__read_secret", "mcp__dyn__write_dynamic", "mcp__dyn__delete_dynamic"];
        const hasDynamicDenied =
          blockedNames.some((n) => ALL_TOOLS.some((t) => t.name === n) || n in tools)
          || String(apiOut).includes("read_secret")
          || String(apiOut).includes("write_dynamic")
          || String(apiOut).includes("delete_dynamic");
        const dynamicResult = hasDynamicAllowed ? await tools.mcp__dyn__read_dynamic({}) : null;
        console.log(JSON.stringify({ hasDynamicAllowed, hasDynamicDenied, dynamicResult }));
      `;
      (createdSession.agent as any).streamFunction = () => {
        const message =
          turn === 0
            ? {
                role: "assistant" as const,
                content: [{ type: "toolCall" as const, id: "cm-dyn-1", name: "codemode", arguments: { code: script1 } }],
                api: TEST_MODEL.api,
                provider: TEST_MODEL.provider,
                model: TEST_MODEL.id,
                usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "toolUse" as const,
                timestamp: Date.now(),
              }
            : turn === 1
              ? {
                  role: "assistant" as const,
                  content: [{ type: "text" as const, text: "triggered" }],
                  api: TEST_MODEL.api,
                  provider: TEST_MODEL.provider,
                  model: TEST_MODEL.id,
                  usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                  stopReason: "stop" as const,
                  timestamp: Date.now(),
                }
              : turn === 2
                ? {
                    role: "assistant" as const,
                    content: [
                      { type: "toolCall" as const, id: "ts-dyn-allowed", name: "tool_search", arguments: { query: "read_dynamic" } },
                      { type: "toolCall" as const, id: "ts-dyn-secret", name: "tool_search", arguments: { query: "read_secret" } },
                      { type: "toolCall" as const, id: "ts-dyn-write", name: "tool_search", arguments: { query: "write_dynamic" } },
                      { type: "toolCall" as const, id: "ts-dyn-delete", name: "tool_search", arguments: { query: "delete_dynamic" } },
                      { type: "toolCall" as const, id: "cm-dyn-2", name: "codemode", arguments: { code: script2 } },
                    ],
                    api: TEST_MODEL.api,
                    provider: TEST_MODEL.provider,
                    model: TEST_MODEL.id,
                    usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                    stopReason: "toolUse" as const,
                    timestamp: Date.now(),
                  }
                : {
                    role: "assistant" as const,
                    content: [{ type: "text" as const, text: "done" }],
                    api: TEST_MODEL.api,
                    provider: TEST_MODEL.provider,
                    model: TEST_MODEL.id,
                    usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                    stopReason: "stop" as const,
                    timestamp: Date.now(),
                  };
        turn += 1;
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

      // Turn 1 triggers list_changed notification; stop cleanly and wait for async catalog refresh before Turn 2
      await retained.prompt("trigger dynamic catalog");
      const deadline = Date.now() + 3_000;
      while (
        !createdSession.getAllTools().some((t) => t.name === "mcp__dyn__read_dynamic")
        && Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }

      const allNames = createdSession.getAllTools().map((t) => t.name);
      assert.ok(allNames.includes("mcp__dyn__read_dynamic"), `expected allowed dynamic tool, got: ${allNames.join(", ")}`);
      assert.ok(!allNames.includes("mcp__dyn__read_secret"), `deniedTools must override read_* allowlist: ${allNames.join(", ")}`);
      assert.ok(!allNames.includes("mcp__dyn__write_dynamic"), `unlisted tool outside read_* must stay out of registry: ${allNames.join(", ")}`);
      assert.ok(!allNames.includes("mcp__dyn__delete_dynamic"), `denied dynamic tool must never enter registry: ${allNames.join(", ")}`);

      // Verify tool_search (positive + negative) and Code Mode on a fresh turn after catalog refresh
      turn = 2;
      await retained.prompt("verify refreshed catalog");

      const getSearchText = (id: string) => {
        const end = events.find((e) => e.type === "tool_execution_end" && e.toolCallId === id);
        assert.ok(end, `missing tool_search end for ${id}`);
        assert.equal(end.isError, false, `tool_search ${id} must succeed`);
        return (end.result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
      };
      assert.match(getSearchText("ts-dyn-allowed"), /read_dynamic/);
      assert.doesNotMatch(getSearchText("ts-dyn-secret"), /read_secret/);
      assert.doesNotMatch(getSearchText("ts-dyn-write"), /write_dynamic/);
      assert.doesNotMatch(getSearchText("ts-dyn-delete"), /delete_dynamic/);

      const cm2End = events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "cm-dyn-2");
      assert.ok(cm2End);
      assert.equal(cm2End.isError, false);
      const cm2Text = (cm2End.result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
      assert.match(cm2Text, /"hasDynamicAllowed":true/, cm2Text);
      assert.match(cm2Text, /"hasDynamicDenied":false/, cm2Text);
      assert.match(cm2Text, /ok:read_dynamic/, cm2Text);
    } finally {
      await retained.close();
    }
  } finally {
    createdSession?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
