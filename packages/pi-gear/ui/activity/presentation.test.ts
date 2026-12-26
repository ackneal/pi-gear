import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatCompactToolRow, presentTool } from "./presentation.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

test("presentTool computes deterministic summaries without inventing metrics", () => {
  const cases = [
    {
      name: "read normal",
      input: {
        name: "read",
        args: { path: "src/auth.ts", offset: 1, limit: 128 },
        result: { content: [{ type: "text" as const, text: Array.from({ length: 128 }, (_, i) => `l${i}`).join("\n") }], details: {} },
        status: "success" as const,
      },
      expected: { label: "Read", target: "src/auth.ts:1–128", summary: "128 lines" },
    },
    {
      name: "read limit footer",
      input: {
        name: "read",
        args: { path: "src/auth.ts", limit: 10 },
        result: { content: [{ type: "text" as const, text: "a\nb\n\n[90 more lines in file. Use offset=11 to continue.]" }], details: {} },
        status: "success" as const,
      },
      expected: { label: "Read", target: "src/auth.ts:1–10", summary: "2 lines" },
    },
    {
      name: "edit diff stat",
      input: {
        name: "edit",
        args: { path: "src/auth.ts" },
        result: { content: [{ type: "text" as const, text: "ok" }], details: { diff: "--- a\n+++ b\n+one\n+two\n-old" } },
        status: "success" as const,
      },
      expected: { label: "Edit", target: "src/auth.ts", summary: "+2 −1" },
    },
    {
      name: "find zero results",
      input: {
        name: "find",
        args: { pattern: "*.xyz" },
        result: { content: [{ type: "text" as const, text: "No files found matching pattern" }], details: undefined },
        status: "success" as const,
      },
      expected: { label: "Find", target: "*.xyz", summary: "0 files" },
    },
    {
      name: "find limited results",
      input: {
        name: "find",
        args: { pattern: "*.ts" },
        result: {
          content: [{ type: "text" as const, text: "a.ts\nb.ts\n\n[2 results limit reached]" }],
          details: { resultLimitReached: 2 },
        },
        status: "success" as const,
      },
      expected: { label: "Find", target: "*.ts", summary: "2 files (limit)", truncated: true },
    },
    {
      name: "grep grouped headings + context lines + notices only count match lines",
      input: {
        name: "grep",
        args: { pattern: "authenticate" },
        result: {
          content: [{
            type: "text" as const,
            text: [
              "src/auth.ts",
              "  10- // before context",
              "  11: export function authenticate() {}",
              "  12- // after context",
              "  25: [definition] const authenticate = true;",
              "",
              "[Some lines truncated; use read to inspect them]",
            ].join("\n"),
          }],
          details: undefined,
        },
        status: "success" as const,
      },
      expected: { label: "Grep", target: "authenticate", summary: "2 matches (limit)", truncated: true },
    },
    {
      name: "grep zero results",
      input: {
        name: "grep",
        args: { pattern: "missing" },
        result: { content: [{ type: "text" as const, text: "No matches found" }], details: undefined },
        status: "success" as const,
      },
      expected: { label: "Grep", target: "missing", summary: "0 matches" },
    },
    {
      name: "bash empty stdout success omits invented preview",
      input: {
        name: "bash",
        args: { command: "true" },
        result: { content: [{ type: "text" as const, text: "" }], details: { exitCode: 0 } },
        status: "success" as const,
        durationMs: 2400,
      },
      expected: { label: "Bash", target: "true", summary: "2.4s", detailPreview: undefined },
    },
    {
      name: "bash nonzero exit preserves exit code and error line",
      input: {
        name: "bash",
        args: { command: "bun run typecheck" },
        result: { content: [{ type: "text" as const, text: "src/auth.ts:42: TS2322\nFound 1 error." }], details: { exitCode: 2 } },
        status: "error" as const,
        durationMs: 1200,
      },
      expected: { label: "Bash", target: "bun run typecheck", summary: "exit 2 · 1.2s", detailPreview: "src/auth.ts:42: TS2322", isError: true },
    },
    {
      name: "bash running shows last stdout line as preview",
      input: {
        name: "bash",
        args: { command: "bun test" },
        result: { content: [{ type: "text" as const, text: "step 1\nRunning tests…" }], details: undefined },
        status: "running" as const,
      },
      expected: { label: "Bash", target: "bun test", detailPreview: "Running tests…" },
    },
    {
      name: "request_command uses Command label and command summary",
      input: {
        name: "request_command",
        args: { command: "git push origin main" },
        result: { content: [{ type: "text" as const, text: "Everything up-to-date" }], details: { exitCode: 0 } },
        status: "success" as const,
        durationMs: 850,
      },
      expected: { label: "Command", target: "git push origin main", summary: "850ms", detailPreview: undefined },
    },
    {
      name: "request_command nonzero exit reports exit code and error line",
      input: {
        name: "request_command",
        args: { command: "gh pr merge 43" },
        result: { content: [{ type: "text" as const, text: "merge conflict" }], details: { exitCode: 1 } },
        status: "error" as const,
        durationMs: 1500,
      },
      expected: { label: "Command", target: "gh pr merge 43", summary: "exit 1 · 1.5s", detailPreview: "merge conflict", isError: true },
    },
    {
      name: "diagnostics zero issues",
      input: {
        name: "diagnostics",
        args: { scope: "workspace" },
        result: { content: [], details: { diagnostics: [] } },
        status: "success" as const,
      },
      expected: { label: "Diagnostics", target: "workspace", summary: "no issues" },
    },
    {
      name: "mcp redacts sensitive keys and uses provider/op label",
      input: {
        name: "mcp__exa__web_search_exa",
        args: { api_key: "secret-123", query: "pi-tui\x1b[31m" },
        result: { content: [{ type: "text" as const, text: "line 1\nline 2" }], details: { fullOutputPath: "/tmp/out.txt" } },
        status: "success" as const,
      },
      expected: { label: "exa/web_search_exa", target: "pi-tui", summary: "2 lines", truncated: true },
    },
  ];

  for (const row of cases) {
    const actual = presentTool({ ...row.input, cwd: "/workspace" });
    assert.equal(actual.label, row.expected.label, row.name);
    assert.equal(actual.target, row.expected.target, row.name);
    assert.equal(actual.summary, row.expected.summary, row.name);
    assert.equal(actual.detailPreview, row.expected.detailPreview, row.name);
    assert.equal(actual.truncated, row.expected.truncated, row.name);
    assert.equal(actual.isError, row.expected.isError, row.name);
  }
});

test("formatCompactToolRow fits single line at 80 cols and falls back cleanly at 32 cols with CJK", () => {
  const pres = presentTool({
    name: "read",
    args: { path: "測試目錄/很長的檔案名稱.ts", offset: 1, limit: 50 },
    result: { content: [{ type: "text", text: "a\nb\nc" }], details: {} },
    status: "success",
    cwd: "/workspace",
  });

  const wide = formatCompactToolRow(pres, theme, 80);
  assert.equal(wide.length, 1);
  assert.equal(visibleWidth(wide[0]!), 80);
  assert.match(wide[0]!, /^✓ Read 測試目錄\/很長的檔案名稱\.ts:1–50\s+3 lines$/);

  const narrow = formatCompactToolRow(pres, theme, 32);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 32));
  assert.match(narrow.join("\n"), /3 lines/);
});
