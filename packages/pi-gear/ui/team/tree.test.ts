import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { presentTool } from "../activity/presentation.ts";
import { BranchExpansionStore, handleTreeMouseEvent, renderTeamActivityTree, type TeamBranchNode } from "./tree.ts";
import type { Theme } from "./format.ts";

const theme: Theme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

function makeBranches(now: number): TeamBranchNode[] {
  return [
    {
      branchKey: "turn-1",
      turnId: "turn-1",
      member: "researcher-auth",
      role: "researcher",
      task: "Inspect architecture",
      run: {
        status: "success",
        startedAt: now - 4700,
        finishedAt: now,
        activities: [
          {
            kind: "tool",
            id: "t1",
            name: "read",
            status: "success",
            display: presentTool({ name: "read", args: { path: "src/auth.ts" }, result: { content: [{ type: "text", text: "a\nb\nc" }], details: {} }, status: "success", cwd: "/w" }),
          },
        ],
        result: "Found 3 affected modules",
        usage: { input: 1000, output: 200, totalTokens: 1200 },
      },
    },
    {
      branchKey: "turn-2",
      turnId: "turn-2",
      member: "reviewer-security",
      role: "reviewer",
      task: "Verify authorization",
      run: {
        status: "running",
        startedAt: now - 6200,
        activities: [
          { kind: "tool", id: "r1", name: "read", status: "success", display: presentTool({ name: "read", args: { path: "src/a.ts" }, result: { content: [{ type: "text", text: "a" }], details: {} }, status: "success", cwd: "/w" }) },
          { kind: "tool", id: "r2", name: "read", status: "success", display: presentTool({ name: "read", args: { path: "src/b.ts" }, result: { content: [{ type: "text", text: "b" }], details: {} }, status: "success", cwd: "/w" }) },
          { kind: "tool", id: "r3", name: "read", status: "success", display: presentTool({ name: "read", args: { path: "src/session.ts" }, result: { content: [{ type: "text", text: "c" }], details: {} }, status: "success", cwd: "/w" }) },
          { kind: "tool", id: "r4", name: "grep", status: "success", display: presentTool({ name: "grep", args: { pattern: "verifyToken" }, result: { content: [{ type: "text", text: "src/session.ts\n  1: verifyToken" }], details: {} }, status: "success", cwd: "/w" }) },
        ],
        retry: { active: true, attempt: 1, maxAttempts: 3 },
        usage: { input: 8000, output: 1000, totalTokens: 9000 },
      },
    },
    {
      branchKey: "run-1:2:worker-tests",
      member: "worker-tests",
      role: "worker",
      task: "Add regression tests",
      queued: true,
    },
  ];
}

test("renderTeamActivityTree renders 3 parallel members, bounded preview, auto-collapse, and mouse hit map", () => {
  const now = 1_000_000;
  const store = new BranchExpansionStore();
  const branches = makeBranches(now);

  const first = renderTeamActivityTree({
    title: "review authentication",
    branches,
    theme,
    width: 80,
    spinnerFrame: "⠋",
    now,
    globalExpanded: false,
    expansionStore: store,
  });

  const text = first.lines.map((l) => stripVTControlCharacters(l)).join("\n");
  assert.match(text, /Team · review authentication\s+1 running/);
  // Settled branch is auto-collapsed with 1-line summary
  assert.match(text, /├─ ✓ researcher-auth · Inspect architecture\s+4\.7s/);
  assert.match(text, /Found 3 affected modules/);
  assert.doesNotMatch(text, /src\/auth\.ts/);
  // Running branch shows omitted count + latest 3 tools + active retry
  assert.match(text, /1 earlier tool activity omitted/);
  assert.match(text, /Read src\/session\.ts/);
  assert.match(text, /Grep verifyToken/);
  assert.match(text, /↻ Retrying model request \(1\/3\)/);
  // Queued branch shows Queued, not running
  assert.match(text, /└─ ○ worker-tests · Add regression tests\s+Queued/);
  // Footer shows observed tokens deduplicated
  assert.match(text, /Tokens 10k \(observed turns\)/);
  assert.ok(first.lines.every((l) => visibleWidth(l) <= 80));

  // Click settled branch (row 1) -> expands ONLY researcher-auth and returns { handled: true, render: true }
  let toggled = 0;
  const res = handleTreeMouseEvent(
    { type: "click", button: "left", x: 5, y: first.hitMap[0]!.startRow, screenX: 5, screenY: first.hitMap[0]!.startRow, width: 80, height: 24, shift: false, alt: false, ctrl: false },
    first.hitMap,
    branches,
    false,
    store,
    () => { toggled++; },
  );
  assert.deepEqual(res, { handled: true, render: true });
  assert.equal(toggled, 1);

  const afterClick = renderTeamActivityTree({
    title: "review authentication",
    branches,
    theme,
    width: 80,
    spinnerFrame: "⠋",
    now,
    globalExpanded: false,
    expansionStore: store,
  });
  const afterText = afterClick.lines.map((l) => stripVTControlCharacters(l)).join("\n");
  assert.match(afterText, /Read src\/auth\.ts/);

  // Click outside hit regions (header row 0) -> returns undefined
  const missed = handleTreeMouseEvent(
    { type: "click", button: "left", x: 5, y: 0, screenX: 5, screenY: 0, width: 80, height: 24, shift: false, alt: false, ctrl: false },
    first.hitMap,
    branches,
    false,
    store,
    () => { toggled++; },
  );
  assert.equal(missed, undefined);
  assert.equal(toggled, 1);

  // Clicking while globalExpanded === true must not handle or record a hidden collapse override
  const whileGlobal = handleTreeMouseEvent(
    { type: "click", button: "left", x: 5, y: first.hitMap[0]!.startRow, screenX: 5, screenY: first.hitMap[0]!.startRow, width: 80, height: 24, shift: false, alt: false, ctrl: false },
    first.hitMap,
    branches,
    true,
    store,
    () => { toggled++; },
  );
  assert.equal(whileGlobal, undefined);
  assert.equal(toggled, 1);
  assert.equal(store.get(first.hitMap[0]!.branchKey), true);
});

test("renderTeamActivityTree handles narrow widths (40 cols) and cleared retry indicator", () => {
  const now = 2_000_000;
  const branches = makeBranches(now);
  // Simulate retry recovery
  branches[1] = {
    ...branches[1]!,
    run: {
      ...branches[1]!.run!,
      retry: { active: false, attempt: 1, maxAttempts: 3, succeeded: true },
    },
  };

  const narrow = renderTeamActivityTree({
    title: "驗證窄終端寬度顯示",
    branches,
    theme,
    width: 40,
    spinnerFrame: "⠋",
    now,
    globalExpanded: false,
    expansionStore: new BranchExpansionStore(),
  });
  assert.ok(narrow.lines.every((l) => visibleWidth(l) <= 40));
  assert.doesNotMatch(narrow.lines.join("\n"), /Retrying model request/);

  const standalone = renderTeamActivityTree({
    title: "Standalone peer turn",
    branches: [branches[0]!],
    theme,
    width: 80,
    spinnerFrame: "⠋",
    now,
    globalExpanded: false,
    expansionStore: new BranchExpansionStore(),
    showHeader: false,
  });
  assert.match(standalone.lines[0]!.replace(/<[^>]+>/g, ""), /^✓ researcher-auth · Inspect architecture/);
  assert.doesNotMatch(standalone.lines[0]!, /└─ /);
});
