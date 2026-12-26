import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveAuthorizedMcpServerConfig,
  InProcessSubagentRunner,
} from "../src/tasks/session-runner.ts";
import { agent, assistant } from "./runtime-fixtures.ts";

test("deriveAuthorizedMcpServerConfig defaults restricted agents to hidden and exposes only resolver-approved tools", () => {
  const restricted = agent({
    allowedTools: ["read", "codemode", "mcp__docs__search", "mcp__docs__forbidden"],
    parentActiveTools: ["read", "codemode", "mcp__docs__search"],
    deniedTools: ["mcp__docs__forbidden"],
  });

  const config = deriveAuthorizedMcpServerConfig(
    "docs",
    {
      url: "https://example.test/mcp",
      exposure: "codemode",
      toolExposure: {
        search: "direct",
        forbidden: "direct",
        extra_unlisted: "deferred",
      },
    },
    restricted,
  );

  assert.equal(config.exposure, "hidden");
  assert.deepEqual(config.toolExposure, { search: "direct" });
});

test("deriveAuthorizedMcpServerConfig hides deferred/codemode tools when agent cannot use tool_search or codemode", () => {
  const restricted = agent({
    allowedTools: ["read", "mcp__docs__search", "mcp__docs__lookup"],
    deniedTools: ["codemode", "tool_search"],
  });

  const config = deriveAuthorizedMcpServerConfig(
    "docs",
    {
      url: "https://example.test/mcp",
      exposure: "codemode",
      toolExposure: {
        search: "codemode",
        lookup: "deferred",
      },
    },
    restricted,
  );

  assert.equal(config.exposure, "hidden");
  assert.deepEqual(config.toolExposure, {});
});

test("deriveAuthorizedMcpServerConfig hides denied concrete tools and wildcard-denied servers for denylist-only agents", () => {
  const denyOne = agent({
    deniedTools: ["mcp__docs__secret"],
  });
  const cfgOne = deriveAuthorizedMcpServerConfig(
    "docs",
    { url: "https://example.test/mcp", exposure: "direct" },
    denyOne,
  );
  assert.equal(cfgOne.exposure, "direct");
  assert.deepEqual(cfgOne.toolExposure, { secret: "hidden" });

  const denyAll = agent({
    deniedTools: ["mcp__docs__*"],
  });
  const cfgAll = deriveAuthorizedMcpServerConfig(
    "docs",
    { url: "https://example.test/mcp", exposure: "direct", toolExposure: { search: "direct" } },
    denyAll,
  );
  assert.equal(cfgAll.exposure, "hidden");
  assert.deepEqual(cfgAll.toolExposure, {});
});

test("InProcessSubagentRunner decouples Code Mode registration from MCP presence and respects allow/deny/parent constraints", async () => {
  const cases = [
    {
      name: "allowed child without MCP registers codemode",
      def: agent({ allowedTools: ["read", "codemode"] }),
      expectExtraFactoryCount: 2, // codemode + child policy extension
    },
    {
      name: "ineligible child without MCP does not register codemode",
      def: agent({ allowedTools: ["read"] }),
      expectExtraFactoryCount: 1, // only child policy extension
    },
    {
      name: "child denied codemode with parent restriction does not register codemode",
      def: agent({ allowedTools: ["read", "codemode"], parentActiveTools: ["read"] }),
      expectExtraFactoryCount: 1,
    },
    {
      name: "child with MCP and denied codemode skips codemode but keeps tool_search and mcp",
      def: agent({
        deniedTools: ["codemode"],
        mcpServers: { docs: { url: "https://example.test/mcp" } },
      }),
      expectExtraFactoryCount: 3, // tool_search + mcp + child policy extension
    },
  ];

  for (const tc of cases) {
    let factoryCount = 0;
    const runner = new InProcessSubagentRunner(
      { agent: tc.def },
      async (options) => {
        factoryCount = (options.resourceLoader as any)?.extensionFactories?.length ?? 0;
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
    assert.equal(res.status, "completed", tc.name);
    assert.equal(factoryCount, tc.expectExtraFactoryCount, tc.name);
  }
});
