import assert from "node:assert/strict";
import test from "node:test";
import type { MemberTurnSnapshot } from "../../team/swarm.ts";
import { presentTool } from "../activity/presentation.ts";
import {
  boardPostKey,
  GEAR_MEMBER_TURN_ENTRY_TYPE,
  MAX_PROJECTED_ACTIVITIES,
  MAX_PROJECTED_ENTRY_BYTES,
  projectTurnForHistory,
  TeamHistoryIndex,
} from "./history.ts";
import { TeamActivityWidget } from "./widget.ts";

test("TeamActivityWidget bounds height, handles mouse clicks, and cleans up on dispose", () => {
  const now = Date.now();
  const turns: MemberTurnSnapshot[] = [1, 2, 3].map((i) => ({
    turnId: `turn-${i}`,
    member: `worker-${i}`,
    role: "worker",
    task: `Post ${i}`,
    run: {
      status: "running",
      startedAt: now - 1000,
      activities: [
        { kind: "tool", id: `t-${i}-1`, name: "read", status: "success", display: presentTool({ name: "read", args: { path: `f${i}.ts` }, result: { content: [{ type: "text", text: "a" }], details: {} }, status: "success", cwd: "/w" }) },
        { kind: "tool", id: `t-${i}-2`, name: "edit", status: "success", display: presentTool({ name: "edit", args: { path: `f${i}.ts` }, result: { content: [], details: { diff: "+1\n-0" } }, status: "success", cwd: "/w" }) },
        { kind: "tool", id: `t-${i}-3`, name: "bash", status: "running", display: presentTool({ name: "bash", args: { command: "bun test" }, status: "running", cwd: "/w" }) },
      ],
    },
  }));

  const listeners = new Set<() => void>();
  let renderRequests = 0;
  const widget = new TeamActivityWidget(
    {
      cohortTurns: () => turns,
      hasActiveTurns: () => true,
      subscribeTurns: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
    { requestRender: () => { renderRequests++; } } as never,
    undefined,
    8,
  );

  const lines = widget.render(80);
  assert.equal(lines.length, 8);
  assert.match(lines[7]!, /more lines omitted/);

  // Clicking the omitted-lines footer row (y === 7) must not toggle a partially-visible branch
  const footerClick = widget.handleMouse({
    type: "click",
    button: "left",
    x: 4,
    y: 7,
    screenX: 4,
    screenY: 7,
    width: 80,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(footerClick, undefined);

  // Click branch row 1 toggles expansion and requests render
  const handled = widget.handleMouse({
    type: "click",
    button: "left",
    x: 4,
    y: 1,
    screenX: 4,
    screenY: 1,
    width: 80,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.deepEqual(handled, { handled: true, render: true });
  assert.equal(renderRequests, 1);

  widget.dispose();
  assert.equal(listeners.size, 0);
  assert.deepEqual(widget.render(80), []);
});

test("projectTurnForHistory strips raw secrets/thinking and enforces 100-activity and 64 KiB caps", () => {
  const activities = Array.from({ length: 130 }, (_, i) => ({
    kind: "tool" as const,
    id: `t-${i}`,
    name: "read",
    args: { path: `src/file-${i}.ts`, secretToken: "SECRET_SHOULD_NOT_PERSIST" },
    status: "success" as const,
    result: "RAW_PAYLOAD_".repeat(100),
    display: presentTool({
      name: "read",
      args: { path: `src/file-${i}.ts` },
      result: { content: [{ type: "text", text: "line" }], details: {} },
      status: "success",
      cwd: "/w",
    }),
  }));

  const turn: MemberTurnSnapshot = {
    turnId: "turn-big",
    member: "researcher-1",
    role: "researcher",
    task: "Inspect",
    run: {
      status: "success",
      startedAt: 1000,
      finishedAt: 2000,
      activities: [
        { kind: "thinking", text: "HIDDEN_THINKING_SHOULD_NOT_PERSIST" },
        ...activities,
      ],
      result: "Summary excerpt",
    },
  };

  const entry = projectTurnForHistory(turn, "run-1", "settled", "turn-big");
  const json = JSON.stringify(entry);

  assert.ok(entry.turn.run.activities.length <= MAX_PROJECTED_ACTIVITIES);
  assert.equal(entry.turn.run.activitiesTruncated, true);
  assert.ok(Buffer.byteLength(json, "utf8") <= MAX_PROJECTED_ENTRY_BYTES);
  assert.doesNotMatch(json, /SECRET_SHOULD_NOT_PERSIST/);
  assert.doesNotMatch(json, /RAW_PAYLOAD_/);
  assert.doesNotMatch(json, /HIDDEN_THINKING_SHOULD_NOT_PERSIST/);
  assert.match(json, /Summary excerpt/);
});

test("TeamHistoryIndex rehydrates from active branch and prevents cross-branch settlement contamination", () => {
  const index = new TeamHistoryIndex();
  const anchor = projectTurnForHistory(
    {
      turnId: "turn-branch-a",
      member: "worker-1",
      role: "worker",
      task: "Branch A task",
      run: { status: "running", startedAt: 100, activities: [] },
    },
    "run-a",
    "anchor",
    "turn-branch-a",
  );
  const settled = projectTurnForHistory(
    {
      turnId: "turn-branch-a",
      member: "worker-1",
      role: "worker",
      task: "Branch A task",
      run: { status: "success", startedAt: 100, finishedAt: 500, activities: [], result: "Done A" },
    },
    "run-a",
    "settled",
    "turn-branch-a",
  );

  // Branch A has anchor -> settlement accepted
  index.rehydrate([{ type: "custom", customType: GEAR_MEMBER_TURN_ENTRY_TYPE, data: anchor }]);
  assert.equal(index.hasAnchorOnBranch("turn-branch-a"), true);
  assert.equal(index.recordSettled(settled), true);
  assert.equal(index.getTurn("turn-branch-a")?.run.result, "Done A");

  // User navigates to Branch B (no anchor for turn-branch-a) -> late settlement rejected
  index.rehydrate([]);
  assert.equal(index.hasAnchorOnBranch("turn-branch-a"), false);
  assert.equal(index.recordSettled(settled), false);
  assert.equal(index.getTurn("turn-branch-a"), undefined);
});

test("TeamHistoryIndex persists coordinator-assigned board turns via postKeys and disambiguates repeated sequences after reset", () => {
  const index = new TeamHistoryIndex();
  const postRun1 = { sequence: 1, createdAt: 1_000, detailRef: "ref-run-1" };
  const postRun2 = { sequence: 1, createdAt: 2_000, detailRef: "ref-run-2" };

  index.recordBoardAnchor("turn-run-1");
  const settled1 = projectTurnForHistory(
    {
      turnId: "turn-run-1",
      member: "researcher",
      role: "researcher",
      task: "Run 1 check",
      run: { status: "success", startedAt: 1_000, finishedAt: 1_500, activities: [], result: "Run 1 result" },
    },
    "run-1",
    "settled",
    "turn-run-1",
    [boardPostKey(postRun1)],
  );
  assert.equal(index.recordSettled(settled1), true);

  index.recordBoardAnchor("turn-run-2");
  const settled2 = projectTurnForHistory(
    {
      turnId: "turn-run-2",
      member: "researcher",
      role: "researcher",
      task: "Run 2 check",
      run: { status: "success", startedAt: 2_000, finishedAt: 2_400, activities: [], result: "Run 2 result" },
    },
    "run-2",
    "settled",
    "turn-run-2",
    [boardPostKey(postRun2)],
  );
  assert.equal(index.recordSettled(settled2), true);

  // Simulate pi restart: rehydrate from settled entries only (no standalone anchor entries)
  const reloaded = new TeamHistoryIndex();
  reloaded.rehydrate([
    { type: "custom", customType: GEAR_MEMBER_TURN_ENTRY_TYPE, data: settled1 },
    { type: "custom", customType: GEAR_MEMBER_TURN_ENTRY_TYPE, data: settled2 },
  ]);

  assert.equal(reloaded.getTurnForPost(postRun1, "researcher")?.run.result, "Run 1 result");
  assert.equal(reloaded.getTurnForPost(postRun2, "researcher")?.run.result, "Run 2 result");
  assert.equal(reloaded.getTurnForPost(postRun1, "reviewer"), undefined);
});
