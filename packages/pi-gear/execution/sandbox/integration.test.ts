import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import type { AccessPolicy, ExtensionConfig } from "../../config/types.ts";
import { SandboxController } from "./controller.ts";
import { setupSandbox } from "./index.ts";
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

const MACOS_TEST_MODEL = {
  id: "offline-macos-srt",
  name: "Offline macOS SRT Model",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "http://127.0.0.1:0",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
} as const;

function makeSingleCodemodeStream(code: string, callId: string) {
  let turn = 0;
  return () => {
    const message = turn === 0
      ? {
          role: "assistant" as const,
          content: [{ type: "toolCall" as const, id: callId, name: "codemode", arguments: { code } }],
          api: MACOS_TEST_MODEL.api,
          provider: MACOS_TEST_MODEL.provider,
          model: MACOS_TEST_MODEL.id,
          usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse" as const,
          timestamp: Date.now(),
        }
      : {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "done" }],
          api: MACOS_TEST_MODEL.api,
          provider: MACOS_TEST_MODEL.provider,
          model: MACOS_TEST_MODEL.id,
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
}

test("Code Mode nested bash enforces real macOS SRT filesystem, secret, and strict network boundaries", {
  concurrency: false,
  skip: process.platform !== "darwin",
}, async () => {
  await assert.doesNotReject(access("/usr/bin/sandbox-exec"));
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gear-cm-srt-")));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  const scratchDir = join(root, "scratch");
  const outsideFile = join(root, "outside.txt");
  const envFile = join(workspace, ".env");
  const workspaceFile = join(workspace, "allowed.txt");
  const runtime = await loadSandboxRuntime();
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let controller: SandboxController | undefined;

  try {
    await Promise.all([mkdir(workspace), mkdir(agentDir), mkdir(scratchDir)]);
    await Promise.all([
      writeFile(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "offline-key" } })),
      writeFile(outsideFile, "untouched"),
      writeFile(envFile, "TOP_SECRET=1"),
      writeFile(workspaceFile, "initial"),
    ]);

    const baseConfig = runtime.config.parseExtensionConfig(
      JSON.parse(await readFile(new URL("../../config.json", import.meta.url), "utf8")) as unknown,
    );
    const strictConfig: ExtensionConfig = {
      ...baseConfig,
      sandbox: {
        enabled: true,
        network: { mode: "strict", strictAllowlist: true, rules: [] },
      },
    };

    controller = new SandboxController(SandboxManager, async () => strictConfig, undefined, {
      sessionTempDir: scratchDir,
    });

    const script = `
      async function runBash(command) {
        try {
          const res = await tools.bash({ command });
          if (res && typeof res === "object" && "exit_code" in res) {
            return { exitCode: Number(res.exit_code), output: String(res.output ?? ""), threw: false };
          }
          return { exitCode: 0, output: JSON.stringify(res), threw: false };
        } catch (error) {
          return { exitCode: 1, output: String(error), threw: true };
        }
      }

      const out = {};
      const ok = await runBash(${JSON.stringify(`printf updated > '${workspaceFile}' && cat '${workspaceFile}'`)});
      out.workspaceWriteOk = !ok.threw && ok.exitCode === 0 && ok.output.includes("updated");

      const outside = await runBash(${JSON.stringify(`printf escaped > '${outsideFile}'`)});
      out.outsideWriteBlocked = !outside.threw && outside.exitCode !== 0
        && /Operation not permitted|Permission denied|Sandbox violation/i.test(outside.output);

      const envRes = await runBash(${JSON.stringify(`cat '${envFile}'`)});
      out.envReadBlocked = !envRes.threw && envRes.exitCode !== 0
        && !envRes.output.includes("TOP_SECRET")
        && /Operation not permitted|Permission denied|Sandbox violation/i.test(envRes.output);

      const netRes = await runBash("curl -fsS --max-time 5 http://unlisted.invalid");
      out.networkBlocked = !netRes.threw && netRes.exitCode !== 0
        && /403|Connection blocked by network allowlist/i.test(netRes.output);
      out.netOutput = netRes.output.slice(0, 200);

      console.log(JSON.stringify(out));
    `;

    const loader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
        (pi) => {
          setupSandbox(pi, strictConfig, {
            sessionTempDir: scratchDir,
            deferShutdown: true,
            createController: () => controller!,
          });
        },
      ],
    });
    await loader.reload();

    const created = await createAgentSession({
      cwd: workspace,
      agentDir,
      model: MACOS_TEST_MODEL as any,
      sessionManager: SessionManager.inMemory(),
      settingsManager: SettingsManager.inMemory({ codemode: { mode: "on", inlineBudget: 0 } }),
      resourceLoader: loader,
      tools: ["bash", "codemode"],
    });
    session = created.session;
    const events: AgentSessionEvent[] = [];
    session.subscribe((ev) => events.push(ev));
    (session.agent as any).streamFunction = makeSingleCodemodeStream(script, "cm-srt-1");

    await session.bindExtensions({});
    await session.prompt("verify nested macOS SRT");

    const cmEnd = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolName === "codemode",
    ) as Extract<AgentSessionEvent, { type: "tool_execution_end" }> | undefined;
    assert.ok(cmEnd);
    assert.equal(cmEnd.isError, false);
    const text = ((cmEnd.result as { content?: Array<{ type: string; text?: string }> })?.content ?? [])
      .map((c) => c.text ?? "")
      .join("\n");
    assert.match(text, /"workspaceWriteOk":true/, text);
    assert.match(text, /"outsideWriteBlocked":true/, text);
    assert.match(text, /"envReadBlocked":true/, text);
    assert.match(text, /"networkBlocked":true/, text);
    assert.equal(await readFile(workspaceFile, "utf8"), "updated");
    assert.equal(await readFile(outsideFile, "utf8"), "untouched");
  } finally {
    session?.dispose();
    await controller?.shutdown();
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    await rm(root, { recursive: true, force: true });
    await rm(runtime.root, { recursive: true, force: true });
  }
});

test("parallel child Code Mode sessions share one macOS SandboxController with independent teardown and readOnly isolation", {
  concurrency: false,
  skip: process.platform !== "darwin",
}, async () => {
  await assert.doesNotReject(access("/usr/bin/sandbox-exec"));
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gear-cm-srt-parallel-")));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  const mainScratch = join(root, "scratch-main");
  const child1Scratch = join(root, "scratch-child-1");
  const child2Scratch = join(root, "scratch-child-2");
  const workerFile = join(workspace, "worker.txt");
  const reviewerTarget = join(workspace, "immutable.txt");
  const runtime = await loadSandboxRuntime();
  let controller: SandboxController | undefined;
  let child1Session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let child2Session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;

  try {
    await Promise.all([mkdir(workspace), mkdir(agentDir), mkdir(mainScratch), mkdir(child1Scratch), mkdir(child2Scratch)]);
    await Promise.all([
      writeFile(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "offline-key" } })),
      writeFile(reviewerTarget, "keep"),
    ]);

    const baseConfig = runtime.config.parseExtensionConfig(
      JSON.parse(await readFile(new URL("../../config.json", import.meta.url), "utf8")) as unknown,
    );
    const policyConfig: ExtensionConfig = {
      ...baseConfig,
      sandbox: { enabled: true, network: { mode: "strict", strictAllowlist: true, rules: [] } },
    };

    controller = new SandboxController(SandboxManager, async () => policyConfig, undefined, {
      sessionTempDir: mainScratch,
    });
    await controller.start({ cwd: workspace, hasUI: false } as any);
    assert.equal(controller.status().enabled, true);

    const openChild = async (options: {
      readonly readOnly: boolean;
      readonly scratch: string;
      readonly script: string;
      readonly callId: string;
    }) => {
      const loader = new DefaultResourceLoader({
        cwd: workspace,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [
          createCodemodeExtension({ mode: "on", inlineBudget: 0, models: false }),
          (pi) => {
            setupSandbox(pi, policyConfig, {
              child: true,
              readOnly: options.readOnly,
              sharedController: controller!,
              sessionTempDir: options.scratch,
            });
          },
        ],
      });
      await loader.reload();
      const created = await createAgentSession({
        cwd: workspace,
        agentDir,
        model: MACOS_TEST_MODEL as any,
        sessionManager: SessionManager.inMemory(),
        settingsManager: SettingsManager.inMemory({ codemode: { mode: "on", inlineBudget: 0 } }),
        resourceLoader: loader,
        tools: ["bash", "codemode"],
      });
      const events: AgentSessionEvent[] = [];
      created.session.subscribe((ev) => events.push(ev));
      (created.session.agent as any).streamFunction = makeSingleCodemodeStream(options.script, options.callId);
      await created.session.bindExtensions({});
      return { session: created.session, events };
    };

    const child1AbortedFlag = join(child2Scratch, "child1-aborted.flag");

    // Child 1 (read-write worker): writes workspace file then blocks in sleep so it can be aborted independently
    const child1 = await openChild({
      readOnly: false,
      scratch: child1Scratch,
      callId: "cm-child-1",
      script: `
        await tools.bash({ command: ${JSON.stringify(`printf from-worker > '${workerFile}'`)} });
        await tools.bash({ command: "sleep 10" });
      `,
    });
    child1Session = child1.session;

    // Child 2 (read-only reviewer): waits for Child 1's independent teardown flag, then verifies shared sandbox + readOnly
    const child2 = await openChild({
      readOnly: true,
      scratch: child2Scratch,
      callId: "cm-child-2",
      script: `
        async function runBash(command) {
          try {
            const res = await tools.bash({ command });
            if (res && typeof res === "object" && "exit_code" in res) {
              return { exitCode: Number(res.exit_code), output: String(res.output ?? ""), threw: false };
            }
            return { exitCode: 0, output: JSON.stringify(res), threw: false };
          } catch (error) {
            return { exitCode: 1, output: String(error), threw: true };
          }
        }

        const out = {};
        const waitCmd = ${JSON.stringify(`i=0; while [ ! -f '${child1AbortedFlag}' ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; [ -f '${child1AbortedFlag}' ] && cat '${reviewerTarget}'`)};
        const readRes = await runBash(waitCmd);
        out.readOk = !readRes.threw && readRes.exitCode === 0 && readRes.output.includes("keep");

        const writeRes = await runBash(${JSON.stringify(`printf mutated > '${reviewerTarget}'`)});
        out.readOnlyEnforced = !writeRes.threw && writeRes.exitCode !== 0
          && /Operation not permitted|Permission denied|Sandbox violation/i.test(writeRes.output);

        const scratchRes = await runBash("printf ok > \\"$TMPDIR/check.txt\\" && cat \\"$TMPDIR/check.txt\\"");
        out.scratchWriteOk = !scratchRes.threw && scratchRes.exitCode === 0 && scratchRes.output.includes("ok");
        console.log(JSON.stringify(out));
      `,
    });
    child2Session = child2.session;

    const p1 = child1.session.prompt("run worker");
    const p2 = child2.session.prompt("run reviewer");

    // Wait deterministically until Child 1's write bash command has completed and Child 2 has entered Code Mode
    const syncDeadline = Date.now() + 5_000;
    while (
      (!existsSync(workerFile)
        || !child1.events.some((ev) => ev.type === "tool_execution_end" && ev.toolName === "bash")
        || !child2.events.some((ev) => ev.type === "tool_execution_start" && ev.toolName === "codemode"))
      && Date.now() < syncDeadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(await readFile(workerFile, "utf8"), "from-worker");
    assert.equal(
      child2.events.some((ev) => ev.type === "tool_execution_start" && ev.toolName === "codemode"),
      true,
      "Child 2 must enter Code Mode before Child 1 is aborted",
    );

    // Abort and tear down Child 1 independently while Child 2 is still running
    await child1.session.abort();
    await p1.catch(() => {});
    await child1.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    child1.session.dispose();
    child1Session = undefined;

    // Shared SandboxController must remain ready after Child 1 teardown; release Child 2 to finish assertions
    assert.equal(controller.status().enabled, true);
    await writeFile(child1AbortedFlag, "done");

    await p2;
    const cm2End = child2.events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolName === "codemode",
    ) as Extract<AgentSessionEvent, { type: "tool_execution_end" }> | undefined;
    assert.ok(cm2End);
    assert.equal(cm2End.isError, false);
    const cm2Text = ((cm2End.result as { content?: Array<{ type: string; text?: string }> })?.content ?? [])
      .map((c) => c.text ?? "")
      .join("\n");
    assert.match(cm2Text, /"readOk":true/, cm2Text);
    assert.match(cm2Text, /"readOnlyEnforced":true/, cm2Text);
    assert.match(cm2Text, /"scratchWriteOk":true/, cm2Text);
    assert.equal(await readFile(reviewerTarget, "utf8"), "keep");
  } finally {
    child1Session?.dispose();
    child2Session?.dispose();
    await controller?.shutdown();
    if (SandboxManager.isSandboxingEnabled()) await SandboxManager.reset();
    await rm(root, { recursive: true, force: true });
    await rm(runtime.root, { recursive: true, force: true });
  }
});
