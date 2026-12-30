import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  initTheme,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
initTheme("dark", false);
import {
  isExplicitFullResultRequest,
  projectBashToolResult,
  projectTapOutput,
  setupOutputProjection,
} from "./output-projection.ts";
import { setupFilesystemGuard } from "./filesystem/guard.ts";
import { createSandboxBashTool } from "../ui/tools/index.ts";
import type { AccessPolicy } from "../config/index.ts";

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

test("projectTapOutput preserves chronological order across multi-stream TAP and mid-stream non-TAP stderr", () => {
  const stream1 = buildTapReport({
    passCount: 25,
    preamble: ["$ cd packages/pi-rostrix && bun run test"],
  });
  const stream2 = buildTapReport({
    passCount: 20,
    preamble: ["$ cd packages/pi-gear && bun run test"],
    failures: [
      {
        index: 3,
        name: "rejects symlink escape",
        error: "Expected deny, got allow",
        stack: "at fs-policy.test.ts:91:7",
      },
    ],
    trailing: [
      "ok post-test shell output should stay verbatim",
      'error: script "test:gear" exited with code 1',
      "Command exited with code 1",
    ],
  });
  const multiStreamRaw = `${stream1}\n${stream2}`;

  const midStreamLines: string[] = ["TAP version 13"];
  for (let i = 1; i <= 26; i++) {
    if (i === 4) {
      midStreamLines.push("TypeError: connection reset");
      midStreamLines.push("    at handleSocket (net.ts:88:12)");
    }
    if (i === 5) {
      midStreamLines.push("# Subtest: handles disconnect");
      midStreamLines.push("not ok 5 - handles disconnect");
      midStreamLines.push("  ---");
      midStreamLines.push("  duration_ms: 4.2");
      midStreamLines.push("  error: 'socket closed'");
      midStreamLines.push("  ...");
      continue;
    }
    const label = `midstream case #${i} verifies chronological stderr ordering`;
    midStreamLines.push(`# Subtest: ${label}`);
    midStreamLines.push(`ok ${i} - ${label}`);
    midStreamLines.push("  ---");
    midStreamLines.push("  duration_ms: 0.3");
    midStreamLines.push("  type: 'test'");
    midStreamLines.push("  ...");
  }
  midStreamLines.push("1..26", "# tests 26", "# suites 0", "# pass 25", "# fail 1", "# duration_ms 95.0");
  const midStreamRaw = midStreamLines.join("\n");

  const cases = [
    {
      name: "multi-stream TAP preserves exact chronological order of both streams, failures, summaries, and trailing errors",
      raw: multiStreamRaw,
      assertResult: (res: ReturnType<typeof projectTapOutput>) => {
        assert.ok(res);
        assert.equal(res.foldedPassedCount, 45);
        assert.equal(res.failedCount, 1);

        const idxRostrixCmd = res.text.indexOf("$ cd packages/pi-rostrix && bun run test");
        const idxFirstTap = res.text.indexOf("TAP version 13");
        const idxFirstSummary = res.text.indexOf("# tests 25");
        const idxGearCmd = res.text.indexOf("$ cd packages/pi-gear && bun run test");
        const idxSecondTap = res.text.indexOf("TAP version 13", idxFirstTap + 1);
        const idxFailSubtest = res.text.indexOf("# Subtest: rejects symlink escape");
        const idxFailLine = res.text.indexOf("not ok 3 - rejects symlink escape");
        const idxSecondSummary = res.text.indexOf("# tests 21");
        const idxPostOk = res.text.indexOf("ok post-test shell output should stay verbatim");
        const idxScriptErr = res.text.indexOf('error: script "test:gear" exited with code 1');
        const idxTapFooter = res.text.indexOf("[TAP summary:");
        const idxExitCode = res.text.indexOf("Command exited with code 1");

        const ordered = [
          idxRostrixCmd,
          idxFirstTap,
          idxFirstSummary,
          idxGearCmd,
          idxSecondTap,
          idxFailSubtest,
          idxFailLine,
          idxSecondSummary,
          idxPostOk,
          idxScriptErr,
          idxTapFooter,
          idxExitCode,
        ];
        for (let i = 0; i < ordered.length; i++) {
          assert.ok(ordered[i]! >= 0, `expected marker #${i} in output:\n${res.text}`);
          if (i > 0) {
            assert.ok(ordered[i - 1]! < ordered[i]!, `expected marker #${i - 1} before #${i} in output:\n${res.text}`);
          }
        }
        assert.doesNotMatch(res.text, /ok 10 - case #10/);
      },
    },
    {
      name: "non-# stderr lines appearing between tests remain in-place before subsequent failures and summary",
      raw: midStreamRaw,
      assertResult: (res: ReturnType<typeof projectTapOutput>) => {
        assert.ok(res);
        assert.equal(res.foldedPassedCount, 25);
        assert.equal(res.failedCount, 1);

        const idxErr = res.text.indexOf("TypeError: connection reset");
        const idxFrame = res.text.indexOf("    at handleSocket (net.ts:88:12)");
        const idxFail = res.text.indexOf("not ok 5 - handles disconnect");
        const idxSummary = res.text.indexOf("# tests 26");

        assert.ok(idxErr >= 0 && idxFrame > idxErr && idxFail > idxFrame && idxSummary > idxFail, res.text);
      },
    },
  ];

  for (const tc of cases) {
    tc.assertResult(projectTapOutput(tc.raw));
  }
});

test("projectTapOutput supports TAP 13/14 optional dash syntax and ignores non-TAP words starting with ok", () => {
  const lines: string[] = [
    "TAP version 14",
    "ok 1 # SKIP reason without dash",
    "ok 2 passing without dash",
    "  ---",
    "  duration_ms: 0.25",
    "  type: 'test'",
    "  ...",
    "not ok 3 failed without dash",
    "  ---",
    "  duration_ms: 1.5",
    "  error: 'missing dash boom'",
    "  stack: |-",
    "    at optional-dash.test.ts:14:3",
    "  ...",
    "not ok # TODO broken without number or dash",
    "  ---",
    "  error: 'known bug'",
    "  ...",
    "okay this line must not be folded as a passing test",
    "not okay this line must not be counted as a tap failure",
  ];
  for (let i = 4; i <= 35; i++) {
    lines.push(`ok ${i} passing without dash verifies large report threshold for case #${i} with padding`);
    lines.push("  ---");
    lines.push("  duration_ms: 0.15");
    lines.push("  type: 'test'");
    lines.push("  ...");
  }
  lines.push("1..35", "# tests 35", "# pass 33", "# fail 2", "# skipped 1", "# duration_ms 42.0");

  const res = projectTapOutput(lines.join("\n"));
  assert.ok(res);
  assert.equal(res.foldedPassedCount, 33);
  assert.equal(res.failedCount, 2);
  assert.equal(res.skippedCount, 1);

  assert.match(res.text, /^ok 1 # SKIP reason without dash$/m);
  assert.doesNotMatch(res.text, /^ok 2 passing without dash$/m);
  assert.match(res.text, /^not ok 3 failed without dash$/m);
  assert.match(res.text, /error: 'missing dash boom'/);
  assert.match(res.text, /at optional-dash\.test\.ts:14:3/);
  assert.match(res.text, /^not ok # TODO broken without number or dash$/m);
  assert.match(res.text, /error: 'known bug'/);
  assert.match(res.text, /^okay this line must not be folded as a passing test$/m);
  assert.match(res.text, /^not okay this line must not be counted as a tap failure$/m);
});

test("projectTapOutput preserves nested # Subtest ancestry across passing and failing inner subtests", () => {
  const lines: string[] = [
    "TAP version 13",
    "# Subtest: all-passing outer suite",
    "    # Subtest: nested pass a",
    "    ok 1 - nested pass a",
    "      ---",
    "      duration_ms: 0.1",
    "      type: 'test'",
    "      ...",
    "    # Subtest: nested pass b",
    "    ok 2 - nested pass b",
    "      ---",
    "      duration_ms: 0.1",
    "      type: 'test'",
    "      ...",
    "    1..2",
    "ok 1 - all-passing outer suite",
    "  ---",
    "  duration_ms: 0.3",
    "  type: 'suite'",
    "  ...",
    "# Subtest: outer suite",
    "    # Subtest: inner pass 1",
    "    ok 1 - inner pass 1",
    "      ---",
    "      duration_ms: 0.2",
    "      type: 'test'",
    "      ...",
    "    # Subtest: inner fail 1",
    "    not ok 2 - inner fail 1",
    "      ---",
    "      duration_ms: 0.5",
    "      error: 'inner boom 1'",
    "      ...",
    "    # Subtest: inner pass 2",
    "    ok 3 - inner pass 2",
    "      ---",
    "      duration_ms: 0.2",
    "      type: 'test'",
    "      ...",
    "    # Subtest: inner fail 2",
    "    not ok 4 - inner fail 2",
    "      ---",
    "      duration_ms: 0.6",
    "      error: 'inner boom 2'",
    "      ...",
    "    1..4",
    "not ok 2 - outer suite",
    "  ---",
    "  duration_ms: 1.8",
    "  type: 'suite'",
    "  ...",
  ];
  for (let i = 3; i <= 30; i++) {
    const label = `top-level passing case #${i} adds enough bytes to exercise TAP folding`;
    lines.push(`# Subtest: ${label}`);
    lines.push(`ok ${i} - ${label}`);
    lines.push("  ---");
    lines.push("  duration_ms: 0.2");
    lines.push("  type: 'test'");
    lines.push("  ...");
  }
  lines.push("1..30", "# tests 34", "# suites 2", "# pass 32", "# fail 2", "# duration_ms 88.0");

  const res = projectTapOutput(lines.join("\n"));
  assert.ok(res);
  assert.equal(res.failedCount, 3);

  // Outer passing suite and passing inner subtests fold completely.
  assert.doesNotMatch(res.text, /all-passing outer suite/);
  assert.doesNotMatch(res.text, /nested pass a/);
  assert.doesNotMatch(res.text, /inner pass 1/);
  assert.doesNotMatch(res.text, /inner pass 2/);

  // Outer failing suite header appears exactly once, before both inner failures and outer not ok.
  const outerMatches = res.text.match(/^# Subtest: outer suite$/gm) ?? [];
  assert.equal(outerMatches.length, 1, res.text);

  const idxOuterSubtest = res.text.indexOf("# Subtest: outer suite");
  const idxInnerFail1Subtest = res.text.indexOf("    # Subtest: inner fail 1");
  const idxInnerFail1Line = res.text.indexOf("    not ok 2 - inner fail 1");
  const idxInnerFail2Subtest = res.text.indexOf("    # Subtest: inner fail 2");
  const idxInnerFail2Line = res.text.indexOf("    not ok 4 - inner fail 2");
  const idxOuterNotOk = res.text.indexOf("not ok 2 - outer suite");

  assert.ok(
    idxOuterSubtest >= 0 &&
      idxInnerFail1Subtest > idxOuterSubtest &&
      idxInnerFail1Line > idxInnerFail1Subtest &&
      idxInnerFail2Subtest > idxInnerFail1Line &&
      idxInnerFail2Line > idxInnerFail2Subtest &&
      idxOuterNotOk > idxInnerFail2Line,
    res.text,
  );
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

test("output projection enforces #39 readable-scope validation, explicit full-result opt-out, dual-channel redaction, and TUI bash rendering parity", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-tap-scope-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  const fakeSpill = join(tmpdir(), `pi-bash-${"a1b2c3d4e5f60718"}.log`);
  const unownedOutside = join(root, "unowned.log");

  const policy: AccessPolicy = {
    filesystem: {
      externalRead: "ask",
      externalWrite: "ask",
      rules: [{ path: "**/.env", access: "deny" }],
    },
    sandbox: {
      enabled: false,
      network: { mode: "strict", strictAllowlist: true, rules: [] },
    },
  };

  try {
    await writeFile(fakeSpill, "raw spill data\n");
    await writeFile(unownedOutside, "unowned outside file\n");
    const rawTap = buildTapReport({ passCount: 40, preamble: ["$ node --test"] });

    // 1. Explicit full-result opt-out (command markers and PI_GEAR_DISABLE_OUTPUT_PROJECTION=1) leaves output unchanged
    assert.equal(isExplicitFullResultRequest({ command: "PI_GEAR_RAW_OUTPUT=1 node --test" }), true);
    assert.equal(isExplicitFullResultRequest({ command: "  CI=1 PI_GEAR_RAW_OUTPUT=1 node --test" }), true);
    assert.equal(isExplicitFullResultRequest({ command: "env PI_GEAR_RAW_OUTPUT=1 node --test" }), true);
    assert.equal(isExplicitFullResultRequest({ command: "echo ok\nPI_GEAR_RAW_OUTPUT=1 node --test" }), true);
    assert.equal(isExplicitFullResultRequest({ command: "export PI_GEAR_RAW_OUTPUT=1 && node --test" }), true);
    assert.equal(isExplicitFullResultRequest({ command: "node --test" }), false);
    assert.equal(isExplicitFullResultRequest({ command: "echo PI_GEAR_RAW_OUTPUT=1" }), false);
    assert.equal(isExplicitFullResultRequest({ command: "PI_GEAR_RAW_OUTPUT=0 node --test" }), false);
    assert.equal(isExplicitFullResultRequest({ command: "FOO_PI_GEAR_RAW_OUTPUT=1 node --test" }), false);
    const optedOut = projectBashToolResult({
      toolName: "bash",
      input: { command: "PI_GEAR_RAW_OUTPUT=1 node --test" },
      content: [{ type: "text", text: rawTap }],
      details: { fullOutputPath: fakeSpill },
      isError: false,
    });
    assert.equal(optedOut, undefined);

    const prevDisableEnv = process.env.PI_GEAR_DISABLE_OUTPUT_PROJECTION;
    process.env.PI_GEAR_DISABLE_OUTPUT_PROJECTION = "1";
    try {
      assert.equal(isExplicitFullResultRequest({ command: "node --test" }), true);
      assert.equal(
        projectBashToolResult({
          toolName: "bash",
          input: { command: "node --test" },
          content: [{ type: "text", text: rawTap }],
          details: { fullOutputPath: fakeSpill },
          isError: false,
        }),
        undefined,
      );
    } finally {
      if (prevDisableEnv === undefined) delete process.env.PI_GEAR_DISABLE_OUTPUT_PROJECTION;
      else process.env.PI_GEAR_DISABLE_OUTPUT_PROJECTION = prevDisableEnv;
    }

    // 2. Unreadable path (isPathReadable: false) suppresses Full output even when file exists on disk
    const unreadable = projectBashToolResult(
      {
        toolName: "bash",
        input: { command: "node --test" },
        content: [{ type: "text", text: rawTap }],
        details: { fullOutputPath: unownedOutside },
        isError: false,
      },
      { isPathReadable: false },
    );
    assert.ok(unreadable);
    const unreadableText = unreadable.content?.[0]?.type === "text" ? unreadable.content[0].text : "";
    assert.match(unreadableText, /\[TAP summary: folded 40 passing TAP cases/);
    assert.doesNotMatch(unreadableText, /Full output:/);

    // 3. Wired with real setupFilesystemGuard + setupOutputProjection under both ask and deny externalRead:
    //    - Session-owned Pi spill file in os.tmpdir() is registered and emitted as readable Full output
    //    - Unowned outside file is NOT registered and Full output is omitted
    let ownedText = "";
    let lastFilesystem: ReturnType<typeof setupFilesystemGuard> | undefined;
    for (const externalRead of ["ask", "deny"] as const) {
      const modePolicy: AccessPolicy = {
        ...policy,
        filesystem: { ...policy.filesystem, externalRead, externalWrite: externalRead },
      };
      const toolResultHandlers: Array<(event: any, ctx: any) => Promise<any>> = [];
      const fakePi = {
        on(event: string, handler: (ev: any, ctx: any) => any) {
          if (event === "tool_result") toolResultHandlers.push(handler);
        },
      } as any;
      const filesystem = setupFilesystemGuard(fakePi, { loadConfig: async () => modePolicy });
      lastFilesystem = filesystem;
      setupOutputProjection(fakePi, { filesystem });

      const ctx = { cwd: workspace, hasUI: false };
      const runResultChain = async (event: Record<string, unknown>) => {
        let latest: Record<string, unknown> | undefined;
        for (const handler of toolResultHandlers) {
          const res = await handler(event, ctx);
          if (res) latest = res;
        }
        return latest;
      };

      const ownedProjected = await runResultChain({
        type: "tool_result",
        toolName: "bash",
        toolCallId: `b-owned-${externalRead}`,
        input: { command: "node --test" },
        content: [{ type: "text", text: rawTap }],
        details: { fullOutputPath: fakeSpill },
        isError: false,
      });
      assert.ok(ownedProjected, `expected projection under externalRead=${externalRead}`);
      ownedText = (ownedProjected.content as Array<{ text: string }>)[0]!.text;
      assert.match(ownedText, new RegExp(`Full output: ${fakeSpill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      assert.equal(await filesystem.forWorkspace(workspace).permits(fakeSpill, "read"), true);
      assert.equal(await filesystem.forWorkspace(workspace).permits(fakeSpill, "write"), false);

      const unownedProjected = await runResultChain({
        type: "tool_result",
        toolName: "bash",
        toolCallId: `b-unowned-${externalRead}`,
        input: { command: "node --test" },
        content: [{ type: "text", text: rawTap }],
        details: { fullOutputPath: unownedOutside },
        isError: false,
      });
      assert.ok(unownedProjected, `expected unowned projection under externalRead=${externalRead}`);
      const unownedText = (unownedProjected.content as Array<{ text: string }>)[0]!.text;
      assert.doesNotMatch(unownedText, /Full output:/);
    }

    // 4. Upstream tool_result redaction preservation (dual-channel and single-channel Pi chaining)
    const rawSecretTap = buildTapReport({
      passCount: 40,
      warnings: ["# Warning: token=sk-supersecret12345678"],
    });
    const redactText = (s: string) => s.replace(/sk-supersecret12345678/g, "[REDACTED]");
    for (const mode of ["dual-channel", "single-channel"] as const) {
      const handlers: Array<(ev: any, ctx: any) => Promise<any> | any> = [];
      const redactPi = {
        on(event: string, fn: (ev: any, ctx: any) => any) {
          if (event === "tool_result") handlers.push(fn);
        },
      } as any;
      redactPi.on("tool_result", (ev: any) => {
        const redactedContent = ev.content.map((p: any) => (p.type === "text" ? { ...p, text: redactText(p.text) } : p));
        if (mode === "dual-channel") {
          return {
            content: redactedContent,
            structuredContent: { ...ev.structuredContent, output: redactText(ev.structuredContent.output) },
          };
        }
        // Single-channel redactor returns only content; per Pi tool_result chaining, structuredContent is cleared
        return { content: redactedContent };
      });
      setupOutputProjection(redactPi);

      let current: Record<string, any> = {
        type: "tool_result",
        toolName: "bash",
        toolCallId: `b-redact-${mode}`,
        input: { command: "node --test" },
        content: [{ type: "text", text: rawSecretTap }],
        structuredContent: { output: rawSecretTap, truncated: false, exit_code: 0 },
        isError: false,
      };
      for (const handler of handlers) {
        const res = await handler(current, { cwd: workspace, hasUI: false });
        if (res) {
          const nextStructured = "structuredContent" in res
            ? res.structuredContent
            : res.content !== undefined
              ? undefined
              : current.structuredContent;
          current = {
            ...current,
            ...(res.content !== undefined ? { content: res.content } : {}),
            structuredContent: nextStructured,
          };
        }
      }
      const outText = current.content[0].text as string;
      assert.match(outText, /token=\[REDACTED\]/, mode);
      assert.doesNotMatch(outText, /sk-supersecret12345678/, mode);
      assert.match(outText, /TAP summary: folded 40 passing TAP cases/, mode);
      if (mode === "dual-channel") {
        assert.match(String(current.structuredContent?.output), /token=\[REDACTED\]/);
        assert.doesNotMatch(String(current.structuredContent?.output), /sk-supersecret12345678/);
      } else {
        assert.equal(current.structuredContent, undefined);
      }
    }

    // 5. TUI renderer parity: createSandboxBashTool renders projected TAP result cleanly (collapsed and expanded)
    const bashTool = createSandboxBashTool(workspace, {
      exec: async () => ({ exitCode: 0 }),
    });
    assert.equal(typeof bashTool.renderResult, "function");
    const theme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as any;
    const renderCtx = { state: {}, args: { command: "node --test" }, isError: false, cwd: workspace, showImages: false } as any;
    const collapsed = bashTool.renderResult!(
      { content: [{ type: "text", text: ownedText }], details: { fullOutputPath: fakeSpill } },
      { expanded: false, isPartial: false },
      theme,
      renderCtx,
    );
    const expanded = bashTool.renderResult!(
      { content: [{ type: "text", text: ownedText }], details: { fullOutputPath: fakeSpill } },
      { expanded: true, isPartial: false },
      theme,
      renderCtx,
    );
    const collapsedLines = collapsed.render(120).join("\n");
    const expandedLines = expanded.render(120).join("\n");
    assert.ok(collapsedLines.length > 0);
    assert.match(expandedLines, /TAP summary: folded 40 passing TAP cases/);

    // Cleanup session clears and unlinks registered spill file
    assert.ok(lastFilesystem);
    lastFilesystem.forWorkspace(workspace).clear();
    assert.equal(await lastFilesystem.forWorkspace(workspace).permits(fakeSpill, "read"), false);
  } finally {
    await rm(fakeSpill, { force: true });
    await rm(root, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
});
