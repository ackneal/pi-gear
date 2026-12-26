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
import { AgentResolver } from "../src/agents/resolver.ts";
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
      name: "denylist-only agent normalizes codemode-deferred alias to codemode when allowed and hidden when denied",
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
  ];

  for (const tc of cases) {
    await t.test(tc.name, () => {
      const config = deriveAuthorizedMcpServerConfig("docs", tc.rawConfig, tc.def);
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
          tools: ["read", "codemode"],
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
