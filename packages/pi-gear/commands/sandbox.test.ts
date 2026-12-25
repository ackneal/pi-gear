import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SandboxModeUpdate } from "../config/loader.ts";
import type { ExtensionConfig } from "../config/index.ts";
import type { ExecutionServices } from "../execution/index.ts";
import { handleSandboxCommand } from "./sandbox.ts";

const baseConfig: ExtensionConfig = {
  version: 1,
  filesystem: { rules: [], externalRead: "ask", externalWrite: "ask" },
  sandbox: { enabled: true, network: { mode: "observe", rules: [], strictAllowlist: false } },
};

const dummyExecution = {} as ExecutionServices;

test("handleSandboxCommand rejects arguments and noninteractive contexts without mutating", async () => {
  let saved = false;
  const ctx = {
    hasUI: true,
    ui: { notify: () => undefined },
  } as unknown as ExtensionCommandContext;

  await handleSandboxCommand("disable", ctx, dummyExecution, {
    loadConfig: async () => baseConfig,
    saveModes: async () => { saved = true; return baseConfig; },
  });
  assert.equal(saved, false);

  await handleSandboxCommand("", { hasUI: false } as unknown as ExtensionCommandContext, dummyExecution, {
    loadConfig: async () => baseConfig,
    saveModes: async () => { saved = true; return baseConfig; },
  });
  assert.equal(saved, false);
});

test("handleSandboxCommand requires confirmation to disable sandbox and reports persistence failures", async () => {
  const updates: SandboxModeUpdate[] = [];
  const notifications: string[] = [];

  const ctxDeclined = {
    hasUI: true,
    ui: {
      select: async () => "Sandbox: enabled",
      confirm: async () => false,
      notify: (msg: string) => { notifications.push(msg); },
    },
  } as unknown as ExtensionCommandContext;

  await handleSandboxCommand("", ctxDeclined, dummyExecution, {
    startupConfig: baseConfig,
    loadConfig: async () => baseConfig,
    saveModes: async (u) => { updates.push(u); return baseConfig; },
  });
  assert.deepEqual(updates, []);

  const ctxConfirmed = {
    hasUI: true,
    ui: {
      select: async () => "Sandbox: enabled",
      confirm: async () => true,
      notify: (msg: string) => { notifications.push(msg); },
    },
  } as unknown as ExtensionCommandContext;

  await handleSandboxCommand("", ctxConfirmed, dummyExecution, {
    startupConfig: baseConfig,
    loadConfig: async () => baseConfig,
    saveModes: async () => { throw new Error("read-only fs"); },
  });
  assert.ok(notifications.some((n) => n.includes("read-only fs")));
  assert.ok(!notifications.some((n) => n.includes("Restart Pi")));
});
