import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import {
  projectBashToolResult,
  projectTapOutput,
  setupOutputProjection,
} from "./output-projection.ts";

function buildTapReport(options: {
  passCount: number;
  preamble?: string[];
  failures?: Array<{ index: number; name: string; error: string; stack?: string }>;
  skips?: number[];
  todos?: number[];
  warnings?: string[];
  bailOut?: string;
  trailing?: string[];
  unicodePrefix?: string;
}): string {
  const lines: string[] = [];
  if (options.preamble) lines.push(...options.preamble);
  lines.push("TAP version 13");

  const failureMap = new Map((options.failures ?? []).map((f) => [f.index, f]));
  const skipSet = new Set(options.skips ?? []);
  const todoSet = new Set(options.todos ?? []);

  let emittedWarnings = false;
  const total = options.passCount + (options.failures?.length ?? 0);
  for (let i = 1; i <= total; i++) {
    if (!emittedWarnings && options.warnings && i === 3) {
      lines.push(...options.warnings);
      emittedWarnings = true;
    }

    const fail = failureMap.get(i);
    if (fail) {
      lines.push(`# Subtest: ${fail.name}`);
      lines.push(`not ok ${i} - ${fail.name}`);
      lines.push("  ---");
      lines.push("  duration_ms: 12.345");
      lines.push("  type: 'test'");
      lines.push(`  error: '${fail.error}'`);
      if (fail.stack) {
        lines.push("  stack: |-");
        lines.push(`    ${fail.stack}`);
      }
      lines.push("  ...");
      continue;
    }

    const label = `${options.unicodePrefix ?? "case"} #${i} verifies deterministic projection behavior`;
    const directive = skipSet.has(i) ? " # SKIP unix socket unavailable" : todoSet.has(i) ? " # TODO pending" : "";
    lines.push(`# Subtest: ${label}`);
    lines.push(`ok ${i} - ${label}${directive}`);
    lines.push("  ---");
    lines.push("  duration_ms: 0.421");
    lines.push("  type: 'test'");
    lines.push("  ...");
  }

  if (options.bailOut) {
    lines.push(`Bail out! ${options.bailOut}`);
  }
  lines.push(`1..${total}`);
  lines.push(`# tests ${total}`);
  lines.push("# suites 0");
  lines.push(`# pass ${options.passCount - skipSet.size - todoSet.size}`);
  lines.push(`# fail ${options.failures?.length ?? 0}`);
  lines.push(`# skipped ${skipSet.size}`);
  lines.push(`# todo ${todoSet.size}`);
  lines.push("# duration_ms 412.5");
  if (options.trailing) lines.push(...options.trailing);
  return lines.join("\n");
}

test("projectTapOutput handles passing, failing, warnings, UTF-8, and fullOutputPath verification", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-gear-tap-proj-"));
  const existingPath = join(dir, "full.log");
  const missingPath = join(dir, "missing.log");
  await writeFile(existingPath, "full log");

  try {
    const cases = [
      {
        name: "passing TAP 13 report folds benign ok blocks while preserving preamble and summary",
        raw: buildTapReport({
          passCount: 40,
          preamble: ["$ bun run test:rostrix"],
        }),
        options: { fullOutputPath: existingPath },
        assertResult: (res: ReturnType<typeof projectTapOutput>) => {
          assert.ok(res);
          assert.equal(res.foldedPassedCount, 40);
          assert.equal(res.failedCount, 0);
          assert.ok(res.projectedBytes < res.originalBytes * 0.35);
          assert.match(res.text, /\$ bun run test:rostrix/);
          assert.match(res.text, /^TAP version 13/m);
          assert.match(res.text, /# tests 40/);
          assert.match(res.text, /# pass 40/);
          assert.match(res.text, /folded 40 passing TAP cases/);
          assert.match(res.text, new RegExp(`Full output: ${existingPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
          assert.doesNotMatch(res.text, /ok 12 - case #12/);
        },
      },
      {
        name: "failing TAP report preserves every not ok, YAML error/stack, bail-out, warnings, skips, todos, sandbox violations, and exit code",
        raw: buildTapReport({
          passCount: 35,
          failures: [
            {
              index: 4,
              name: "enforces deny boundary",
              error: "Expected false, got true",
              stack: "at test.ts:42:5",
            },
          ],
          skips: [6],
          todos: [8],
          warnings: ["# Warning: ExperimentalWarning stripping types"],
          bailOut: "fatal harness error",
          trailing: [
            "Sandbox violation:",
            "<sandbox_violations>",
            "bash(123) deny(1) network-outbound",
            "</sandbox_violations>",
          ],
        }),
        options: { exitCode: 1, fullOutputPath: missingPath },
        assertResult: (res: ReturnType<typeof projectTapOutput>) => {
          assert.ok(res);
          assert.equal(res.failedCount, 1);
          assert.equal(res.skippedCount, 1);
          assert.equal(res.todoCount, 1);
          assert.match(res.text, /# Subtest: enforces deny boundary/);
          assert.match(res.text, /not ok 4 - enforces deny boundary/);
          assert.match(res.text, /Expected false, got true/);
          assert.match(res.text, /at test\.ts:42:5/);
          assert.match(res.text, /# SKIP unix socket unavailable/);
          assert.match(res.text, /# TODO pending/);
          assert.match(res.text, /# Warning: ExperimentalWarning/);
          assert.match(res.text, /Bail out! fatal harness error/);
          assert.match(res.text, /<sandbox_violations>[\s\S]*network-outbound[\s\S]*<\/sandbox_violations>/);
          assert.match(res.text, /Command exited with code 1/);
          // Must never fabricate a usable path when file does not exist
          assert.doesNotMatch(res.text, /Full output:/);
        },
      },
      {
        name: "UTF-8 multi-byte TAP report with fullOutputError reports unavailability honestly",
        raw: buildTapReport({
          passCount: 35,
          unicodePrefix: "測試案例🚀",
          failures: [{ index: 2, name: "中文錯誤案例", error: "預期值不符：α≠β" }],
        }),
        options: { exitCode: 1, fullOutputError: "ENOSPC: no space left on device" },
        assertResult: (res: ReturnType<typeof projectTapOutput>) => {
          assert.ok(res);
          assert.match(res.text, /not ok 2 - 中文錯誤案例/);
          assert.match(res.text, /預期值不符：α≠β/);
          assert.match(res.text, /Full output unavailable: ENOSPC: no space left on device/);
          assert.doesNotMatch(res.text, /Full output: \//);
        },
      },
      {
        name: "small TAP report below threshold falls back untouched",
        raw: buildTapReport({ passCount: 5 }),
        options: {},
        assertResult: (res: ReturnType<typeof projectTapOutput>) => {
          assert.equal(res, undefined);
        },
      },
      {
        name: "non-TAP output or raw source mentioning TAP version 13 deep in file falls back untouched",
        raw: `${Array.from({ length: 30 }, (_, i) => `const line${i} = "source code ${"x".repeat(160)}";`).join("\n")}\nTAP version 13\nok 1 - fake`,
        options: {},
        assertResult: (res: ReturnType<typeof projectTapOutput>) => {
          assert.equal(res, undefined);
        },
      },
    ];

    for (const tc of cases) {
      const result = projectTapOutput(tc.raw, tc.options);
      tc.assertResult(result);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("projectBashToolResult recovers early failures from 70KB+ structuredContent, preserves structuredContent, and respects all fallback guards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-gear-bash-proj-"));
  const fullPath = join(dir, "pi-bash-full.log");
  await writeFile(fullPath, "saved full log");

  try {
    // 75KB TAP output where failure #2 happened BEFORE the 50KB tail cutoff in content
    const largeTap = buildTapReport({
      passCount: 380,
      failures: [{ index: 2, name: "early failure before 50KB tail", error: "early boom" }],
    });
    assert.ok(Buffer.byteLength(largeTap, "utf8") > 55_000);
    const tail50k = largeTap.slice(-50_000);
    assert.doesNotMatch(tail50k, /early failure before 50KB tail/);

    const structured = {
      output: largeTap,
      truncated: false,
      exit_code: 1,
      wall_time_seconds: 1.4,
    };

    const projected = projectBashToolResult({
      toolName: "bash",
      parentToolCallId: undefined,
      content: [{ type: "text", text: `${tail50k}\n\n[Showing lines ... Full output: ${fullPath}]\n\nCommand exited with code 1` }],
      structuredContent: structured,
      details: { truncation: { truncated: true }, fullOutputPath: fullPath },
      isError: true,
    });

    assert.ok(projected?.content);
    assert.equal(projected.content[0]?.type, "text");
    const projectedText = (projected.content[0] as { type: "text"; text: string }).text;
    assert.match(projectedText, /not ok 2 - early failure before 50KB tail/);
    assert.match(projectedText, /early boom/);
    assert.match(projectedText, /Command exited with code 1/);
    assert.match(projectedText, new RegExp(`Full output: ${fullPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.ok(Buffer.byteLength(projectedText, "utf8") < 4096);
    // structuredContent must be returned verbatim so Pi's emitToolResult preserves it
    assert.deepEqual(projected.structuredContent, structured);

    // Fallback guards table
    const fallbackCases: Array<{ name: string; event: Parameters<typeof projectBashToolResult>[0] }> = [
      {
        name: "non-bash tool (read) is never modified",
        event: {
          toolName: "read",
          content: [{ type: "text", text: largeTap }],
          isError: false,
          details: undefined,
        },
      },
      {
        name: "nested bash call inside Code Mode is untouched",
        event: {
          toolName: "bash",
          parentToolCallId: "cm-1",
          content: [{ type: "text", text: largeTap }],
          structuredContent: structured,
          isError: true,
          details: undefined,
        },
      },
      {
        name: "structuredContent truncated (>1MB) falls back untouched",
        event: {
          toolName: "bash",
          content: [{ type: "text", text: tail50k }],
          structuredContent: { ...structured, truncated: true },
          isError: true,
          details: { truncation: { truncated: true } },
        },
      },
      {
        name: "truncated content without structuredContent falls back untouched",
        event: {
          toolName: "bash",
          content: [{ type: "text", text: tail50k }],
          isError: false,
          details: { truncation: { truncated: true } },
        },
      },
      {
        name: "image content falls back untouched",
        event: {
          toolName: "bash",
          content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
          isError: false,
          details: undefined,
        },
      },
    ];

    for (const tc of fallbackCases) {
      assert.equal(projectBashToolResult(tc.event), undefined, tc.name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("setupOutputProjection preserves structuredContent in Pi 1.11.0 createAgentSession and leaves nested Code Mode bash untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-gear-proj-sdk-"));
  const agentDir = join(dir, "agent");
  await writeFile(join(dir, "tap.txt"), buildTapReport({ passCount: 45 }));

  const model = {
    id: "offline-tap-model",
    name: "Offline TAP Model",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "http://127.0.0.1:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };

  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    const settingsManager = SettingsManager.inMemory({
      codemode: { mode: "on", inlineBudget: 0 },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        createCodemodeExtension({ models: false }),
        (pi) => {
          setupOutputProjection(pi);
        },
      ],
    });
    await resourceLoader.reload();

    await writeFile(
      join(agentDir, "auth.json"),
      JSON.stringify({ anthropic: { type: "api_key", key: "offline-key" } }),
    ).catch(async () => {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(agentDir, { recursive: true });
      await writeFile(
        join(agentDir, "auth.json"),
        JSON.stringify({ anthropic: { type: "api_key", key: "offline-key" } }),
      );
    });

    ({ session } = await createAgentSession({
      cwd: dir,
      agentDir,
      model: model as any,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(dir),
      tools: ["bash", "codemode"],
    }));

    const events: AgentSessionEvent[] = [];
    session.subscribe((ev) => events.push(ev));

    let turn = 0;
    const cmScript = `
      const r = await tools.bash({ command: "cat tap.txt" });
      console.log(JSON.stringify({
        hasRawOk15: typeof r?.output === "string" && r.output.includes("ok 15 - case #15"),
        hasTapSummary: typeof r?.output === "string" && r.output.includes("[TAP summary:"),
      }));
    `;

    (session.agent as any).streamFunction = () => {
      const message =
        turn === 0
          ? {
              role: "assistant" as const,
              content: [
                { type: "toolCall" as const, id: "bash-direct", name: "bash", arguments: { command: "cat tap.txt" } },
                { type: "toolCall" as const, id: "cm-nested", name: "codemode", arguments: { code: cmScript } },
              ],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "toolUse" as const,
              timestamp: Date.now(),
            }
          : {
              role: "assistant" as const,
              content: [{ type: "text" as const, text: "done" }],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 35, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "stop" as const,
              timestamp: Date.now(),
            };
      turn++;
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

    await session.bindExtensions({});
    await session.prompt("run tap projection check");

    const directEnd = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "bash-direct",
    ) as Extract<AgentSessionEvent, { type: "tool_execution_end" }> | undefined;
    assert.ok(directEnd);
    const directResult = directEnd.result as {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: { output?: string };
    };
    const directText = directResult.content?.[0]?.text ?? "";
    assert.match(directText, /\[TAP summary: folded 45 passing TAP cases/);
    assert.doesNotMatch(directText, /ok 15 - case #15/);
    // structuredContent must still carry full raw TAP output
    assert.match(directResult.structuredContent?.output ?? "", /ok 15 - case #15/);

    const cmEnd = events.find(
      (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "cm-nested",
    ) as Extract<AgentSessionEvent, { type: "tool_execution_end" }> | undefined;
    assert.ok(cmEnd);
    const cmText = ((cmEnd.result as { content?: Array<{ type: string; text?: string }> })?.content ?? [])
      .map((c) => c.text ?? "")
      .join("\n");
    assert.match(cmText, /"hasRawOk15":true/, cmText);
    assert.match(cmText, /"hasTapSummary":false/, cmText);
  } finally {
    session?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
