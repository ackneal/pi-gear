import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { setupExtension } from "../index.ts";
import { childArgs } from "../team/process.ts";
import { researcherProfile } from "../agents/researcher/profile.ts";
import { FIRECRAWL_RESEARCHER_SYSTEM_PROMPT, RESEARCHER_SYSTEM_PROMPT } from "../agents/researcher/prompt.ts";
import { reviewerProfile } from "../agents/reviewer/profile.ts";
import { workerProfile } from "../agents/worker/profile.ts";
import type { Runtime } from "pi-rostrix";

const agentDir = mkdtempSync(join(tmpdir(), "gear-extension-loader-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

for (const { profile, extension, expectedServers } of [
  { profile: researcherProfile, extension: new URL("../agents/researcher/extension.ts", import.meta.url), expectedServers: ["exa", "gh_grep"] },
  { profile: workerProfile, extension: new URL("../index.ts", import.meta.url), expectedServers: [] },
  { profile: reviewerProfile, extension: new URL("../index.ts", import.meta.url), expectedServers: [] },
]) {
  test(`${profile.id} child loads one shared runtime without recursive subagents`, async () => {
    const previous = process.env.PI_GEAR_CHILD;
    process.env.PI_GEAR_CHILD = "1";
    try {
      const root = fileURLToPath(new URL("../", import.meta.url));
      const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
      const args = childArgs(profile, "test", extension);
      const paths = args.flatMap((arg, index) => arg === "--extension" ? [args[index + 1]] : []);
      const loaderUrl = new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
      const { loadExtensions } = await import(loaderUrl.href);

      const result = await loadExtensions(paths, root);

      assert.deepEqual(result.errors, []);
      assert.equal(result.extensions.filter((loaded: { path: string }) => loaded.path === entry).length, 1);
      const runtime = result.extensions.find((loaded: { path: string }) => loaded.path === entry);
      assert.ok(runtime.handlers.has("tool_call"));
      assert.ok(runtime.handlers.has("user_bash"));
      assert.ok(runtime.handlers.has("session_start"));
      assert.equal(runtime.commands.size, 0);
      assert.equal(runtime.tools.has("researcher"), false);
      assert.equal(runtime.tools.has("worker"), false);
      assert.equal(runtime.tools.has("reviewer"), false);
      assert.equal(runtime.tools.has("request_command"), false);
      for (const loaded of result.extensions) {
        if (loaded.path !== entry) assert.equal(loaded.handlers.size, 0);
      }
      assert.deepEqual(result.runtime.mcpServers.list().map(({ name }: { name: string }) => name), expectedServers);
    } finally {
      if (previous === undefined) delete process.env.PI_GEAR_CHILD;
      else process.env.PI_GEAR_CHILD = previous;
    }
  });
}

test("in-process child explicitly loads safety policies without host UI or recursive agents", async () => {
  const previous = process.env.PI_GEAR_CHILD;
  const loader = new DefaultResourceLoader({
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    agentDir: fileURLToPath(new URL("../../../.pi", import.meta.url)),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [(pi) => setupExtension(pi, { child: true })],
  });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);
  const child = result.extensions[0]!;
  assert.ok(child.handlers.has("tool_call"));
  assert.ok(child.handlers.has("user_bash"));
  assert.equal(child.handlers.get("agent_start")?.length, 1);
  assert.equal(child.handlers.get("agent_settled")?.length, 1);
  assert.equal(child.commands.size, 0);
  for (const tool of ["researcher", "worker", "reviewer", "request_command"]) {
    assert.equal(child.tools.has(tool), false, tool);
  }
  assert.equal(process.env.PI_GEAR_CHILD, previous);
});

test("Pi's extension loader loads gear with its package aliases", async () => {
  const previous = process.env.PI_GEAR_CHILD;
  delete process.env.PI_GEAR_CHILD;
  try {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
    const loaderUrl = new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
    const { loadExtensions } = await import(loaderUrl.href);
    const result = await loadExtensions([entry], root);

    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);
    assert.equal(result.extensions[0].tools.has("request_command"), true);
    assert.equal(result.extensions[0].commands.has("gear:sandbox"), true);
    assert.equal(result.extensions[0].handlers.get("agent_start")?.length, 3);
    assert.equal(result.extensions[0].handlers.get("agent_settled")?.length, 4);
  } finally {
    if (previous === undefined) delete process.env.PI_GEAR_CHILD;
    else process.env.PI_GEAR_CHILD = previous;
  }
});

test("Pi's extension loader registers researcher native MCP servers", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = fileURLToPath(new URL("../agents/researcher/extension.ts", import.meta.url));
  const loaderUrl = new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { loadExtensions } = await import(loaderUrl.href);

  const result = await loadExtensions([entry], root);

  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions[0].handlers.size, 0);
  assert.equal(result.extensions[0].tools.size, 0);
  assert.deepEqual(result.runtime.mcpServers.list().map(({ name, config }: { name: string; config: unknown }) => ({ name, config })), [
    {
      name: "exa",
      config: {
        url: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa",
        exposure: "hidden",
        toolExposure: { web_search_exa: "direct", web_fetch_exa: "direct" },
      },
    },
    {
      name: "gh_grep",
      config: {
        url: "https://mcp.grep.app",
        exposure: "hidden",
        toolExposure: { searchGitHub: "direct" },
      },
    },
  ]);
});

for (const enabled of [false, true]) {
  test(`both researcher runtimes use the same MCP gate (enabled: ${enabled})`, async (t) => {
    const runtimeSymbol = Symbol.for("pi.rostrix.runtime");
    const currentRuntime = () => Reflect.get(globalThis, runtimeSymbol) as Runtime | undefined;
    await currentRuntime()?.dispose();
    t.after(async () => { await currentRuntime()?.dispose(); });
    const fixtureKey = "fixture-loader-key";
    t.mock.method(console, "warn", () => {});
    const previousKey = process.env.GEAR_TEST_FIRECRAWL_KEY;
    process.env.GEAR_TEST_FIRECRAWL_KEY = fixtureKey;
    mkdirSync(join(agentDir, "gear"), { recursive: true });
    const config = join(agentDir, "gear", "config.json");
    writeFileSync(config, JSON.stringify({ version: 1, filesystem: { rules: [] }, ...(enabled ? { firecrawl: { apiKey: { source: "env", name: "GEAR_TEST_FIRECRAWL_KEY" } } } : {}) }));
    t.after(() => {
      rmSync(config);
      if (previousKey === undefined) delete process.env.GEAR_TEST_FIRECRAWL_KEY;
      else process.env.GEAR_TEST_FIRECRAWL_KEY = previousKey;
    });
    const root = fileURLToPath(new URL("../", import.meta.url));
    const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
    const childEntry = fileURLToPath(new URL("../agents/researcher/extension.ts", import.meta.url));
    const loaderUrl = new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
    const { loadExtensions } = await import(loaderUrl.href);

    const host = await loadExtensions([entry], root);
    const child = await loadExtensions([childEntry], root);

    assert.deepEqual(host.errors, []);
    assert.deepEqual(child.errors, []);
    const researcher = currentRuntime()!.resolveAgent("gear:researcher");
    const registered = Object.fromEntries(child.runtime.mcpServers.list().map(({ name, config }: { name: string; config: unknown }) => [name, config]));
    assert.deepEqual(registered, researcher.mcpServers);
    assert.deepEqual(registered.firecrawl, enabled ? {
      url: "https://mcp.firecrawl.dev/v2/mcp",
      headers: { Authorization: `Bearer ${fixtureKey}` },
      exposure: "hidden",
      toolExposure: { firecrawl_search: "direct", firecrawl_scrape: "direct" },
    } : undefined);
    assert.deepEqual(researcher.allowedTools?.filter((name) => name.includes("firecrawl")), enabled ? ["mcp__firecrawl__firecrawl_search", "mcp__firecrawl__firecrawl_scrape"] : []);
    assert.equal(researcher.systemPrompt?.includes("mcp__firecrawl__firecrawl_search"), enabled);
    assert.match(researcher.systemPrompt ?? "", /mcp__exa__web_search_exa/);
    assert.ok(!researcher.systemPrompt?.includes(fixtureKey));
  });
}

test("researcher child removes stale Firecrawl prompt instructions if the key disappears before loading", async (t) => {
  const argvLength = process.argv.length;
  const previousChild = process.env.PI_GEAR_CHILD;
  process.argv.push("--system-prompt", FIRECRAWL_RESEARCHER_SYSTEM_PROMPT);
  process.env.PI_GEAR_CHILD = "1";
  t.after(() => {
    process.argv.length = argvLength;
    if (previousChild === undefined) delete process.env.PI_GEAR_CHILD;
    else process.env.PI_GEAR_CHILD = previousChild;
  });
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = new URL("../agents/researcher/extension.ts", import.meta.url);
  const paths = childArgs(researcherProfile, "test", entry).flatMap((arg, index, args) => arg === "--extension" ? [args[index + 1]!] : []);
  const loaderUrl = new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { loadExtensions } = await import(loaderUrl.href);
  const runnerUrl = new URL("./core/extensions/runner.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { ExtensionRunner } = await import(runnerUrl.href);
  const promptUrl = new URL("./core/system-prompt.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { normalizeBuildSystemPromptOptions, buildSystemPrompt } = await import(promptUrl.href);
  const promptOptions = normalizeBuildSystemPromptOptions({ cwd: root, customPrompt: FIRECRAWL_RESEARCHER_SYSTEM_PROMPT });

  const result = await loadExtensions(paths, root);
  const runner = new ExtensionRunner(result.extensions, result.runtime, root, {} as never, {} as never);
  const errors: unknown[] = [];
  runner.onError((err: unknown) => errors.push(err));
  const beforeStart = await runner.emitBeforeAgentStart({ messageType: "user", prompt: "inspect" }, promptOptions);

  assert.deepEqual(result.errors, []);
  assert.deepEqual(errors, []);
  assert.equal(result.runtime.mcpServers.get("firecrawl"), undefined);
  assert.equal(beforeStart.systemPromptOptions.customPrompt, RESEARCHER_SYSTEM_PROMPT);
  assert.ok(buildSystemPrompt(beforeStart.systemPromptOptions).includes(RESEARCHER_SYSTEM_PROMPT));
  assert.doesNotMatch(buildSystemPrompt(beforeStart.systemPromptOptions), /firecrawl/i);
});
