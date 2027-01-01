import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ModelRuntime, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentSession, AgentSessionEvent, SessionShutdownEvent, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { InProcessSubagentRunner, resolveContextFiles, resolveInheritedExtensionPaths, type SubagentUsage } from "../src/tasks/session-runner.ts";
import { agent, assistant } from "./runtime-fixtures.ts";

test("retained member session owns one SDK session across prompts", async (t) => {
  for (const action of ["finish", "abort", "signal", "close"] as const) {
    await t.test(action, async () => {
      const order: string[] = [];
      const controller = new AbortController();
      let start!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => { start = resolve; });
      const released = new Promise<void>((resolve) => { release = resolve; });
      let onEvent: ((event: AgentSessionEvent) => void) | undefined;
      const createSession: NonNullable<ConstructorParameters<typeof InProcessSubagentRunner>[1]> = async () => {
        order.push("create");
        return { session: {
          bindExtensions: async () => { order.push("bind"); },
          subscribe: (listener) => {
            onEvent = listener;
            return () => { onEvent = undefined; order.push("unsubscribe"); };
          },
          prompt: async (text) => {
            order.push(text);
            if (text === "Second" && action !== "finish") {
              start();
              await released;
              order.push("settled");
            }
            onEvent?.({ type: "message_end", message: assistant() });
          },
          abort: async () => { order.push("abort"); release(); },
          extensionRunner: { emit: async (event) => {
            assert.deepEqual(event, { type: "session_shutdown", reason: "quit" });
            order.push("shutdown");
          } },
          dispose: () => { order.push("dispose"); },
        } };
      };
      const runner = new InProcessSubagentRunner({
        agent: agent(), signal: controller.signal, onEvent: (event) => order.push(event.type),
      }, createSession);
      const member = await runner.openMemberSession();

      try {
        await member.prompt("First");
        const second = member.prompt("Second");
        const outcome = action === "finish" ? second : assert.rejects(second, /closed|Stopped|aborted/);
        if (action !== "finish") {
          await started;
          await assert.rejects(member.prompt("Overlap"), /in progress/);
          if (action === "abort") await member.abort();
          if (action === "signal") controller.abort(new Error("Stopped"));
          if (action === "close") await member.close();
        }
        await outcome;
        if (action === "abort") await member.prompt("After abort");
        if (action === "signal") await assert.rejects(member.prompt("After signal"), /Stopped/);
      } finally {
        await Promise.all([member.close(), member.close()]);
      }

      await assert.rejects(member.prompt("Too late"), /closed/);
      assert.deepEqual(order, [
        "create", "bind", "First", "message_end", "Second",
        ...(action === "finish" ? [] : ["abort", "settled"]),
        "message_end",
        ...(action === "abort" ? ["After abort", "message_end"] : []),
        "unsubscribe", "shutdown", "dispose",
      ]);
    });
  }
});

test("retained startup cancelled during factory skips binding and disposes the session", async () => {
  const controller = new AbortController();
  const reason = new Error("Cancelled during factory");
  const calls: string[] = [];
  const runner = new InProcessSubagentRunner({ agent: agent(), signal: controller.signal }, async () => {
    controller.abort(reason);
    return { session: {
      async bindExtensions() { calls.push("bind"); },
      subscribe() { calls.push("subscribe"); return () => {}; },
      async prompt() { calls.push("prompt"); },
      async abort() { calls.push("abort"); },
      extensionRunner: { async emit(event) { calls.push(event.type); } },
      dispose() { calls.push("dispose"); },
    } };
  });

  await assert.rejects(runner.openMemberSession(), (error) => error === reason);
  assert.deepEqual(calls, ["session_shutdown", "dispose"]);
});

test("retained prompts block late model starts and surface SDK stop errors", async (t) => {
  for (const mode of ["close during preflight", "SDK error", "SDK abort"] as const) {
    await t.test(mode, async () => {
      let proceed!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => { proceed = resolve; });
      const ready = new Promise<void>((resolve) => { entered = resolve; });
      let modelStarts = 0;
      let listener: (event: AgentSessionEvent) => void = () => {};
      const runner = new InProcessSubagentRunner({ agent: agent() }, async () => ({ session: {
        bindExtensions: async () => {},
        subscribe: (onEvent) => { listener = onEvent; return () => {}; },
        async prompt(_text, options) {
          entered();
          if (mode === "close during preflight") await gate;
          options?.preflightResult?.("started");
          modelStarts++;
          listener({ type: "message_end", message: assistant({ stopReason: mode === "SDK abort" ? "aborted" : "error", errorMessage: "Model stopped" }) });
        },
        abort: async () => {},
        extensionRunner: { emit: async () => {} },
        dispose: () => {},
      } }));
      const member = await runner.openMemberSession();
      const prompt = member.prompt("Investigate");
      const outcome = assert.rejects(prompt, mode === "close during preflight" ? /closed/ : /Model stopped/);
      try {
        await ready;
        if (mode === "close during preflight") {
          const closing = member.close();
          proceed();
          await closing;
        }
        await outcome;
        assert.equal(modelStarts, mode === "close during preflight" ? 0 : 1);
      } finally {
        proceed();
        await member.close();
      }
    });
  }
});

test("runner collects SDK usage for every terminal path", async (t) => {
  for (const status of ["completed", "failed", "aborted"] as const) {
    await t.test(status, async () => {
      const controller = new AbortController();
      const updates: SubagentUsage[] = [];
      const deltas: string[] = [];
      let listener: (event: AgentSessionEvent) => void = () => {};
      let disposed = false;
      let unsubscribed = false;
      const session = {
        bindExtensions: async () => {},
        subscribe: (callback) => { listener = callback; return () => { unsubscribed = true; }; },
        prompt: async () => {
          const message = assistant();
          listener({ type: "message_update", message, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Done", partial: message } });
          listener({ type: "message_end", message });
          assert.equal(updates.length, 1, "usage is published before prompt settles");
          listener({ type: "message_end", message: assistant({ timestamp: 2 }) });
          if (status === "aborted") controller.abort(new Error("Stopped"));
          if (status !== "completed") throw new Error("Prompt failed");
        },
        abort: async () => {},
        extensionRunner: { emit: async () => {} },
        dispose: () => { disposed = true; },
      } satisfies Pick<AgentSession, "bindExtensions" | "subscribe" | "prompt" | "abort" | "dispose"> & {
        extensionRunner: { emit(event: SessionShutdownEvent): Promise<unknown> };
      };
      // Only the SDK boundary is stubbed; event/message fixtures use the installed SDK types.
      const createSession: NonNullable<ConstructorParameters<typeof InProcessSubagentRunner>[1]> = async (options) => ({
        session,
        extensionsResult: options!.resourceLoader!.getExtensions(),
      });
      const runner = new InProcessSubagentRunner({
        agent: agent(), signal: controller.signal,
        onUsage: (usage) => updates.push(usage), onTextDelta: (delta) => deltas.push(delta),
      }, createSession);

      const result = await runner.run("Work");

      const expected = { inputTokens: 22, outputTokens: 14, cacheReadTokens: 10, cacheWriteTokens: 6, totalTokens: 52, cost: 0.74 };
      assert.equal(result.status, status);
      assert.deepEqual(result.usage, expected);
      assert.deepEqual(updates.at(-1), expected);
      assert.equal(result.turns, 2);
      assert.equal(result.result, "Done");
      assert.deepEqual(deltas, ["Done"]);
      assert.ok(disposed && unsubscribed);
    });
  }
});

test("runner distinguishes final assistant text from result fallback", async (t) => {
  for (const scenario of [
    { name: "report", content: [{ type: "text", text: "Report" }], result: "Report", marker: true },
    { name: "textless final message", content: [], result: "Earlier text", marker: false },
    { name: "blank final text", content: [{ type: "text", text: " \n" }], result: " \n", marker: false },
    { name: "no assistant message", content: undefined, result: "", marker: false },
  ] as const) {
    await t.test(scenario.name, async () => {
      let listener: (event: AgentSessionEvent) => void = () => {};
      const runner = new InProcessSubagentRunner({ agent: agent() }, async () => ({
        session: {
          bindExtensions: async () => {},
          subscribe: (callback) => { listener = callback; return () => {}; },
          prompt: async () => {
            if (scenario.content === undefined) return;
            listener({ type: "message_end", message: assistant({ content: [{ type: "text", text: "Earlier text" }], stopReason: "toolUse" }) });
            listener({ type: "message_end", message: assistant({ content: [...scenario.content] }) });
          },
          abort: async () => {},
          extensionRunner: { emit: async () => {} },
          dispose: () => {},
        },
      }));

      const outcome = await runner.run("Work");

      assert.equal(outcome.status, "completed");
      assert.equal(outcome.result, scenario.result);
      assert.equal(outcome.hasFinalAssistantText, scenario.marker);
    });
  }
});

test("runner checks cancellation after SDK preflight before starting the model", async () => {
  const controller = new AbortController();
  let modelStarted = false;
  const runner = new InProcessSubagentRunner({ agent: agent(), signal: controller.signal }, async () => ({
    session: {
      bindExtensions: async () => {},
      subscribe: () => () => {},
      prompt: async (_text, options) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        controller.abort(new Error("Stopped in preflight"));
        await new Promise<void>((resolve) => setImmediate(resolve));
        options?.preflightResult?.("started");
        modelStarted = true;
      },
      abort: async () => {},
      extensionRunner: { emit: async () => {} },
      dispose: () => {},
    },
  }));

  const outcome = await runner.run("Work");

  assert.equal(modelStarted, false);
  assert.equal(outcome.status, "aborted");
  assert.equal(outcome.error, "Stopped in preflight");
});

test("runner awaits shutdown before disposal on every terminal path", async (t) => {
  for (const scenario of [
    { name: "completed", status: "completed" },
    { name: "prompt failed", status: "failed" },
    { name: "aborted", status: "aborted" },
    { name: "abort rejected", status: "aborted" },
    { name: "bindExtensions failed", status: "failed" },
    { name: "shutdown rejected", status: "completed" },
  ] as const) {
    await t.test(scenario.name, async () => {
      const controller = new AbortController();
      const order: string[] = [];
      const shutdownError = new Error("Shutdown failed");
      const aborts = scenario.status === "aborted";
      let disposed = false;
      const session = {
        bindExtensions: async () => {
          order.push("bind");
          if (scenario.name === "bindExtensions failed") throw new Error("Binding failed");
        },
        subscribe: () => () => {},
        prompt: async () => {
          order.push("prompt");
          if (aborts) controller.abort(new Error("Stopped"));
          if (scenario.name === "prompt failed") throw new Error("Prompt failed");
        },
        abort: async () => {
          order.push("abort started");
          await new Promise<void>((resolve) => setImmediate(resolve));
          order.push("abort settled");
          if (scenario.name === "abort rejected") throw new Error("Abort failed");
        },
        extensionRunner: {
          emit: async (event) => {
            assert.deepEqual(event, { type: "session_shutdown", reason: "quit" });
            order.push("shutdown started");
            await new Promise<void>((resolve) => setImmediate(resolve));
            order.push("shutdown settled");
            if (scenario.name === "shutdown rejected") throw shutdownError;
          },
        },
        dispose: () => { disposed = true; order.push("dispose"); },
      } satisfies Pick<AgentSession, "bindExtensions" | "subscribe" | "prompt" | "abort" | "dispose"> & {
        extensionRunner: { emit(event: SessionShutdownEvent): Promise<unknown> };
      };
      const runner = new InProcessSubagentRunner({ agent: agent(), signal: controller.signal }, async () => ({ session }));

      if (scenario.name === "shutdown rejected") {
        await assert.rejects(runner.run("Work"), (error) => error === shutdownError);
      } else {
        const result = await runner.run("Work");
        assert.equal(result.status, scenario.status);
        if (scenario.name === "prompt failed") assert.equal(result.error, "Prompt failed");
        if (scenario.name === "bindExtensions failed") assert.match(result.error!, /Binding failed/);
      }

      assert.equal(disposed, true);
      assert.deepEqual(order, [
        "bind",
        ...(scenario.name === "bindExtensions failed" ? [] : ["prompt"]),
        ...(aborts ? ["abort started", "abort settled"] : []),
        "shutdown started", "shutdown settled", "dispose",
      ]);
    });
  }
});

test("runner isolates discovered resources but retains explicit factories", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rostrix-runner-"));
  try {
    await mkdir(join(cwd, ".pi", "extensions"), { recursive: true });
    await writeFile(join(cwd, ".pi", "extensions", "host.ts"), 'throw new Error("Host extension must not load");');
    await writeFile(join(cwd, "AGENTS.md"), "Host context must not load");
    const createSession: NonNullable<ConstructorParameters<typeof InProcessSubagentRunner>[1]> = async (options) => {
      const loader = options!.resourceLoader!;
      const extensions = loader.getExtensions();
      assert.deepEqual(extensions.errors, []);
      assert.equal(extensions.extensions.length, 3, "Only explicitly supplied and authorized factories load");
      const hostPolicy = extensions.extensions[0]!.handlers.get("tool_call")![0]!;
      const denied: ToolCallEvent = { type: "tool_call", toolCallId: "outside", toolName: "read", input: { path: "/denied" } };
      assert.deepEqual(await hostPolicy(denied), { block: true, reason: "Filesystem policy" });
      const toolNames = extensions.extensions.flatMap((extension) => [...extension.tools.keys()]);
      assert.ok(!toolNames.includes("codemode"));
      assert.ok(!toolNames.includes("tool_search"));
      assert.deepEqual(extensions.runtime.mcpServers.get("test")?.config, {
        url: "https://invalid.example/mcp",
        exposure: "hidden",
        toolExposure: { search: "direct" },
      });
      const policy = extensions.extensions[1]!.handlers.get("tool_call")![0]!;
      for (const [toolName, blocked] of [["read", false], ["mcp__test__search", false], ["mcp__test__write", true], ["bash", true], ["mcp__other__search", true], ["mcp__test__outside", true], ["mcp__test__othersearch", true]] as const) {
        const event: ToolCallEvent = { type: "tool_call", toolCallId: "parent/1", parentToolCallId: "parent", toolName, input: {} };
        const response = await policy(event);
        if (blocked) assert.deepEqual(response, { block: true, reason: `Tool ${toolName} is not allowed for agent test:worker` });
        else assert.equal(response, undefined);
      }
      assert.ok(options.excludeTools?.includes("mcp__test__write"), "denied tools should be forwarded as excludeTools");
      assert.ok(options.excludeTools?.includes("bash"), "disallowed built-ins should be forwarded as excludeTools");
      assert.ok(options.excludeTools?.includes("read_mcp_resource"), "disallowed MCP resource tools should be forwarded as excludeTools");
      assert.deepEqual(loader.getSkills().skills, []);
      assert.deepEqual(loader.getPrompts().prompts, []);
      assert.deepEqual(loader.getThemes().themes, []);
      assert.deepEqual(loader.getAgentsFiles().agentsFiles, []);
      assert.equal(loader.getSystemPrompt(), undefined);
      assert.deepEqual(loader.getAppendSystemPrompt(), []);
      throw new Error("Verified isolated loader");
    };
    const runner = new InProcessSubagentRunner({
      cwd,
      extensionFactories: [(pi) => {
        pi.on("tool_call", (event) => {
          if ("path" in event.input && event.input.path === "/denied") return { block: true, reason: "Filesystem policy" };
        });
      }],
      agent: agent({ allowedTools: ["read", "mcp__test__*"], toolAllowConstraints: [["read", "*search", "*write"]], parentActiveTools: ["read", "mcp__test__search", "mcp__test__write", "mcp__test__outside"], deniedTools: ["mcp__test__write"], mcpServers: { test: { url: "https://invalid.example/mcp" } } }),
    }, createSession);

    const result = await runner.run("Work");
    assert.equal(result.status, "failed");
    assert.match(result.error!, /Verified isolated loader/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("runner resolves requested models with the session runtime", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "rostrix-models-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const model = runtime.getModels()[0]!;
  assert.ok(model);
  for (const row of [
    { name: "no injected runtime", injected: false, requested: `${model.provider}/${model.id}`, valid: true },
    { name: "injected runtime", injected: true, requested: `${model.provider}/${model.id}`, valid: true },
    { name: "unknown model without runtime", injected: false, requested: "missing-provider/missing-model", valid: false },
    { name: "unknown model with runtime", injected: true, requested: "missing-provider/missing-model", valid: false },
    { name: "malformed model", injected: false, requested: "missing-provider", valid: false },
    { name: "empty model", injected: true, requested: "", valid: false },
  ]) {
    await t.test(row.name, async (t) => {
      const createRuntime = t.mock.method(ModelRuntime, "create", async (options: Parameters<typeof ModelRuntime.create>[0]) => {
        assert.deepEqual(options, { authPath: join(getAgentDir(), "auth.json"), modelsPath: join(getAgentDir(), "models.json") });
        return runtime;
      });
      let created = false;
      const runner = new InProcessSubagentRunner({
        agent: agent(), model: row.requested, ...(row.injected ? { modelRuntime: runtime } : {}),
      }, async (options) => {
        created = true;
        assert.equal(options.modelRuntime, runtime);
        assert.equal(options.model, model);
        return { session: {
          bindExtensions: async () => {}, subscribe: () => () => {}, prompt: async () => {},
          abort: async () => {}, dispose: () => {}, extensionRunner: { emit: async () => {} },
        } };
      });

      const result = await runner.run("Work");

      assert.equal(result.status, row.valid ? "completed" : "failed");
      assert.equal(created, row.valid);
      if (!row.valid) assert.match(result.error!, /(?:Invalid|Unknown) requested model:/);
      assert.equal(createRuntime.mock.callCount(), !row.injected && row.requested.includes("/") ? 1 : 0);
    });
  }
});

test("runner forwards only per-run thinking levels", async (t) => {
  for (const thinkingLevel of [undefined, "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    await t.test(thinkingLevel ?? "omitted", async () => {
      let created = false;
      const runner = new InProcessSubagentRunner({
        agent: agent(), ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      }, async (options) => {
        created = true;
        assert.equal(options.thinkingLevel, thinkingLevel);
        assert.equal(Object.hasOwn(options, "thinkingLevel"), thinkingLevel !== undefined);
        return { session: {
          bindExtensions: async () => {}, subscribe: () => () => {}, prompt: async () => {},
          abort: async () => {}, dispose: () => {}, extensionRunner: { emit: async () => {} },
        } };
      });

      const result = await runner.run("Work");

      assert.equal(result.status, "completed");
      assert.equal(created, true);
    });
  }
});

test("pre-aborted runner does not create a session", async () => {
  const controller = new AbortController();
  controller.abort();
  const runner = new InProcessSubagentRunner({ agent: agent(), signal: controller.signal }, async () => {
    assert.fail("No session should be created");
  });
  assert.equal((await runner.run("Work")).status, "aborted");
});

test("runner reports assistant error and aborted stopReasons as failed instead of completed", async (t) => {
  const cases = [
    {
      name: "assistant turn fails with errorMessage",
      messages: [assistant({ content: [{ type: "text", text: "Partial" }], stopReason: "toolUse" }), assistant({ content: [], stopReason: "error", errorMessage: "Provider rate limited" })],
      expectedStatus: "failed",
      expectedError: "Provider rate limited",
      expectedResult: "Partial",
    },
    {
      name: "assistant turn fails without errorMessage",
      messages: [assistant({ content: [], stopReason: "error" })],
      expectedStatus: "failed",
      expectedError: "Subagent model turn failed",
      expectedResult: undefined,
    },
    {
      name: "assistant turn ends with internal aborted stopReason",
      messages: [assistant({ content: [], stopReason: "aborted", errorMessage: "Stream closed unexpectedly" })],
      expectedStatus: "failed",
      expectedError: "Stream closed unexpectedly",
      expectedResult: undefined,
    },
    {
      name: "later successful turn clears earlier transient error",
      messages: [assistant({ content: [], stopReason: "error", errorMessage: "Transient" }), assistant({ content: [{ type: "text", text: "Recovered" }], stopReason: "stop" })],
      expectedStatus: "completed",
      expectedError: undefined,
      expectedResult: "Recovered",
    },
  ];

  for (const row of cases) {
    await t.test(row.name, async () => {
      let listener: (event: AgentSessionEvent) => void = () => {};
      const runner = new InProcessSubagentRunner({ agent: agent() }, async () => ({
        session: {
          bindExtensions: async () => {},
          subscribe: (callback) => { listener = callback; return () => {}; },
          prompt: async () => {
            for (const message of row.messages) {
              listener({ type: "message_end", message });
            }
          },
          abort: async () => {},
          extensionRunner: { emit: async () => {} },
          dispose: () => {},
        },
      }));

      const result = await runner.run("Work");

      assert.equal(result.status, row.expectedStatus);
      assert.equal(result.error, row.expectedError);
      assert.equal(result.result, row.expectedResult);
    });
  }
});

test("resolveInheritedExtensionPaths applies inherit modes, explicit paths, and exclusions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rostrix-ext-inherit-"));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "workspace");
  const userExt = join(agentDir, "extensions", "user-ext.ts");
  const projectExt = join(cwd, ".pi", "extensions", "project-ext.ts");
  const pkgDir = join(dir, "custom-pkg");
  const pkgEntry = join(pkgDir, "index.ts");
  const explicitFile = join(dir, "explicit-ext.ts");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(join(cwd, ".pi", "extensions"), { recursive: true });
  await mkdir(pkgDir, { recursive: true });
  const stub = "export default function () {}\n";
  await writeFile(userExt, stub);
  await writeFile(projectExt, stub);
  await writeFile(pkgEntry, stub);
  await writeFile(explicitFile, stub);

  const cases = [
    {
      name: "none isolates user and project extensions",
      extensions: { inherit: "none" as const, paths: [], exclude: [] },
      additionalExtensionPaths: undefined,
      excludeExtensionPaths: undefined,
      expected: [],
    },
    {
      name: "user loads agentDir extensions only",
      extensions: { inherit: "user" as const, paths: [], exclude: [] },
      additionalExtensionPaths: undefined,
      excludeExtensionPaths: undefined,
      expected: [userExt],
    },
    {
      name: "all loads both user and project extensions",
      extensions: { inherit: "all" as const, paths: [], exclude: [] },
      additionalExtensionPaths: undefined,
      excludeExtensionPaths: undefined,
      expected: [projectExt, userExt],
    },
    {
      name: "exclude filters out matching user extension and package dir",
      extensions: { inherit: "all" as const, paths: [pkgDir], exclude: [projectExt] },
      additionalExtensionPaths: [explicitFile, pkgEntry],
      excludeExtensionPaths: [pkgEntry],
      expected: [userExt, explicitFile],
    },
  ];

  try {
    for (const row of cases) {
      await t.test(row.name, async () => {
        const resolved = await resolveInheritedExtensionPaths({
          cwd,
          agentDir,
          agent: agent({ extensions: row.extensions }),
          additionalExtensionPaths: row.additionalExtensionPaths,
          excludeExtensionPaths: row.excludeExtensionPaths,
        });
        assert.deepEqual(resolved, row.expected);
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runner loads additionalExtensionPaths into child resourceLoader when enabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rostrix-runner-ext-"));
  const extPath = join(dir, "inherited.ts");
  await writeFile(extPath, "export default function (pi) { pi.on('session_start', async () => {}); }\n");

  try {
    let loadedPaths: string[] = [];
    const runner = new InProcessSubagentRunner(
      {
        agent: agent(),
        cwd: dir,
        additionalExtensionPaths: [extPath],
      },
      async (options) => {
        loadedPaths = options.resourceLoader?.getExtensions().extensions.map((ext) => ext.path) ?? [];
        return {
          session: {
            bindExtensions: async () => {},
            subscribe: () => () => {},
            prompt: async () => {},
            abort: async () => {},
            extensionRunner: { emit: async () => {} },
            dispose: () => {},
          },
        };
      },
    );

    const result = await runner.run("Work");

    assert.equal(result.status, "completed");
    assert.ok(loadedPaths.includes(extPath), `expected ${extPath} in ${JSON.stringify(loadedPaths)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runner isolates ModelRuntime when child extensions register providers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rostrix-runner-isolate-runtime-"));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "workspace");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const extPath = join(dir, "bridge-ext.ts");
  await writeFile(
    extPath,
    `export default function (pi) {
      let closed = false;
      pi.registerProvider("custom-bridge", {
        baseUrl: "https://child.example",
        apiKey: "child-key",
        api: "openai-completions",
        models: [{ id: "child-model", name: "Child Model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
      });
      pi.on("session_shutdown", async () => { closed = true; });
    }\n`,
  );

  const parentRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  parentRuntime.registerProvider("custom-bridge", {
    baseUrl: "https://parent.example",
    apiKey: "parent-key",
    api: "openai-completions",
    models: [{ id: "parent-model", name: "Parent Model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
  });

  try {
    let childRuntime: ModelRuntime | undefined;
    let childResolvedModelId: string | undefined;
    const runner = new InProcessSubagentRunner(
      {
        agent: agent(),
        cwd,
        model: "custom-bridge/child-model",
        modelRuntime: parentRuntime,
        parentSession: { _cwd: cwd, _agentDir: agentDir, modelRuntime: parentRuntime } as any,
        additionalExtensionPaths: [extPath],
      },
      async (options) => {
        childRuntime = options.modelRuntime;
        childResolvedModelId = options.model?.id;
        return {
          session: {
            bindExtensions: async () => {},
            subscribe: () => () => {},
            prompt: async () => {},
            abort: async () => {},
            extensionRunner: { emit: async () => {} },
            dispose: () => {},
          },
        };
      },
    );

    const result = await runner.run("Work");

    assert.equal(result.status, "completed");
    assert.notEqual(childRuntime, parentRuntime);
    assert.equal(childResolvedModelId, "child-model");
    assert.ok(childRuntime?.getModel("custom-bridge", "child-model"));
    assert.ok(parentRuntime.getModel("custom-bridge", "parent-model"));
    assert.equal(parentRuntime.getModel("custom-bridge", "child-model"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runner publishes streaming usage on message_update without duplicating unchanged message_end", async () => {
  const updates: SubagentUsage[] = [];
  let listener: (event: AgentSessionEvent) => void = () => {};
  const session = {
    bindExtensions: async () => {},
    subscribe: (callback: (event: AgentSessionEvent) => void) => { listener = callback; return () => {}; },
    prompt: async () => {
      const partial1 = assistant({
        usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 3, totalTokens: 20, cost: { input: 0.1, output: 0.02, cacheRead: 0.01, cacheWrite: 0.01, total: 0.14 } },
      });
      const partial2 = assistant({
        usage: { input: 10, output: 7, cacheRead: 5, cacheWrite: 3, totalTokens: 25, cost: { input: 0.1, output: 0.07, cacheRead: 0.01, cacheWrite: 0.01, total: 0.19 } },
      });
      listener({ type: "message_update", message: partial1, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hi", partial: partial1 } });
      listener({ type: "message_update", message: partial1, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "!", partial: partial1 } });
      assert.equal(updates.length, 1);
      listener({ type: "message_update", message: partial2, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " there", partial: partial2 } });
      assert.equal(updates.length, 2);
      listener({ type: "message_end", message: partial2 });
      assert.equal(updates.length, 2);
    },
    abort: async () => {},
    extensionRunner: { emit: async () => {} },
    dispose: () => {},
  } satisfies Pick<AgentSession, "bindExtensions" | "subscribe" | "prompt" | "abort" | "dispose"> & {
    extensionRunner: { emit(event: SessionShutdownEvent): Promise<unknown> };
  };

  const runner = new InProcessSubagentRunner(
    { agent: agent(), onUsage: (usage) => updates.push(usage) },
    async () => ({ session }),
  );
  const result = await runner.run("Work");

  assert.equal(result.status, "completed");
  assert.deepEqual(updates, [
    { inputTokens: 10, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 3, totalTokens: 20, cost: 0.14 },
    { inputTokens: 10, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 3, totalTokens: 25, cost: 0.19 },
  ]);
  assert.deepEqual(result.usage, updates[1]);
});

test("runner publishes estimated streaming usage when provider leaves interim usage at zero and reconciles on message_end", async () => {
  const updates: SubagentUsage[] = [];
  let listener: (event: AgentSessionEvent) => void = () => {};
  const zeroUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const session = {
    bindExtensions: async () => {},
    subscribe: (callback: (event: AgentSessionEvent) => void) => { listener = callback; return () => {}; },
    prompt: async () => {
      const partial1 = assistant({ usage: zeroUsage });
      listener({ type: "message_start", message: partial1 });
      // 4 chars -> 1 est. token
      listener({ type: "message_update", message: partial1, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "abcd", partial: partial1 } });
      // +8 chars (12 total) -> 3 est. tokens
      listener({ type: "message_update", message: partial1, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "12345678", partial: partial1 } });
      // Final SDK usage replaces (does not add to) the estimate
      const final1 = assistant({
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 130, cost: { input: 0.01, output: 0.002, cacheRead: 0.001, cacheWrite: 0, total: 0.013 } },
      });
      listener({ type: "message_end", message: final1 });

      // Turn 2: settled turn 1 + turn 2 estimate
      const partial2 = assistant({ usage: zeroUsage });
      listener({ type: "message_start", message: partial2 });
      listener({ type: "message_update", message: partial2, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "12345678", partial: partial2 } });
      const final2 = assistant({
        usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0.005, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.006 } },
      });
      listener({ type: "message_end", message: final2 });
    },
    abort: async () => {},
    extensionRunner: { emit: async () => {} },
    dispose: () => {},
  } satisfies Pick<AgentSession, "bindExtensions" | "subscribe" | "prompt" | "abort" | "dispose"> & {
    extensionRunner: { emit(event: SessionShutdownEvent): Promise<unknown> };
  };

  const runner = new InProcessSubagentRunner(
    { agent: agent(), onUsage: (usage) => updates.push(usage) },
    async () => ({ session }),
  );
  const result = await runner.run("Work");

  assert.equal(result.status, "completed");
  assert.deepEqual(updates, [
    { inputTokens: 0, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1, cost: 0, estimated: true },
    { inputTokens: 0, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3, cost: 0, estimated: true },
    { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 0, totalTokens: 130, cost: 0.013 },
    { inputTokens: 100, outputTokens: 22, cacheReadTokens: 10, cacheWriteTokens: 0, totalTokens: 132, cost: 0.013, estimated: true },
    { inputTokens: 150, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 0, totalTokens: 190, cost: 0.019 },
  ]);
  assert.deepEqual(result.usage, updates[4]);
});

test("runner configures system prompt and append overrides instead of prefixing the task prompt", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rostrix-runner-prompts-"));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "workspace");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(agentDir, "SYSTEM.md"), "User system prompt");
  await writeFile(join(cwd, ".pi", "SYSTEM.md"), "Project system prompt");
  await writeFile(join(agentDir, "APPEND_SYSTEM.md"), "User append prompt");
  await writeFile(join(cwd, ".pi", "APPEND_SYSTEM.md"), "Project append prompt");

  const cases = [
    {
      name: "none isolates ambient prompt files and leaves custom prompt unset",
      overrides: {},
      expectedSystem: undefined,
      expectedAppend: [],
    },
    {
      name: "agent systemPrompt, appendPrompt, and guidelines apply to resourceLoader without touching user prompt",
      overrides: {
        systemPrompt: "Role system",
        appendPrompt: "Role addendum",
        promptGuidelines: ["Rule A", "Rule B"],
      },
      expectedSystem: "Role system",
      expectedAppend: ["Role addendum", "Guidelines:\n- Rule A\n- Rule B"],
    },
    {
      name: "inherit user SYSTEM.md and APPEND_SYSTEM.md combines with agent prompt",
      overrides: {
        inheritSystemPrompt: "user" as const,
        inheritAppendSystemPrompt: "user" as const,
        systemPrompt: "Role system",
        appendPrompt: "Role addendum",
      },
      expectedSystem: "User system prompt\n\nRole system",
      expectedAppend: ["User append prompt", "Role addendum"],
    },
    {
      name: "inherit project overrides user for SYSTEM.md and APPEND_SYSTEM.md",
      overrides: {
        inheritSystemPrompt: "all" as const,
        inheritAppendSystemPrompt: "project" as const,
      },
      expectedSystem: "Project system prompt",
      expectedAppend: ["Project append prompt"],
    },
    {
      name: "directory collision at SYSTEM.md skips directory instead of failing",
      setup: async () => {
        await rm(join(cwd, ".pi", "SYSTEM.md"), { force: true });
        await mkdir(join(cwd, ".pi", "SYSTEM.md"), { recursive: true });
      },
      overrides: {
        inheritSystemPrompt: "all" as const,
      },
      expectedSystem: "User system prompt",
      expectedAppend: [],
    },
  ];

  try {
    for (const row of cases) {
      await t.test(row.name, async () => {
        if (row.setup) await row.setup();
        let loaderSystemPrompt: string | undefined;
        let loaderAppendPrompt: string[] = [];
        let sentPrompt: string | undefined;

        const runner = new InProcessSubagentRunner(
          {
            agent: agent(row.overrides),
            cwd,
            parentSession: { _cwd: cwd, _agentDir: agentDir } as any,
          },
          async (options) => {
            loaderSystemPrompt = options.resourceLoader?.getSystemPrompt();
            loaderAppendPrompt = options.resourceLoader?.getAppendSystemPrompt() ?? [];
            return {
              session: {
                bindExtensions: async () => {},
                subscribe: () => () => {},
                prompt: async (prompt) => { sentPrompt = prompt; },
                abort: async () => {},
                extensionRunner: { emit: async () => {} },
                dispose: () => {},
              },
            };
          },
        );

        const result = await runner.run("Actual user task");
        assert.equal(result.status, "completed");
        assert.equal(loaderSystemPrompt, row.expectedSystem);
        assert.deepEqual(loaderAppendPrompt, row.expectedAppend);
        assert.equal(sentPrompt, "Actual user task");
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveContextFiles and runner enforce contextFiles inherit modes, explicit paths, and exclusions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rostrix-runner-context-"));
  const agentDir = join(dir, "agent");
  const parentRepo = join(dir, "repo");
  const cwd = join(parentRepo, "sub");
  const explicitDir = join(dir, "explicit-dir");
  const explicitFile = join(dir, "extra-context.md");
  const tildeIncluded = join(dir, "tilde-included.md");
  const tildeExcluded = join(dir, "tilde-excluded.md");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(explicitDir, { recursive: true });
  await writeFile(join(agentDir, "AGENTS.md"), "User context");
  await writeFile(join(parentRepo, "AGENTS.md"), "Repo parent context");
  await writeFile(join(cwd, "AGENTS.md"), "Workspace context");
  await writeFile(join(explicitDir, "AGENTS.override.md"), "Explicit override dir context");
  await writeFile(explicitFile, "Explicit file context");
  await writeFile(tildeIncluded, "Tilde file context");
  await writeFile(tildeExcluded, "Tilde excluded context");

  const previousHome = process.env.HOME;
  process.env.HOME = dir;

  const cases = [
    {
      name: "none without paths returns undefined and keeps loader isolated",
      contextFiles: { inherit: "none" as const, paths: [], exclude: [] },
      expectedContents: [],
    },
    {
      name: "user loads only global agentDir context file",
      contextFiles: { inherit: "user" as const, paths: [], exclude: [] },
      expectedContents: ["User context"],
    },
    {
      name: "project loads ancestor context files without user file",
      contextFiles: { inherit: "project" as const, paths: [], exclude: [] },
      expectedContents: ["Repo parent context", "Workspace context"],
    },
    {
      name: "all with explicit dir, file, and exclude drops excluded and appends explicit",
      contextFiles: {
        inherit: "all" as const,
        paths: [explicitDir, explicitFile, "~/tilde-included.md", "~/tilde-excluded.md"],
        exclude: [join(parentRepo, "AGENTS.md"), "~/tilde-excluded.md"],
      },
      expectedContents: ["User context", "Workspace context", "Explicit override dir context", "Explicit file context", "Tilde file context"],
    },
  ];

  try {
    for (const row of cases) {
      await t.test(row.name, async () => {
        const direct = resolveContextFiles({ cwd, agentDir, contextFiles: row.contextFiles });
        if (row.contextFiles.inherit === "none" && row.contextFiles.paths.length === 0) {
          assert.equal(direct, undefined);
        } else {
          assert.deepEqual(direct?.map((f) => f.content), row.expectedContents);
        }

        let loadedContents: string[] = [];
        const runner = new InProcessSubagentRunner(
          {
            agent: agent({ contextFiles: row.contextFiles }),
            cwd,
            parentSession: { _cwd: cwd, _agentDir: agentDir } as any,
          },
          async (options) => {
            loadedContents = options.resourceLoader?.getAgentsFiles().agentsFiles.map((f) => f.content) ?? [];
            return {
              session: {
                bindExtensions: async () => {},
                subscribe: () => () => {},
                prompt: async () => {},
                abort: async () => {},
                extensionRunner: { emit: async () => {} },
                dispose: () => {},
              },
            };
          },
        );

        const result = await runner.run("Work");
        assert.equal(result.status, "completed");
        assert.deepEqual(loadedContents, row.expectedContents);
      });
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("runner filters inherited and explicit skills and promptTemplates", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rostrix-runner-skills-prompts-"));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "workspace");
  const globalSkillDir = join(dir, ".agents", "skills", "global-skill");
  const userSkillDir = join(agentDir, "skills", "user-skill");
  const projectSkillDir = join(cwd, ".pi", "skills", "project-skill");
  const blockedSkillDir = join(cwd, ".pi", "skills", "blocked-skill");
  const extraSkillDir = join(dir, "extra-skills", "extra-skill");
  const userPromptDir = join(agentDir, "prompts");
  const projectPromptDir = join(cwd, ".pi", "prompts");
  const extraPromptFile = join(dir, "extra-template.md");

  for (const d of [globalSkillDir, userSkillDir, projectSkillDir, blockedSkillDir, extraSkillDir, userPromptDir, projectPromptDir]) {
    await mkdir(d, { recursive: true });
  }
  await writeFile(join(globalSkillDir, "SKILL.md"), "---\nname: global-skill\ndescription: Global skill\n---\nGlobal body\n");
  await writeFile(join(userSkillDir, "SKILL.md"), "---\nname: user-skill\ndescription: User skill\n---\nUser body\n");
  await writeFile(join(projectSkillDir, "SKILL.md"), "---\nname: project-skill\ndescription: Project skill\n---\nProject body\n");
  await writeFile(join(blockedSkillDir, "SKILL.md"), "---\nname: blocked-skill\ndescription: Blocked skill\n---\nBlocked body\n");
  await writeFile(join(extraSkillDir, "SKILL.md"), "---\nname: extra-skill\ndescription: Extra skill\n---\nExtra body\n");
  await writeFile(join(userPromptDir, "user-tpl.md"), "---\ndescription: User template\n---\nHello\n");
  await writeFile(join(projectPromptDir, "project-tpl.md"), "---\ndescription: Project template\n---\nWorld\n");
  await writeFile(extraPromptFile, "---\ndescription: Extra template\n---\nExtra\n");

  const cases = [
    {
      name: "none isolates both skills and prompt templates",
      overrides: {},
      expectedSkills: [],
      expectedPrompts: [],
    },
    {
      name: "user inherits only user skills and templates",
      overrides: {
        skills: { inherit: "user" as const, paths: [], exclude: [] },
        promptTemplates: { inherit: "user" as const, paths: [], exclude: [], deny: [] },
      },
      expectedSkills: ["global-skill", "user-skill"],
      expectedPrompts: ["user-tpl"],
    },
    {
      name: "all with explicit paths, exclude, allow, allowConstraints, and deny filters cleanly",
      overrides: {
        skills: { inherit: "all" as const, paths: [extraSkillDir], exclude: [userSkillDir] },
        allowedSkills: ["extra-*", "project-*"],
        skillAllowConstraints: [["*-skill"]],
        deniedSkills: ["blocked-skill"],
        promptTemplates: {
          inherit: "all" as const,
          paths: [extraPromptFile],
          exclude: [join(userPromptDir, "user-tpl.md")],
          allow: ["project-*", basename(extraPromptFile, ".md")],
          deny: [basename(extraPromptFile, ".md")],
        },
      },
      expectedSkills: ["extra-skill", "project-skill"],
      expectedPrompts: ["project-tpl"],
    },
  ];

  // Pi also discovers ~/.agents/skills independently of agentDir.
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  try {
    for (const row of cases) {
      await t.test(row.name, async () => {
        let skillNames: string[] = [];
        let promptNames: string[] = [];
        const runner = new InProcessSubagentRunner(
          {
            agent: agent(row.overrides),
            cwd,
            parentSession: { _cwd: cwd, _agentDir: agentDir } as any,
          },
          async (options) => {
            skillNames = (options.resourceLoader?.getSkills().skills.map((s) => s.name) ?? []).sort();
            promptNames = (options.resourceLoader?.getPrompts().prompts.map((p) => p.name) ?? []).sort();
            return {
              session: {
                bindExtensions: async () => {},
                subscribe: () => () => {},
                prompt: async () => {},
                abort: async () => {},
                extensionRunner: { emit: async () => {} },
                dispose: () => {},
              },
            };
          },
        );

        const result = await runner.run("Work");
        assert.equal(result.status, "completed");
        assert.deepEqual(skillNames, row.expectedSkills);
        assert.deepEqual(promptNames, row.expectedPrompts);
      });
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("runner skips session.prompt when signal aborts during session setup", async () => {
  const ac = new AbortController();
  let promptCalled = false;
  let disposed = false;

  const runner = new InProcessSubagentRunner(
    {
      agent: agent(),
      cwd: process.cwd(),
      signal: ac.signal,
    },
    async () => {
      ac.abort("Timed out during setup");
      return {
        session: {
          bindExtensions: async () => {},
          subscribe: () => () => {},
          prompt: async () => {
            promptCalled = true;
          },
          abort: async () => {},
          extensionRunner: { emit: async () => {} },
          dispose: () => {
            disposed = true;
          },
        },
      };
    },
  );

  const result = await runner.run("Work");
  assert.equal(promptCalled, false);
  assert.equal(disposed, true);
  assert.equal(result.status, "aborted");
  assert.equal(result.error, "Timed out during setup");
});

test("runner forwards child uiContext notifications and extension errors to onNotice", async () => {
  const notices: Array<{ level: string; text: string }> = [];
  const runner = new InProcessSubagentRunner(
    { agent: agent(), onNotice: (notice) => notices.push(notice) },
    async () => ({
      session: {
        bindExtensions: async (bindings) => {
          bindings.uiContext?.notify("Blocked read on /etc/passwd", "warning");
          bindings.uiContext?.notify("Background info", "info");
          bindings.onError?.({ extensionPath: "child.ts", event: "tool_call", error: "Extension crashed" });
        },
        subscribe: () => () => {},
        prompt: async () => {},
        abort: async () => {},
        extensionRunner: { emit: async () => {} },
        dispose: () => {},
      },
    }),
  );

  const result = await runner.run("Work");
  assert.equal(result.status, "completed");
  assert.deepEqual(notices, [
    { level: "warning", text: "Blocked read on /etc/passwd" },
    { level: "info", text: "Background info" },
    { level: "error", text: "tool_call: Extension crashed" },
  ]);
});

test("runner preserves reported message_update usage when message_end usage is zero", async () => {
  let listener: (event: AgentSessionEvent) => void = () => {};
  const zeroUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const runner = new InProcessSubagentRunner(
    { agent: agent() },
    async () => ({
      session: {
        bindExtensions: async () => {},
        subscribe: (callback) => { listener = callback; return () => {}; },
        prompt: async () => {
          const turn1 = assistant({
            usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 135, cost: { input: 0.01, output: 0.002, cacheRead: 0.001, cacheWrite: 0.001, total: 0.014 } },
          });
          listener({ type: "message_start", message: turn1 });
          listener({ type: "message_update", message: turn1, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a", partial: turn1 } });
          listener({ type: "message_end", message: assistant({ usage: zeroUsage }) });

          const turn2 = assistant({
            usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0.005, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.006 } },
          });
          listener({ type: "message_start", message: turn2 });
          listener({ type: "message_end", message: turn2 });
        },
        abort: async () => {},
        extensionRunner: { emit: async () => {} },
        dispose: () => {},
      },
    }),
  );

  const result = await runner.run("Work");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.usage, {
    inputTokens: 150,
    outputTokens: 30,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
    totalTokens: 195,
    cost: 0.02,
  });
});

test("runner does not overwrite reported message_update usage with delta estimate or drop it when message_end omits usage", async () => {
  let listener: (event: AgentSessionEvent) => void = () => {};
  const zeroUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const runner = new InProcessSubagentRunner(
    { agent: agent() },
    async () => ({
      session: {
        bindExtensions: async () => {},
        subscribe: (callback) => { listener = callback; return () => {}; },
        prompt: async () => {
          const reported = assistant({
            usage: { input: 80, output: 15, cacheRead: 5, cacheWrite: 0, totalTokens: 100, cost: { input: 0.008, output: 0.0015, cacheRead: 0.0005, cacheWrite: 0, total: 0.01 } },
          });
          const trailingZero = assistant({ usage: zeroUsage });
          const missingUsage = assistant();
          delete (missingUsage as any).usage;

          listener({ type: "message_start", message: reported });
          listener({ type: "message_update", message: reported, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello", partial: reported } });
          listener({ type: "message_update", message: trailingZero, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " world", partial: trailingZero } });
          listener({ type: "message_end", message: missingUsage });
        },
        abort: async () => {},
        extensionRunner: { emit: async () => {} },
        dispose: () => {},
      },
    }),
  );

  const result = await runner.run("Work");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.usage, {
    inputTokens: 80,
    outputTokens: 15,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
    totalTokens: 100,
    cost: 0.01,
  });
});

test("runner reads authoritative cumulative stats from session.getSessionStats like the native footer", async () => {
  let listener: (event: AgentSessionEvent) => void = () => {};
  const published: Array<{ inputTokens: number; outputTokens: number; totalTokens: number; cost: number }> = [];
  let stats = {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
  const runner = new InProcessSubagentRunner(
    {
      agent: agent(),
      onUsage: (u) => published.push({ inputTokens: u.inputTokens, outputTokens: u.outputTokens, totalTokens: u.totalTokens, cost: u.cost }),
    },
    async () => ({
      session: {
        bindExtensions: async () => {},
        subscribe: (callback) => { listener = callback; return () => {}; },
        getSessionStats: () => stats as any,
        prompt: async () => {
          const msg = assistant({
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          });
          listener({ type: "message_start", message: msg });
          listener({ type: "message_end", message: msg });
          stats = {
            tokens: { input: 240, output: 60, cacheRead: 100, cacheWrite: 20, total: 420 },
            cost: 0.045,
          };
          listener({ type: "turn_end", message: msg, toolResults: [] });
        },
        abort: async () => {},
        extensionRunner: { emit: async () => {} },
        dispose: () => {},
      },
    }),
  );

  const result = await runner.run("Work");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.usage, {
    inputTokens: 240,
    outputTokens: 60,
    cacheReadTokens: 100,
    cacheWriteTokens: 20,
    totalTokens: 420,
    cost: 0.045,
  });
  assert.deepEqual(published.at(-1), {
    inputTokens: 240,
    outputTokens: 60,
    totalTokens: 420,
    cost: 0.045,
  });
});

test("runner estimates output and preserves totalTokens when streaming message_update only reports totalTokens", async () => {
  let listener: (event: AgentSessionEvent) => void = () => {};
  const published: Array<{ inputTokens: number; outputTokens: number; totalTokens: number; cost: number; estimated?: boolean }> = [];
  const runner = new InProcessSubagentRunner(
    {
      agent: agent(),
      onUsage: (u) => published.push({
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        totalTokens: u.totalTokens,
        cost: u.cost,
        ...(u.estimated ? { estimated: true } : {}),
      }),
    },
    async () => ({
      session: {
        bindExtensions: async () => {},
        subscribe: (callback) => { listener = callback; return () => {}; },
        prompt: async () => {
          const totalOnly = assistant({
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 3755, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          });
          const finalMsg = assistant({
            usage: { input: 3000, output: 755, cacheRead: 0, cacheWrite: 0, totalTokens: 3755, cost: { input: 0.003, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.006 } },
          });
          listener({ type: "message_start", message: totalOnly });
          listener({ type: "message_update", message: totalOnly, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "12345678", partial: totalOnly } });
          listener({ type: "message_end", message: finalMsg });
        },
        abort: async () => {},
        extensionRunner: { emit: async () => {} },
        dispose: () => {},
      },
    }),
  );

  const result = await runner.run("Work");
  assert.equal(result.status, "completed");
  assert.deepEqual(published[0], {
    inputTokens: 0,
    outputTokens: 2,
    totalTokens: 3755,
    cost: 0,
    estimated: true,
  });
  assert.deepEqual(result.usage, {
    inputTokens: 3000,
    outputTokens: 755,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 3755,
    cost: 0.006,
  });
});

