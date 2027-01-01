import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TeamRun } from "pi-rostrix";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseExtensionConfig } from "../../config/parse.ts";
import { FilesystemAccess } from "../../execution/filesystem/access.ts";
import { createTeamBoardTools } from "../../team/board-tools.ts";
import { SessionSwarm } from "../../team/swarm.ts";
import { setupTaskState } from "./index.ts";
import { formatPlanSnapshotLines } from "../../ui/plan/format.ts";
import { setupSubagents } from "../../team/index.ts";
import { renderTeamReportMessage } from "../../ui/team/renderer.ts";

type Result = { content: Array<{ text: string }>; details: any };
type Handler = (event: unknown, ctx: ExtensionContext) => void;

function harness(cwd: string, initial: unknown[] = []) {
  const entries = [...initial];
  const events = new Map<string, Handler[]>();
  const tools = new Map<string, { execute(...args: unknown[]): Promise<Result> }>();
  const ctx = { cwd, sessionManager: { getBranch: () => entries } } as unknown as ExtensionContext;
  const messages: unknown[] = [];
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> }>();
  const pi = {
    getSettings: () => ({ outputPad: 1 }),
    on(name: string, handler: Handler) { events.set(name, [...(events.get(name) ?? []), handler]); return () => {}; },
    registerTool(tool: { name: string; execute(...args: unknown[]): Promise<Result> }) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: typeof commands extends Map<string, infer T> ? T : never) { commands.set(name, command); },
    registerMessageRenderer() {},
    appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
    sendMessage(message: unknown) { messages.push(message); },
  } as unknown as ExtensionAPI;
  const config = parseExtensionConfig({ version: 1, filesystem: { rules: [{ path: "**/.private", access: "deny" }] } });
  const access = new FilesystemAccess(cwd, { loadConfig: async () => config });
  const plan = setupTaskState(pi, { forWorkspace: () => access, getEffectiveRules: () => config.filesystem.rules })!;
  function emit(name: string) {
    for (const handler of events.get(name) ?? []) handler({}, ctx);
  }
  emit("session_start");
  return {
    entries, plan, emit, messages,
    async showTeam() {
      const services = setupSubagents(pi, undefined, undefined, undefined, undefined, undefined, undefined, plan);
      try {
        await commands.get("gear:team")!.handler("", ctx);
      } finally {
        await services.swarm.dispose();
      }
    },
    showCommand: () => commands.get("gear:plan")!.handler("", ctx),
    async call(name: string, params: unknown) {
      const result = await tools.get(name)!.execute(name, params, undefined, undefined, ctx);
      entries.push({ type: "message", message: { role: "toolResult", toolName: name, details: result.details } });
      return result;
    },
  };
}

test("fix and verify links board replies, reports queued work, and restores stale evidence after restart", { timeout: 5000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "gear-plan-activity-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, "feature.ts");
  await writeFile(file, "before fix");
  const h = harness(cwd);
  const set = await h.call("task_state", { action: "set_plan", goal: "Fix feature", steps: [
    { outcome: "Feature works", doneWhen: "Targeted check passes" },
  ] });
  const ref = `${set.details.state.planId}/1`;
  const swarm = new SessionSwarm({
    cwd: () => cwd,
    async openMember(member, _role, run) {
      return {
        async prompt(text: string) {
          assert.match(text, /set replyTo to that assignment/);
          if (member === "worker") await writeFile(file, "fixed");
          const assignment = run.listPosts({ limit: 10 }).find(post => post.assign.includes(member))!;
          await createTeamBoardTools(run, member, h.plan).post.execute("reply", {
            summary: member === "worker" ? "Implemented fix" : "Reviewed fix",
            ...(member === "worker" ? {
              workItemId: assignment.workItemId!,
              report: "completed" as const,
              detail: "Implemented and checked the fix",
            } : { assign: ["coordinator"] }),
            replyTo: assignment.sequence,
          });
        },
        async abort() {},
        async close() {},
      };
    },
  });
  t.after(() => swarm.dispose());
  h.plan.setRun(() => swarm.currentRun(), (sequence, member) => swarm.getTurnForPost(sequence, member)?.run.status);
  swarm.startWorkflow("fix-verify", { goal: "Fix feature" });
  const board = createTeamBoardTools(() => swarm.currentRun(), "coordinator", h.plan);
  await assert.rejects(board.post.execute("bad", { summary: "Wrong link", assign: ["worker"], planStep: `${set.details.state.planId}/2` }), /Unknown plan step/);
  assert.equal(swarm.currentRun().listPosts().length, 0);
  let queued = 0;
  swarm.currentRun().subscribe(() => {
    queued = Math.max(queued, swarm.status().members.find(member => member.id === "worker")?.queued ?? 0);
  });
  const nextTurn = () => new Promise<void>(resolve => {
    const unsubscribe = swarm.subscribeSettled(() => { unsubscribe(); resolve(); });
  });
  const fixed = nextTurn();
  const fork = [...h.entries];
  await board.post.execute("assign", { summary: "Fix the feature", assign: ["worker"], targetFiles: ["feature.ts"], planStep: ref, track: true });
  await fixed;
  assert.equal(queued, 1);
  assert.equal(swarm.currentRun().snapshot().work[0]?.status, "completed");
  assert.equal(swarm.currentRun().listPosts().find(post => post.summary === "Implemented fix")?.contextRef, ref);
  const sibling = harness(cwd, fork);
  await assert.rejects(createTeamBoardTools(swarm.currentRun(), "worker", sibling.plan).post.execute("late", {
    summary: "Late reply", replyTo: 1,
  }), /outside the current plan branch/);
  assert.equal(swarm.currentRun().listPosts().some(post => post.summary === "Late reply"), false);
  const failed = await h.call("plan_check", { action: "begin", step: ref, files: ["feature.ts"], check: "Targeted test" });
  await h.call("plan_check", { action: "record", captureId: failed.details.captureId, result: "failed", summary: "A case still fails" });
  await swarm.advanceWorkflow();
  const begin = await h.call("plan_check", { action: "begin", step: ref, files: ["feature.ts"], check: "Review the fix" });
  const reviewed = nextTurn();
  await board.post.execute("review", { summary: "Verify the feature", assign: ["reviewer"], planStep: ref });
  await reviewed;
  await h.call("plan_check", { action: "record", captureId: begin.details.captureId, result: "passed", summary: "Reviewed fix" });
  const current = await h.call("task_state", { action: "show" });
  assert.match(current.content[0]!.text, /Tracked files match verification/);
  assert.match(current.content[0]!.text, /Reported failed · Targeted test/);
  assert.match(current.content[0]!.text, /Reported passed · Review the fix/);
  const rerun = await h.call("plan_check", { action: "begin", step: ref, files: ["feature.ts"], check: "Targeted test" });
  await h.call("plan_check", { action: "record", captureId: rerun.details.captureId, result: "passed", summary: "All cases pass" });
  await h.call("task_state", { action: "advance_step" });
  await h.call("task_state", { action: "advance_step" });
  h.emit("agent_settled");
  const complete = await h.call("task_state", { action: "show" });
  assert.equal(complete.details.state.steps[0].status, "done");
  assert.doesNotMatch(complete.content[0]!.text, /Reported failed/);

  await swarm.dispose();
  await writeFile(file, "subsequent change");
  const restored = harness(cwd, h.entries);
  const recovery = await restored.call("task_state", { action: "show" });
  assert.equal(recovery.details.state.planId, set.details.state.planId);
  assert.match(recovery.content[0]!.text, /Delivered by reviewer/);
  assert.match(recovery.content[0]!.text, /Needs re-verification/);
  await restored.showCommand();
  assert.match(JSON.stringify(restored.messages), /Needs re-verification/);
  await restored.showTeam();
  const [planMessage, teamMessage] = restored.messages as [
    { details: { state: any; activity: Record<number, string[]>; followUps: any[] } },
    { details: NonNullable<Parameters<typeof renderTeamReportMessage>[0]["details"]> },
  ];
  assert.deepEqual(teamMessage.details!.planFollowUps, planMessage.details.followUps);
  const planText = formatPlanSnapshotLines(planMessage.details.state, false, 100, planMessage.details.activity, planMessage.details.followUps);
  assert.match(planText.join("\n"), /Next · #1 Needs re-verification/);
  const teamText = renderTeamReportMessage(teamMessage, {
    expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "",
  }, { fg: (_color, text) => text, bold: text => text }).render(120).join("\n");
  assert.match(teamText, /#1 Needs re-verification.*Targeted test.*All cases pass/);
  assert.doesNotMatch(teamText, /Needs reassignment/);
  const next = await restored.call("task_state", { action: "set_plan", goal: "Next", steps: [
    { outcome: "New outcome", doneWhen: "New check" },
  ] });
  assert.notEqual(next.details.state.planId, set.details.state.planId);
  assert.doesNotMatch((await restored.call("task_state", { action: "show" })).content[0]!.text, /Reviewed fix/);
});

test("verification rejects changed inputs, denied files, and captures from a previous branch", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "gear-plan-check-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const h = harness(cwd);
  const plan = await h.call("task_state", { action: "set_plan", goal: "Check", steps: [{ outcome: "Fix", doneWhen: "Test" }] });
  const ref = `${plan.details.state.planId}/1`;
  await writeFile(join(cwd, "feature.ts"), "initial");
  await writeFile(join(cwd, ".private"), "denied");
  const begin = (files: string[]) => h.call("plan_check", { action: "begin", step: ref, files, check: "Run tests" });
  const record = (captureId: string) => h.call("plan_check", { action: "record", captureId, result: "passed", summary: "OK" });
  await assert.rejects(begin(["../outside"]), /inside the workspace/);
  await assert.rejects(begin([".private"]), /not readable/);
  const capture = await begin(["feature.ts"]);
  await writeFile(join(cwd, "feature.ts"), "changed");
  await assert.rejects(record(capture.details.captureId), /inputs changed/);
  const previousBranch = await begin(["feature.ts"]);
  h.emit("session_tree");
  await assert.rejects(record(previousBranch.details.captureId), /live captureId/);
});


test("restart flags only outstanding assignments and keeps earlier linked handoffs", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "gear-plan-followups-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const h = harness(cwd);
  const plan = await h.call("task_state", { action: "set_plan", goal: "Fix", steps: [{ outcome: "Fix", doneWhen: "Verified" }] });
  const ref = `${plan.details.state.planId}/1`;
  const run = new TeamRun({ goal: "Fix", members: ["coordinator", "worker", "reviewer"], hostMember: "coordinator" });
  await createTeamBoardTools(run, "coordinator", h.plan).post.execute("assign", {
    summary: "Implement fix", planStep: ref, assign: ["worker"],
  });
  await createTeamBoardTools(run, "worker", h.plan).post.execute("handoff", {
    summary: "Fix implemented", assign: ["reviewer"], replyTo: 1,
  });
  await createTeamBoardTools(run, "reviewer", h.plan).post.execute("progress", {
    summary: "Still investigating", replyTo: 2,
  });
  await createTeamBoardTools(run, "coordinator", h.plan).post.execute("another", {
    summary: "Add regression case", planStep: ref, assign: ["worker"],
  });
  const restored = harness(cwd, h.entries);
  const view = await restored.call("task_state", { action: "show" });
  assert.match(view.content[0]!.text, /Delivered by worker · Fix implemented/);
  assert.match(view.content[0]!.text, /reviewer reported Still investigating/);
  assert.doesNotMatch(view.content[0]!.text, /Delivered by reviewer/);
  assert.deepEqual(view.details.followUps, [
    { step: 1, label: "Needs reassignment", detail: "worker · Add regression case", assignment: `${run.id}/4/worker` },
    { step: 1, label: "Needs reassignment", detail: "reviewer · Fix implemented", assignment: `${run.id}/2/reviewer` },
  ]);

  const replacementRun = new TeamRun({ goal: "Fix", members: ["coordinator", "reviewer-2"], hostMember: "coordinator" });
  restored.plan.setRun(() => replacementRun, () => undefined);
  const board = createTeamBoardTools(replacementRun, "coordinator", restored.plan);
  const oldReview = `${run.id}/2/reviewer`;
  const replace = { summary: "Finish review", assign: ["reviewer-2"], reassign: oldReview };
  await assert.rejects(board.post.execute("invalid", { ...replace, reassign: `${run.id}/1/worker` }), /Only an outstanding assignment/);
  await assert.rejects(board.post.execute("invalid", { ...replace, assign: ["unknown"] }), /Unknown team member/);
  assert.equal((await restored.call("task_state", { action: "show" })).details.followUps.length, 2);
  const posted = await board.post.execute("replace", replace);
  assert.equal(posted.details.contextRef, ref);
  assert.match((await restored.call("task_state", { action: "show" })).content[0]!.text, /Queued · reviewer-2 · Finish review/);
  await assert.rejects(board.post.execute("duplicate", replace), /already been replaced/);
  const secondRestart = harness(cwd, restored.entries);
  const recovered = await secondRestart.call("task_state", { action: "show" });
  assert.deepEqual(recovered.details.followUps, [
    { step: 1, label: "Needs reassignment", detail: "reviewer-2 · Finish review", assignment: `${replacementRun.id}/1/reviewer-2` },
    { step: 1, label: "Needs reassignment", detail: "worker · Add regression case", assignment: `${run.id}/4/worker` },
  ]);
});
