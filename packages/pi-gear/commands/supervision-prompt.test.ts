import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RUNTIME_SYMBOL, type Runtime } from "pi-rostrix";

const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
const { loadExtensions } = await import(new URL("./core/extensions/loader.js", sdk).href);
const { normalizeBuildSystemPromptOptions, buildSystemPrompt } = await import(new URL("./core/system-prompt.js", sdk).href);

test("Gear and Rostrix compose their own prompt contracts through Pi's extension loader", async () => {
  const shared = globalThis as typeof globalThis & { [RUNTIME_SYMBOL]?: Runtime };
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
  const previousChild = process.env.PI_GEAR_CHILD;
  delete process.env.PI_GEAR_CHILD;
  try {
    const loaded = await loadExtensions([entry], root);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
    const runtime = shared[RUNTIME_SYMBOL];
    assert.ok(runtime);
    assert.equal(runtime.getActiveAgent(), undefined);

    for (const selectedTools of [["team", "team_board_post"], ["team_board_post"], ["read"]]) {
      const options = normalizeBuildSystemPromptOptions({ cwd: root, customPrompt: "Original role", selectedTools });
      for (const handler of loaded.extensions[0].handlers.get("before_agent_start") ?? []) {
        const result = await handler({
          type: "before_agent_start", prompt: "Work", systemPromptOptions: options,
          get systemPrompt() { return buildSystemPrompt(options); },
        });
        if (result?.systemPrompt !== undefined) options.forceSystemPrompt = result.systemPrompt;
      }
      const rendered: string = buildSystemPrompt(options);
      const isCoordinator = selectedTools.includes("team");
      const delegates = selectedTools.some((name) => ["team", "team_board_post"].includes(name));
      assert.ok(rendered.includes("Original role"));
      assert.equal(rendered.match(/<rostrix_supervision>/g)?.length ?? 0, delegates ? 1 : 0);
      assert.equal(rendered.match(/<pi_gear_context>/g)?.length ?? 0, isCoordinator ? 1 : 0);
      if (isCoordinator) {
        assert.match(rendered, /You are coordinator on the session's shared team board/);
        assert.match(rendered, /end your turn/);
      } else {
        assert.doesNotMatch(rendered, /You are coordinator on the session's shared team board/);
      }
    }
  } finally {
    await shared[RUNTIME_SYMBOL]?.dispose();
    if (previousChild === undefined) delete process.env.PI_GEAR_CHILD;
    else process.env.PI_GEAR_CHILD = previousChild;
  }
});
