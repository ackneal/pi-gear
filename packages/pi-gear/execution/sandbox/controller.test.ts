import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasActiveSshAuthSock, normalizeTempAlias } from "./config.ts";
import { SandboxController, type SandboxManagerLike } from "./controller.ts";

test("sandbox lifecycle serializes shutdown behind an in-flight start", { skip: process.platform !== "darwin" }, async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-gear-controller-"));
  let enabled = false;
  let releaseInitialization!: () => void;
  let signalInitialized!: () => void;
  const initialized = new Promise<void>((resolve) => { signalInitialized = resolve; });
  const initializationFinished = new Promise<void>((resolve) => { releaseInitialization = resolve; });
  const events: string[] = [];
  const manager: SandboxManagerLike = {
    isSandboxingEnabled: () => enabled,
    isSupportedPlatform: () => true,
    checkDependenciesAsync: async () => ({ errors: [] }),
    initialize: async () => {
      events.push("initialize");
      signalInitialized();
      await initializationFinished;
      enabled = true;
    },
    reset: async () => {
      events.push("reset");
      enabled = false;
    },
  };
  const ctx = {
    cwd: workspace,
    hasUI: false,
    ui: { confirm: async () => false, notify: () => undefined },
  } as unknown as ExtensionContext;
  const controller = new SandboxController(manager, async () => ({
    version: 1,
    filesystem: { rules: [] },
    sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
  }));

  try {
    const starting = controller.start(ctx);
    await initialized;
    const shuttingDown = controller.shutdown();
    await Promise.resolve();
    assert.deepEqual(events, ["initialize"]);

    releaseInitialization();
    await starting;
    await shuttingDown;
    assert.deepEqual(events, ["initialize", "reset"]);
    assert.equal(controller.status().enabled, false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("customConfigFor merges dynamic session approvals into sandbox filesystem allowWrite", { skip: process.platform !== "darwin" }, async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-gear-dynamic-"));
  const projectDir = await mkdtemp(join(tmpdir(), "pi-gear-project-"));
  const readonlyDir = await mkdtemp(join(tmpdir(), "pi-gear-readonly-"));

  const manager: SandboxManagerLike = {
    isSandboxingEnabled: () => false,
    isSupportedPlatform: () => true,
    checkDependenciesAsync: async () => ({ errors: [] }),
    initialize: async () => undefined,
    reset: async () => undefined,
  };

  let sessionRules = [
    { path: `${projectDir}/**`, access: "read-write" as const },
    { path: `${readonlyDir}/**`, access: "read-only" as const },
  ];

  const staticConfig = {
    version: 1 as const,
    filesystem: { rules: [{ path: "~/.ssh", access: "deny" as const }] },
    sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
  };

  const controller = new SandboxController(
    manager,
    async () => staticConfig,
    (baseRules) => [...baseRules, ...sessionRules],
  );

  const ctx = {
    cwd: workspace,
    hasUI: false,
    ui: { confirm: async () => false, notify: () => undefined },
  } as unknown as ExtensionContext;

  try {
    await controller.start(ctx);

    // Normalize /tmp on macOS
    const expectedProject = normalizeTempAlias(`${projectDir}/**`);
    const expectedReadonly = normalizeTempAlias(`${readonlyDir}/**`);

    const customConfig = await (controller as any).sessionConfig();

    // 1. read-write session approval must be in allowWrite
    assert.ok(customConfig.filesystem.allowWrite.includes(expectedProject));

    // 2. read-only session approval must NOT be in allowWrite
    assert.ok(!customConfig.filesystem.allowWrite.includes(expectedReadonly));

    // 3. read-only session approval must be in denyWrite
    assert.ok(customConfig.filesystem.denyWrite.includes(expectedReadonly));

    // 4. Deny rules remain in denyRead and denyWrite
    assert.ok(customConfig.filesystem.denyRead.some((r: string) => r.includes(".ssh")));
    assert.ok(customConfig.filesystem.denyWrite.some((r: string) => r.includes(".ssh")));

    // 5. When session rules clear (e.g. session reset), next command does not have projectDir in allowWrite
    sessionRules = [];
    const clearedConfig = await (controller as any).sessionConfig();
    assert.ok(!clearedConfig.filesystem.allowWrite.includes(expectedProject));

    // 6. Config caching: consecutive call with unchanged rules returns exact same cached config object
    const cachedConfig = await (controller as any).sessionConfig();
    assert.equal(cachedConfig, clearedConfig);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
    await rm(readonlyDir, { recursive: true, force: true });
  }
});

test("forChildSession isolates readOnly and sessionTempDir overrides without mutating parent config", {
  skip: process.platform !== "darwin",
}, async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-gear-child-ws-"));
  const childTemp = await mkdtemp(join(tmpdir(), "pi-gear-child-tmp-"));
  const manager: SandboxManagerLike = {
    isSandboxingEnabled: () => false,
    isSupportedPlatform: () => true,
    checkDependenciesAsync: async () => ({ errors: [] }),
    initialize: async () => undefined,
    reset: async () => undefined,
  };
  const controller = new SandboxController(
    manager,
    async () => ({
      version: 1,
      filesystem: { rules: [] },
      sandbox: { enabled: true, network: { mode: "observe", rules: [], strictAllowlist: false } },
    }),
    (baseRules) => baseRules,
  );
  const ctx = {
    cwd: workspace,
    hasUI: false,
    ui: { confirm: async () => false, notify: () => undefined },
  } as unknown as ExtensionContext;

  try {
    await controller.start(ctx);
    const child = controller.forChildSession({ readOnly: true, sessionTempDir: childTemp });
    assert.equal(child.status().enabled, true);

    const parentConfig = await (controller as any).sessionConfig();
    const childConfig = await (controller as any).sessionConfig({ readOnly: true, sessionTempDir: childTemp });

    assert.ok(parentConfig.filesystem.allowWrite.includes(normalizeTempAlias(workspace)));
    assert.deepEqual(childConfig.filesystem.allowWrite, [normalizeTempAlias(childTemp)]);
    assert.ok(childConfig.filesystem.denyWrite.includes(normalizeTempAlias(workspace)));
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(childTemp, { recursive: true, force: true });
  }
});

test("hasActiveSshAuthSock returns false when SSH_AUTH_SOCK is missing or not a socket", () => {
  const original = process.env.SSH_AUTH_SOCK;
  try {
    delete process.env.SSH_AUTH_SOCK;
    assert.equal(hasActiveSshAuthSock(), false);

    process.env.SSH_AUTH_SOCK = "/nonexistent/ssh-agent.sock";
    assert.equal(hasActiveSshAuthSock(), false);

    process.env.SSH_AUTH_SOCK = tmpdir();
    assert.equal(hasActiveSshAuthSock(), false);
  } finally {
    if (original === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = original;
  }
});
