import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { AccessPolicy, ExtensionConfig } from "../../config/types.ts";
import { createSandboxedBashOperations } from "./spawn.ts";

interface SandboxConfigModule {
  readonly createEffectiveSandboxConfig: (workspaceRoot: string, policy: AccessPolicy) => Promise<SandboxRuntimeConfig>;
}

interface ExtensionConfigModule {
  readonly parseExtensionConfig: (value: unknown) => ExtensionConfig;
}

const loadSandboxRuntime = async (): Promise<{
  readonly root: string;
  readonly sandbox: SandboxConfigModule;
  readonly config: ExtensionConfigModule;
}> => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-sandbox-runtime-"));
  const modules = [
    ["config.ts", "sandbox/config.ts"],
    ["../../config/types.ts", "config/types.ts"],
    ["../../config/selectors.ts", "config/selectors.ts"],
    ["../../config/parse.ts", "config/parse.ts"],
    ["../policy/filesystem.ts", "policy/filesystem.ts"],
    ["../policy/network.ts", "policy/network.ts"],
    ["../filesystem/paths.ts", "filesystem/paths.ts"],
  ] as const;
  for (const [sourcePath, destination] of modules) {
    const destinationPath = join(root, destination);
    await mkdir(dirname(destinationPath), { recursive: true });
    await writeFile(destinationPath, await readFile(new URL(sourcePath, import.meta.url), "utf8"));
  }
  await writeFile(join(root, "package.json"), '{"type":"module"}\n');
  await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"));
  return {
    root,
    sandbox: await import(pathToFileURL(join(root, "sandbox/config.ts")).href) as SandboxConfigModule,
    config: await import(pathToFileURL(join(root, "config/parse.ts")).href) as ExtensionConfigModule,
  };
};

const runSandboxed = async (command: string, cwd: string, config: SandboxRuntimeConfig): Promise<{ readonly exitCode: number | null; readonly output: string }> => {
  const wrapped = await SandboxManager.wrapWithSandbox(command, "bash", config);
  return await new Promise((resolve, reject) => {
    let output = "";
    const child = spawn("bash", ["-c", wrapped], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (data: Buffer) => { output += data; });
    child.stderr.on("data", (data: Buffer) => { output += data; });
    child.on("error", reject);
    child.on("close", (exitCode: number | null) => {
      SandboxManager.cleanupAfterCommand();
      resolve({ exitCode, output });
    });
  });
};

test("extension sandbox permits ordinary workspace work and denies outside writes and protected secret reads", {
  concurrency: false,
  skip: process.platform !== "darwin",
}, async () => {
  await assert.doesNotReject(access("/usr/bin/sandbox-exec"));
  assert.equal(SandboxManager.isSupportedPlatform(), true);
  const dependencies = await SandboxManager.checkDependenciesAsync();
  assert.deepEqual(dependencies.errors, []);
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gear-sandbox-")));
  const workspace = join(root, "workspace");
  const outsideFile = join(root, "outside.txt");
  const deniedExternalSecret = join(root, "secret-dir", "token.txt");
  const ordinaryFile = join(workspace, "ordinary.txt");
  const runtime = await loadSandboxRuntime();
  try {
    await Promise.all([
      mkdir(workspace),
      mkdir(join(root, "secret-dir"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(ordinaryFile, "ordinary"),
      writeFile(outsideFile, "outside"),
      writeFile(deniedExternalSecret, "synthetic-secret-token"),
    ]);
    const baseConfig = runtime.config.parseExtensionConfig(JSON.parse(await readFile(new URL("../../config.json", import.meta.url), "utf8")) as unknown);
    assert.equal(baseConfig.sandbox.network.mode, "observe");
    const policy: AccessPolicy = {
      ...baseConfig,
      filesystem: {
        ...baseConfig.filesystem,
        rules: [
          ...baseConfig.filesystem.rules,
          { path: join(root, "secret-dir"), access: "deny" },
        ],
      },
    };
    const sandbox = await runtime.sandbox.createEffectiveSandboxConfig(workspace, policy);
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    await SandboxManager.initialize(sandbox, async () => false, true);
    const secretFile = join(workspace, ".env");
    await writeFile(secretFile, "secret");

    const result = await runSandboxed(`[[ $(< '${ordinaryFile}') == ordinary ]] && printf changed > '${ordinaryFile}'`, workspace, sandbox);
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(await readFile(ordinaryFile, "utf8"), "changed");

    const outsideWrite = await runSandboxed(`printf escaped > '${outsideFile}'`, workspace, sandbox);
    assert.notEqual(outsideWrite.exitCode, 0, outsideWrite.output);
    assert.equal(await readFile(outsideFile, "utf8"), "outside");

    const secretRead = await runSandboxed(`cat '${secretFile}'`, workspace, sandbox);
    assert.notEqual(secretRead.exitCode, 0, secretRead.output);

    const deniedExternalRead = await runSandboxed(`cat '${deniedExternalSecret}'`, workspace, sandbox);
    assert.notEqual(deniedExternalRead.exitCode, 0, deniedExternalRead.output);
  } finally {
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    await rm(root, { recursive: true, force: true });
    await rm(runtime.root, { recursive: true, force: true });
  }
});

test("extension sandbox enforces host-wide wildcard secret denies and external read-only/read-write boundaries", {
  concurrency: false,
  skip: process.platform !== "darwin",
}, async () => {
  await assert.doesNotReject(access("/usr/bin/sandbox-exec"));
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gear-sandbox-wildcards-")));
  const workspace = join(root, "workspace");
  const otherProject = join(root, "other-project");
  const roDir = join(root, "ro-dir");
  const rwDir = join(root, "rw-dir");
  const runtime = await loadSandboxRuntime();
  try {
    await Promise.all([
      mkdir(workspace),
      mkdir(otherProject),
      mkdir(roDir),
      mkdir(rwDir),
    ]);
    await Promise.all([
      writeFile(join(otherProject, "public.txt"), "public"),
      writeFile(join(otherProject, ".env"), "HOST_SECRET=1"),
      writeFile(join(otherProject, ".env.local"), "HOST_LOCAL_SECRET=1"),
      writeFile(join(otherProject, "cert.pem"), "PEM_DATA"),
      writeFile(join(otherProject, "private.key"), "KEY_DATA"),
      writeFile(join(roDir, "readme.txt"), "readonly-content"),
      writeFile(join(rwDir, "notes.txt"), "initial"),
      writeFile(join(rwDir, ".env"), "RW_SECRET=1"),
    ]);

    const baseConfig = runtime.config.parseExtensionConfig(
      JSON.parse(await readFile(new URL("../../config.json", import.meta.url), "utf8")) as unknown,
    );
    const policy: AccessPolicy = {
      ...baseConfig,
      filesystem: {
        ...baseConfig.filesystem,
        rules: [
          ...baseConfig.filesystem.rules,
          { path: `${roDir}/**`, access: "read-only" },
          { path: `${rwDir}/**`, access: "read-write" },
        ],
      },
    };
    const sandbox = await runtime.sandbox.createEffectiveSandboxConfig(workspace, policy);
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    await SandboxManager.initialize(sandbox, async () => false, true);

    const publicRead = await runSandboxed(`[[ $(< '${join(otherProject, "public.txt")}') == public ]]`, workspace, sandbox);
    assert.equal(publicRead.exitCode, 0, publicRead.output);

    for (const secretName of [".env", ".env.local", "cert.pem", "private.key"]) {
      const secretPath = join(otherProject, secretName);
      const blocked = await runSandboxed(`cat '${secretPath}'`, workspace, sandbox);
      assert.notEqual(blocked.exitCode, 0, `expected host-wide deny to block ${secretName}: ${blocked.output}`);
    }

    const roRead = await runSandboxed(`[[ $(< '${join(roDir, "readme.txt")}') == readonly-content ]]`, workspace, sandbox);
    assert.equal(roRead.exitCode, 0, roRead.output);
    const roWrite = await runSandboxed(`printf mutated > '${join(roDir, "readme.txt")}'`, workspace, sandbox);
    assert.notEqual(roWrite.exitCode, 0, roWrite.output);
    assert.equal(await readFile(join(roDir, "readme.txt"), "utf8"), "readonly-content");

    const rwWrite = await runSandboxed(`printf updated > '${join(rwDir, "notes.txt")}'`, workspace, sandbox);
    assert.equal(rwWrite.exitCode, 0, rwWrite.output);
    assert.equal(await readFile(join(rwDir, "notes.txt"), "utf8"), "updated");

    const rwSecretRead = await runSandboxed(`cat '${join(rwDir, ".env")}'`, workspace, sandbox);
    assert.notEqual(rwSecretRead.exitCode, 0, rwSecretRead.output);
    const rwSecretWrite = await runSandboxed(`printf leaked > '${join(rwDir, ".env")}'`, workspace, sandbox);
    assert.notEqual(rwSecretWrite.exitCode, 0, rwSecretWrite.output);
    assert.equal(await readFile(join(rwDir, ".env"), "utf8"), "RW_SECRET=1");
  } finally {
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    await rm(root, { recursive: true, force: true });
    await rm(runtime.root, { recursive: true, force: true });
  }
});

test("sandboxed bash operations suppress harmless violation annotations on exit 0 and enforce failures", {
  concurrency: false,
  skip: process.platform !== "darwin",
}, async () => {
  await assert.doesNotReject(access("/usr/bin/sandbox-exec"));
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gear-sandbox-ops-")));
  const workspace = join(root, "workspace");
  const outsideFile = join(root, "outside.txt");
  const ordinaryFile = join(workspace, "ordinary.txt");
  const runtime = await loadSandboxRuntime();
  try {
    await mkdir(workspace);
    await writeFile(outsideFile, "untouched");
    const baseConfig = runtime.config.parseExtensionConfig(
      JSON.parse(await readFile(new URL("../../config.json", import.meta.url), "utf8")) as unknown,
    );
    const sandbox = await runtime.sandbox.createEffectiveSandboxConfig(workspace, baseConfig);
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    await SandboxManager.initialize(sandbox, async () => false, true);

    const operations = createSandboxedBashOperations({
      isAvailable: () => true,
      unavailableReason: () => "unused",
      onCleanupFailure: () => assert.fail("sandbox cleanup failed"),
      onExecutionPrevented: () => assert.fail("execution unexpectedly prevented"),
      customConfigFor: async () => sandbox,
    });

    let okOutput = "";
    const okResult = await operations.exec(
      `printf ok > '${ordinaryFile}' && cat '${ordinaryFile}'`,
      workspace,
      { onData: (chunk) => { okOutput += chunk.toString("utf8"); } },
    );
    assert.equal(okResult.exitCode, 0, okOutput);
    assert.equal(okOutput.trim(), "ok");
    assert.doesNotMatch(okOutput, /Sandbox violation:/);

    let failOutput = "";
    const failResult = await operations.exec(
      `printf escaped > '${outsideFile}'`,
      workspace,
      { onData: (chunk) => { failOutput += chunk.toString("utf8"); } },
    );
    assert.notEqual(failResult.exitCode, 0, failOutput);
    assert.equal(await readFile(outsideFile, "utf8"), "untouched");
  } finally {
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    await rm(root, { recursive: true, force: true });
    await rm(runtime.root, { recursive: true, force: true });
  }
});

test("sandbox network enforces strict allowlist, observe callback, and explicit deny rules", {
  concurrency: false,
  skip: process.platform !== "darwin",
}, async () => {
  await assert.doesNotReject(access("/usr/bin/sandbox-exec"));
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gear-sandbox-net-")));
  const workspace = join(root, "workspace");
  const runtime = await loadSandboxRuntime();
  try {
    await mkdir(workspace);
    const baseConfig = runtime.config.parseExtensionConfig(
      JSON.parse(await readFile(new URL("../../config.json", import.meta.url), "utf8")) as unknown,
    );

    // 1. Strict mode deterministically denies unlisted hosts without invoking the callback.
    const strictPolicy: AccessPolicy = {
      ...baseConfig,
      sandbox: {
        enabled: true,
        network: { mode: "strict", strictAllowlist: true, rules: [] },
      },
    };
    const strictSandbox = await runtime.sandbox.createEffectiveSandboxConfig(workspace, strictPolicy);
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    const strictSeen: string[] = [];
    await SandboxManager.initialize(strictSandbox, async (req) => {
      strictSeen.push(req.host);
      return true;
    }, true);
    const strictResult = await runSandboxed("curl -fsS --max-time 5 http://unlisted.invalid", workspace, strictSandbox);
    assert.notEqual(strictResult.exitCode, 0, strictResult.output);
    assert.match(strictResult.output, /403|Connection blocked by network allowlist/i);
    assert.deepEqual(strictSeen, [], "strictAllowlist must deny unlisted hosts without calling callback");

    // 2. Observe mode invokes callback for unlisted hosts while statically blocking explicit deny rules.
    const observePolicy: AccessPolicy = {
      ...baseConfig,
      sandbox: {
        enabled: true,
        network: { mode: "observe", strictAllowlist: false, rules: [{ host: "denied.invalid", access: "deny" }] },
      },
    };
    const observeSandbox = await runtime.sandbox.createEffectiveSandboxConfig(workspace, observePolicy);
    await SandboxManager.reset();
    const observeSeen: string[] = [];
    await SandboxManager.initialize(observeSandbox, async (req) => {
      observeSeen.push(req.host);
      return false;
    }, true);
    const deniedResult = await runSandboxed("curl -fsS --max-time 5 http://denied.invalid", workspace, observeSandbox);
    assert.notEqual(deniedResult.exitCode, 0, deniedResult.output);
    assert.match(deniedResult.output, /403|Connection blocked by network allowlist/i);
    assert.ok(!observeSeen.includes("denied.invalid"), `expected explicit deny to block before callback, got: ${observeSeen.join(", ")}`);

    const observedResult = await runSandboxed("curl -fsS --max-time 5 http://observed.invalid", workspace, observeSandbox);
    assert.notEqual(observedResult.exitCode, 0, observedResult.output);
    assert.ok(observeSeen.includes("observed.invalid"), `expected observe mode callback to see observed.invalid, got: ${observeSeen.join(", ")}`);
  } finally {
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    await rm(root, { recursive: true, force: true });
    await rm(runtime.root, { recursive: true, force: true });
  }
});
