import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { Runtime } from "pi-rostrix";
import type { Theme } from "../team/format.ts";
import { setupWorkspaceMonitor } from "./index.ts";
import type { SessionEntryLike } from "./state.ts";

const mockTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function createFakeMonitorHarness() {
  const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => void>>();
  let renderRequests = 0;
  let footerComponent: (Component & { dispose?(): void }) | undefined;

  const pi = {
    on(event: string, handler: (event: unknown, ctx?: unknown) => void) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    getSessionName: () => undefined,
    getThinkingLevel: () => "medium",
  } as unknown as ExtensionAPI;

  const runtime = {
    getActiveAgent: () => ({ id: "default" }),
    tasks: {
      listTasks: () => [],
      subscribe: () => () => {},
    },
  } as unknown as Runtime;

  const tui = {
    requestRender() {
      renderRequests += 1;
    },
  } as unknown as TUI;

  const footerData = {
    onBranchChange: () => () => {},
    getAvailableProviderCount: () => 1,
    getExtensionStatuses: () => new Map<string, string>(),
  } as unknown as ReadonlyFooterDataProvider;

  const makeCtx = (options: {
    readonly branchEntries?: readonly SessionEntryLike[];
    readonly allEntries?: readonly SessionEntryLike[];
    readonly cacheReadCost?: number;
    readonly cacheWriteCost?: number;
  } = {}): ExtensionContext => {
    const branchEntries = options.branchEntries ?? [];
    const allEntries = options.allEntries ?? branchEntries;
    return {
      cwd: "/tmp/workspace",
      hasUI: true,
      mode: "tui",
      model: {
        id: "test-model",
        provider: "test-provider",
        reasoning: false,
        contextWindow: 128_000,
        cost: {
          input: 1,
          output: 2,
          cacheRead: options.cacheReadCost ?? 0,
          cacheWrite: options.cacheWriteCost ?? 0,
        },
      },
      modelRegistry: {
        isUsingOAuth: () => false,
      },
      getContextUsage: () => ({ tokens: 1200, contextWindow: 128_000, percent: 0.9 }),
      sessionManager: {
        getBranch: () => branchEntries,
        getEntries: () => allEntries,
      },
      ui: {
        setFooter(factory?: (t: TUI, th: Theme, fd: ReadonlyFooterDataProvider) => Component & { dispose?(): void }) {
          footerComponent = factory ? factory(tui, mockTheme, footerData) : undefined;
        },
      },
    } as unknown as ExtensionContext;
  };

  const emit = (event: string, payload: unknown, ctx?: ExtensionContext) => {
    for (const handler of handlers.get(event) ?? []) {
      handler(payload, ctx);
    }
  };

  return {
    pi,
    runtime,
    emit,
    makeCtx,
    registeredEvents: () => [...handlers.keys()],
    renderRequests: () => renderRequests,
    renderLines: (width = 160): [string, string] => {
      assert.ok(footerComponent, "expected footer component to be mounted");
      const lines = footerComponent.render(width);
      return [lines[0] ?? "", lines[1] ?? ""];
    },
  };
}

test("setupWorkspaceMonitor returns void without attaching SessionMetricsObserver-only hooks", () => {
  const harness = createFakeMonitorHarness();
  const result = setupWorkspaceMonitor(harness.pi, { runtime: harness.runtime });

  assert.equal(result, undefined);
  const events = new Set(harness.registeredEvents());
  for (const excluded of ["agent_start", "turn_start", "message_update", "message_end", "tool_result"]) {
    assert.equal(events.has(excluded), false, `unexpected listener for ${excluded}`);
  }
});

test("setupWorkspaceMonitor wires tool_execution_start/end (outer & nested), agent_end clearActive, session_tree getBranch, and model cache detection", () => {
  const harness = createFakeMonitorHarness();
  setupWorkspaceMonitor(harness.pi, { runtime: harness.runtime });

  // Non-caching model with Pi 1.11.0 zero cache fields hides CH on line 2
  const nonCachingCtx = harness.makeCtx({
    cacheReadCost: 0,
    cacheWriteCost: 0,
    branchEntries: [
      {
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
        },
      },
    ],
  });

  harness.emit("session_start", {}, nonCachingCtx);
  const [, initialLine2] = harness.renderLines();
  assert.ok(!initialLine2.includes("CH"), initialLine2);

  // Outer + nested + grandchild starts appear in footer line 1
  harness.emit("tool_execution_start", { toolCallId: "cm-1", toolName: "codemode" }, nonCachingCtx);
  harness.emit("tool_execution_start", { toolCallId: "cm-1/1", toolName: "read", parentToolCallId: "cm-1" }, nonCachingCtx);
  harness.emit("tool_execution_start", { toolCallId: "cm-1/1/1", toolName: "find", parentToolCallId: "cm-1/1" }, nonCachingCtx);

  const [activeLine1] = harness.renderLines();
  assert.ok(activeLine1.includes("⚙ activity 0 (+1) · ↳ 0 (+2)"), activeLine1);

  // Finishing intermediate nested call prunes its grandchild and increments nested count
  harness.emit(
    "tool_execution_end",
    { toolCallId: "cm-1/1", toolName: "read", isError: false, parentToolCallId: "cm-1" },
    nonCachingCtx,
  );
  const [afterNestedLine1] = harness.renderLines();
  assert.ok(afterNestedLine1.includes("⚙ activity 0 (+1) · ↳ 1"), afterNestedLine1);
  assert.ok(!afterNestedLine1.includes("↳ 1 (+"), afterNestedLine1);

  // Finishing outer call increments outer count
  harness.emit(
    "tool_execution_end",
    { toolCallId: "cm-1", toolName: "codemode", isError: false },
    nonCachingCtx,
  );
  const [afterOuterLine1] = harness.renderLines();
  assert.ok(afterOuterLine1.includes("⚙ activity 1 (100%) · ↳ 1"), afterOuterLine1);

  // Stale active outer & nested calls clear on agent_end
  harness.emit("tool_execution_start", { toolCallId: "stale-1", toolName: "bash" }, nonCachingCtx);
  harness.emit("tool_execution_start", { toolCallId: "stale-1/1", toolName: "read", parentToolCallId: "stale-1" }, nonCachingCtx);
  const rendersBeforeAgentEnd = harness.renderRequests();
  harness.emit("agent_end", {}, nonCachingCtx);
  assert.ok(harness.renderRequests() > rendersBeforeAgentEnd);
  const [afterAgentEndLine1] = harness.renderLines();
  assert.ok(!afterAgentEndLine1.includes("(+1)"), afterAgentEndLine1);

  // session_tree reads getBranch() instead of getEntries() and detects cache-capable model
  const activeBranch: SessionEntryLike[] = [
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } },
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "read",
        isError: false,
      },
    },
  ];
  const abandonedAllEntries: SessionEntryLike[] = [
    ...activeBranch,
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 9000, output: 900, cacheRead: 0, cacheWrite: 0, cost: { total: 0.9 } },
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bash",
        isError: true,
      },
    },
  ];

  const cachingBranchCtx = harness.makeCtx({
    cacheReadCost: 0.3,
    cacheWriteCost: 3.75,
    branchEntries: activeBranch,
    allEntries: abandonedAllEntries,
  });

  harness.emit("session_tree", {}, cachingBranchCtx);
  const [afterTreeLine1, afterTreeLine2] = harness.renderLines();
  // Only activeBranch entries counted (1 turn, 1 outer tool with 100%, not 2 turns / 2 tools / 50%)
  assert.ok(afterTreeLine1.includes("↻ step 1 · ⚙ activity 1 (100%)"), afterTreeLine1);
  // Caching model on cold turn renders CH0.0%
  assert.ok(afterTreeLine2.includes("CH0.0%"), afterTreeLine2);

  harness.emit("session_shutdown", {}, cachingBranchCtx);
});
