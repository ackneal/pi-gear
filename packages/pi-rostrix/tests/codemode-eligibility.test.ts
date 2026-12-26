import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, SettingsManager } from "@earendil-works/pi-coding-agent";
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
      name: "child with MCP and denied codemode skips codemode but registers tool_search",
      def: agent({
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
