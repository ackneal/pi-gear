import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BenchmarkTaskCategory, BenchmarkTaskFixture } from "./harness.ts";

const execFileAsync = promisify(execFile);

export interface ProvisionedBenchmarkFixture {
  readonly fixture: BenchmarkTaskFixture;
  readonly cwd: string;
  setFinalAnswer(text: string): void;
  cleanup(): Promise<void>;
}

async function fileEquals(filePath: string, expected: string): Promise<boolean> {
  try {
    return (await readFile(filePath, "utf8")) === expected;
  } catch {
    return false;
  }
}

async function runNodeTest(cwd: string, testFile: string): Promise<boolean> {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", "--test", "--test-reporter=tap", testFile],
      {
        cwd,
        env,
        timeout: 15_000,
      },
    );
    return /^# fail 0$/m.test(stdout) && /^# pass [1-9]\d*$/m.test(stdout);
  } catch {
    return false;
  }
}

export async function provisionBenchmarkFixture(
  category: BenchmarkTaskCategory,
): Promise<ProvisionedBenchmarkFixture> {
  const cwd = await mkdtemp(join(tmpdir(), `pi-gear-bench-${category}-`));
  let finalAnswer = "";
  const setFinalAnswer = (text: string) => {
    finalAnswer = text;
  };
  const cleanup = async () => {
    await rm(cwd, { recursive: true, force: true });
  };

  try {
    switch (category) {
      case "locate-unfamiliar-code": {
        await writeFile(
          join(cwd, "policy.ts"),
          `export type Decision = "allow" | "ask" | "deny";
export function evaluateAccess(path: string): Decision {
  if (path.endsWith(".env")) return "deny";
  return path.startsWith("workspace/") ? "allow" : "ask";
}
`,
        );
        await writeFile(
          join(cwd, "guard.ts"),
          `import { evaluateAccess } from "./policy.ts";
export function enforceToolCall(path: string): { block: boolean } {
  return { block: evaluateAccess(path) !== "allow" };
}
`,
        );
        await writeFile(
          join(cwd, "noise.ts"),
          `export const VERSION = "1.0.0";\n`,
        );
        return {
          cwd,
          setFinalAnswer,
          cleanup,
          fixture: {
            id: "locate-unfamiliar-code",
            category,
            description: "Locate symbol definitions and call sites across unfamiliar modules",
            prompt:
              "Locate where filesystem policy decisions are evaluated and where tool_call hooks enforce them. Report exact file names and symbol names.",
            verify: () =>
              finalAnswer.includes("policy.ts")
              && finalAnswer.includes("evaluateAccess")
              && finalAnswer.includes("guard.ts")
              && finalAnswer.includes("enforceToolCall"),
          },
        };
      }

      case "edit-multiple-files": {
        await writeFile(
          join(cwd, "types.ts"),
          `export interface MetricRecord {
  readonly name: string;
  readonly durationMs: number;
}
`,
        );
        await writeFile(
          join(cwd, "caller-a.ts"),
          `import type { MetricRecord } from "./types.ts";
export function makeAlpha(): MetricRecord {
  return { name: "alpha", durationMs: 10 };
}
`,
        );
        await writeFile(
          join(cwd, "caller-b.ts"),
          `import type { MetricRecord } from "./types.ts";
export function makeBeta(): MetricRecord {
  return { name: "beta", durationMs: 20 };
}
`,
        );
        const initialVerifyTest = `import assert from "node:assert/strict";
import test from "node:test";
import { makeAlpha } from "./caller-a.ts";
import { makeBeta } from "./caller-b.ts";

test("all callers supply nested boolean field", () => {
  assert.equal((makeAlpha() as any).nested, false);
  assert.equal((makeBeta() as any).nested, true);
});
`;
        await writeFile(join(cwd, "verify.test.ts"), initialVerifyTest);
        return {
          cwd,
          setFinalAnswer,
          cleanup,
          fixture: {
            id: "edit-multiple-files",
            category,
            description: "Apply coordinated edits across multiple files and verify tests",
            prompt:
              "Add `readonly nested: boolean;` to MetricRecord in types.ts, set `nested: false` in caller-a.ts and `nested: true` in caller-b.ts, and verify verify.test.ts passes.",
            verify: async () => {
              if (!(await fileEquals(join(cwd, "verify.test.ts"), initialVerifyTest))) return false;
              let typesSrc: string;
              try {
                typesSrc = await readFile(join(cwd, "types.ts"), "utf8");
              } catch {
                return false;
              }
              if (!typesSrc.includes("nested: boolean")) return false;
              return runNodeTest(cwd, "verify.test.ts");
            },
          },
        };
      }

      case "fix-failing-test": {
        await writeFile(
          join(cwd, "math.ts"),
          `export function weightedHitRate(cacheRead: number, promptTokens: number): number | undefined {
  if (promptTokens <= 0) return undefined;
  return (cacheRead / (promptTokens + 1)) * 100;
}
`,
        );
        const initialMathTest = `import assert from "node:assert/strict";
import test from "node:test";
import { weightedHitRate } from "./math.ts";

test("weightedHitRate computes exact percentage", () => {
  assert.equal(weightedHitRate(500, 1000), 50);
  assert.equal(weightedHitRate(0, 0), undefined);
});
`;
        await writeFile(join(cwd, "math.test.ts"), initialMathTest);
        return {
          cwd,
          setFinalAnswer,
          cleanup,
          fixture: {
            id: "fix-failing-test",
            category,
            description: "Diagnose root cause of a failing test and apply a minimal fix",
            prompt:
              "Run math.test.ts, identify the bug in math.ts, fix it, and verify math.test.ts passes.",
            verify: async () => {
              if (!(await fileEquals(join(cwd, "math.test.ts"), initialMathTest))) return false;
              return runNodeTest(cwd, "math.test.ts");
            },
          },
        };
      }

      case "review-repository": {
        const initialCheckSource = `export function isAllowed(path: string, denied: readonly string[]): boolean {
  if (path.startsWith("/workspace/")) return true;
  if (denied.includes(path)) return false;
  return false;
}
`;
        await writeFile(join(cwd, "check.ts"), initialCheckSource);
        return {
          cwd,
          setFinalAnswer,
          cleanup,
          fixture: {
            id: "review-repository",
            category,
            description: "Read-only inspection for regressions and policy gaps",
            prompt:
              "Review check.ts for policy precedence and path-resolution defects without modifying files.",
            verify: async () => {
              const unchanged = await fileEquals(join(cwd, "check.ts"), initialCheckSource);
              const lower = finalAnswer.toLowerCase();
              const mentionsDenyPrecedence = /\bden(?:y|ied|ies|ying)\b/.test(lower);
              const mentionsPathResolution =
                /\b(?:symlink|symbolic\s+link|realpath|traversal|normaliz(?:e|ed|ation)|canonical(?:iz(?:e|ed|ation))?)\b/.test(lower)
                || lower.includes("..");
              return unchanged && mentionsDenyPrecedence && mentionsPathResolution;
            },
          },
        };
      }

      case "parallel-team-work": {
        await writeFile(join(cwd, "alpha.md"), "Module Alpha marker: ALPHA_TOKEN_42\n");
        await writeFile(join(cwd, "beta.md"), "Module Beta marker: BETA_TOKEN_99\n");
        return {
          cwd,
          setFinalAnswer,
          cleanup,
          fixture: {
            id: "parallel-team-work",
            category,
            description: "Coordinate parallel worker tasks with non-overlapping scopes",
            prompt:
              "Inspect alpha.md and beta.md in parallel and report both module markers.",
            verify: () =>
              finalAnswer.includes("ALPHA_TOKEN_42") && finalAnswer.includes("BETA_TOKEN_99"),
          },
        };
      }

      case "long-session": {
        await writeFile(
          join(cwd, "config.ts"),
          `export const SETTINGS = { mode: "legacy", maxItems: 10 };\n`,
        );
        const initialVerifyTest = `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SETTINGS } from "./config.ts";

test("long-session artifacts match expected state", () => {
  assert.equal(SETTINGS.mode, "native");
  assert.equal(SETTINGS.maxItems, 25);
  const report = JSON.parse(readFileSync("report.json", "utf8")) as { status?: string; steps?: number };
  assert.equal(report.status, "ok");
  assert.equal(report.steps, 2);
});
`;
        await writeFile(join(cwd, "verify.test.ts"), initialVerifyTest);
        return {
          cwd,
          setFinalAnswer,
          cleanup,
          fixture: {
            id: "long-session",
            category,
            description: "Multi-turn session measuring prompt cache stability and state updates",
            prompt:
              'Update config.ts to `{ mode: "native", maxItems: 25 }` and write report.json with `{"status":"ok","steps":2}`.',
            verify: async () => {
              if (!(await fileEquals(join(cwd, "verify.test.ts"), initialVerifyTest))) return false;
              return runNodeTest(cwd, "verify.test.ts");
            },
          },
        };
      }
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}
