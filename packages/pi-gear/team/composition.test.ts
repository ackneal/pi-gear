import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TeamRun } from "pi-rostrix";
import { parseExtensionConfig } from "../config/parse.ts";
import {
  buildTeamDefinitions,
  DEFAULT_TEAM_DEFINITION,
  resolveTeamMember,
  validateTeamDefinition,
} from "./composition.ts";
import { FileModelSettingsStore, parseModelSettings } from "./model-settings.ts";
import { setupSubagentSettings } from "./settings.ts";
import { SessionSwarm } from "./swarm.ts";

test("resolveTeamMember prefers exact alias, then longest valid alias-prefix, and rejects coordinator", () => {
  const team = buildTeamDefinitions({
    audit: {
      members: {
        reviewer: { agent: "gear:reviewer" },
        "reviewer-sec": { agent: "custom:sec-reviewer", role: "reviewer" },
      },
    },
  }).audit!;

  assert.equal(resolveTeamMember(team, "coordinator"), undefined);
  assert.deepEqual(resolveTeamMember(team, "reviewer"), {
    memberId: "reviewer",
    alias: "reviewer",
    role: "reviewer",
    agentId: "gear:reviewer",
  });
  assert.deepEqual(resolveTeamMember(team, "reviewer-sec"), {
    memberId: "reviewer-sec",
    alias: "reviewer-sec",
    role: "reviewer",
    agentId: "custom:sec-reviewer",
  });
  assert.deepEqual(resolveTeamMember(team, "reviewer-sec-1"), {
    memberId: "reviewer-sec-1",
    alias: "reviewer-sec",
    role: "reviewer",
    agentId: "custom:sec-reviewer",
  });
  assert.deepEqual(resolveTeamMember(team, "reviewer-arch"), {
    memberId: "reviewer-arch",
    alias: "reviewer",
    role: "reviewer",
    agentId: "gear:reviewer",
  });
  assert.equal(resolveTeamMember(team, "worker"), undefined);
  assert.equal(resolveTeamMember(DEFAULT_TEAM_DEFINITION, "worker-auth")?.agentId, "gear:worker");
});

test("parseExtensionConfig strictly validates teams configuration", () => {
  const base = { version: 1, filesystem: { rules: [] } };
  const parsed = parseExtensionConfig({
    ...base,
    teams: {
      "custom-audit": {
        members: {
          "reviewer-security": { agent: "custom:security-reviewer", role: "reviewer" },
          "custom-worker": { agent: "custom:worker" },
        },
      },
    },
  });
  assert.equal(parsed.teams?.["custom-audit"]?.members["reviewer-security"]?.role, "reviewer");
  assert.equal(parsed.teams?.["custom-audit"]?.members["custom-worker"]?.agent, "custom:worker");

  assert.throws(
    () => parseExtensionConfig({ ...base, teams: { bad: { members: {} } } }),
    /at least one member/,
  );
  assert.throws(
    () => parseExtensionConfig({ ...base, teams: { bad: { members: { coordinator: { agent: "gear:worker" } } } } }),
    /reserved alias "coordinator"/,
  );
  assert.throws(
    () => parseExtensionConfig({ ...base, teams: { bad: { members: { dev: { agent: "gear:worker", extra: true } } } } }),
    /invalid keys/,
  );
  assert.throws(
    () => parseExtensionConfig({ ...base, teams: { bad: { members: { dev: { agent: "gear:worker", role: "coordinator" } } } } }),
    /reserved role "coordinator"/,
  );
});

test("validateTeamDefinition rejects unknown agent definitions and reserved coordinator role", () => {
  const team = buildTeamDefinitions({
    bad: { members: { sec: { agent: "custom:missing", role: "reviewer" } } },
  }).bad!;
  assert.throws(
    () => validateTeamDefinition(team, (id) => { throw new Error(`Unknown agent: ${id}`); }),
    /Unknown agent: custom:missing/,
  );

  const reservedRoleTeam = buildTeamDefinitions({
    bad: { members: { sec: { agent: "gear:reviewer", role: "coordinator" } } },
  }).bad!;
  assert.throws(
    () => validateTeamDefinition(reservedRoleTeam, () => { throw new Error("should not resolve"); }),
    /reserved role "coordinator"/,
  );
});

test("TeamRun.post supports atomic tracked assignments and authenticated outcome reports", () => {
  const run = new TeamRun({
    goal: "Track work",
    members: ["coordinator"],
    hostMember: "coordinator",
    resolveMember: (member) => ["worker-1", "worker-2", "reviewer-1"].includes(member),
  });

  // Tracked assignment requires exactly one managed assignee.
  assert.throws(
    () => run.post("coordinator", { summary: "Bad", assign: ["worker-1", "worker-2"], track: true }),
    /exactly one managed member/,
  );
  assert.equal(run.listWork().length, 0);
  assert.equal(run.listPosts().length, 0);
  assert.equal(run.memberState("worker-1"), undefined);

  const tracked = run.post("coordinator", {
    summary: "Implement token refresh",
    detail: "Handle expiry and retry once.",
    assign: ["worker-1"],
    track: true,
  });
  const workItemId = tracked.workItemId;
  assert.ok(workItemId);
  assert.equal(run.getWork(workItemId)?.status, "pending");
  assert.equal(run.getWork(workItemId)?.assignee, "worker-1");

  // Non-owner, non-coordinator cannot report outcome.
  run.addMember("reviewer-1");
  assert.throws(
    () => run.post("reviewer-1", {
      workItemId,
      report: "completed",
      summary: "Done",
      detail: "Unauthorized completion",
    }),
    /Only the work owner/,
  );

  // Completed requires non-blank detail.
  assert.throws(
    () => run.post("worker-1", {
      workItemId,
      report: "completed",
      summary: "Done",
      detail: "   ",
    }),
    /non-blank detail/,
  );

  const report = run.post("worker-1", {
    workItemId,
    report: "completed",
    summary: "Implemented",
    detail: "Focused tests passed.",
    assign: ["coordinator"],
  });
  const completedItem = run.getWork(workItemId);
  assert.equal(completedItem?.status, "completed");
  assert.equal(completedItem?.status === "completed" ? completedItem.resultRef : undefined, report.detailRef);
  assert.equal(run.readDetail(report.detailRef!), "Focused tests passed.");
  assert.equal(run.listPosts({ workItemId }).length, 2);
});

test("FileModelSettingsStore migrates v1 legacy keys to v2 canonical agent IDs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-gear-settings-"));
  try {
    const file = join(dir, "runtime.json");
    await writeFile(file, JSON.stringify({
      version: 1,
      subagents: {
        reviewer: { mode: "override", provider: "anthropic", model: "claude-sonnet-4", thinkingLevel: "high" },
      },
    }), "utf8");

    const parsed = parseModelSettings({
      version: 1,
      subagents: {
        researcher: { mode: "inherit" },
      },
    });
    assert.equal(parsed.version, 2);
    assert.deepEqual(parsed.subagents?.["gear:researcher"], { mode: "inherit" });

    const store = new FileModelSettingsStore(file);
    await store.load();
    assert.deepEqual(store.get("gear:reviewer"), {
      mode: "override",
      provider: "anthropic",
      model: "claude-sonnet-4",
      thinkingLevel: "high",
    });
    assert.equal(store.get("reviewer"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SubagentSettings honors override > explicit inherit > preferred > main precedence", async () => {
  const storeData = new Map<string, any>();
  const store = {
    async load() {},
    error: () => undefined,
    get: (id: string) => storeData.get(id),
    async set(id: string, setting: any) { storeData.set(id, setting); },
  };
  const fakePi = { on() { return () => {}; } } as unknown as ExtensionAPI;
  const ctx = {
    model: { provider: "openai", id: "gpt-5" },
    thinkingLevel: "medium",
    modelRegistry: { getAvailable: () => [{ provider: "openai", id: "gpt-5" }, { provider: "anthropic", id: "claude-opus-4" }] },
  } as unknown as ExtensionContext;

  const settings = setupSubagentSettings(fakePi, store, {
    getAgentIds: () => ["custom:sec-reviewer"],
    getPreferredModel: (id) => id === "custom:sec-reviewer" ? "anthropic/claude-opus-4" : undefined,
  });

  // 1. No user preference -> AgentDefinition.model.preferred
  assert.deepEqual(settings.resolve("custom:sec-reviewer", ctx), {
    model: "anthropic/claude-opus-4",
    thinkingLevel: "medium",
  });

  // 2. Explicit inherit -> main model (beats preferred)
  await store.set("custom:sec-reviewer", { mode: "inherit" });
  assert.deepEqual(settings.resolve("custom:sec-reviewer", ctx), {
    model: "openai/gpt-5",
    thinkingLevel: "medium",
  });

  // 3. Explicit override -> override model (beats inherit/preferred/main)
  await store.set("custom:sec-reviewer", {
    mode: "override",
    provider: "anthropic",
    model: "claude-opus-4",
    thinkingLevel: "high",
  });
  assert.deepEqual(settings.resolve("custom:sec-reviewer", ctx), {
    model: "anthropic/claude-opus-4",
    thinkingLevel: "high",
  });
});

test("SessionSwarm validates team before reset and checks targetFiles for arbitrary custom members", async () => {
  const teams = buildTeamDefinitions({
    audit: {
      members: {
        "sec-a": { agent: "custom:sec-a", role: "reviewer" },
        "sec-b": { agent: "custom:sec-b", role: "reviewer" },
      },
    },
  });
  const swarm = new SessionSwarm({
    teams,
    async openMember() {
      return {
        async prompt() {},
        async abort() {},
        async close() {},
      };
    },
  });

  try {
    const initialRunId = swarm.currentRun().id;
    // Unknown team must fail without resetting the active run.
    await assert.rejects(() => swarm.reset("Switch", "nonexistent"), /Unknown team/);
    assert.equal(swarm.currentRun().id, initialRunId);
    assert.equal(swarm.currentTeam().id, "default");

    const switched = await swarm.reset("Audit pass", "audit");
    assert.equal(switched.teamId, "audit");
    assert.notEqual(switched.runId, initialRunId);

    // Incompatible workflow rejected for reviewer-only roster.
    assert.throws(
      () => swarm.startWorkflow("implement-review", { goal: "Needs worker" }),
      /only provides \[reviewer\]/,
    );

    // targetFiles overlap check applies to custom non-worker members.
    swarm.currentRun().post("coordinator", {
      summary: "Scope A",
      assign: ["sec-a"],
      targetFiles: ["src/auth/"],
    });
    assert.throws(
      () => swarm.currentRun().post("coordinator", {
        summary: "Scope B overlaps A",
        assign: ["sec-b"],
        targetFiles: ["src/auth/token.ts"],
      }),
      /overlap with active member sec-a/,
    );
  } finally {
    await swarm.dispose();
  }
});

test("SessionSwarm transitions tracked work pending->active, preserves completed outcomes on late failure, and blocks on failure/retire", async () => {
  let failAfterComplete = false;
  let blockTurn!: () => void;
  const turnBlocked = new Promise<void>((resolve) => { blockTurn = resolve; });
  const swarm = new SessionSwarm({
    async openMember(member, _role, run) {
      return {
        async prompt(text: string) {
          const match = /"workItemId":"([^"]+)"/.exec(text);
          const workItemId = match?.[1];
          if (member === "worker-1" && workItemId) {
            assert.equal(run.getWork(workItemId)?.status, "active");
            if (failAfterComplete) {
              run.post(member, {
                workItemId,
                report: "completed",
                summary: "Finished before crash",
                detail: "Verified before late error.",
                assign: ["coordinator"],
              });
              throw new Error("Late transport failure");
            }
            throw new Error("Crash before reporting");
          }
          if (member === "worker-2" && workItemId) {
            blockTurn();
            await new Promise<void>(() => {});
          }
        },
        async abort() {},
        async close() {},
      };
    },
  });

  try {
    // Failure before reporting blocks unresolved work.
    const failedPost = swarm.currentRun().post("coordinator", {
      summary: "Task 1",
      assign: ["worker-1"],
      track: true,
    });
    const failedWorkId = failedPost.workItemId!;
    await new Promise((r) => setTimeout(r, 30));
    const failedWork = swarm.currentRun().getWork(failedWorkId);
    assert.equal(failedWork?.status, "blocked");
    assert.match(failedWork?.status === "blocked" ? failedWork.reason : "", /Crash before reporting/);

    // Late failure after completed outcome preserves completed state and resultRef.
    failAfterComplete = true;
    const completedPost = swarm.currentRun().post("coordinator", {
      summary: "Task 2",
      assign: ["worker-1"],
      track: true,
    });
    const completedWorkId = completedPost.workItemId!;
    await new Promise((r) => setTimeout(r, 30));
    const completedWork = swarm.currentRun().getWork(completedWorkId);
    assert.equal(completedWork?.status, "completed");

    // Retiring an owner blocks pending/active work without touching completed work.
    const retiringPost = swarm.currentRun().post("coordinator", {
      summary: "Task 3",
      assign: ["worker-2"],
      track: true,
    });
    await turnBlocked;
    swarm.retire(["worker-2"]);
    const retiredWork = swarm.currentRun().getWork(retiringPost.workItemId!);
    assert.equal(retiredWork?.status, "blocked");
    assert.match(retiredWork?.status === "blocked" ? retiredWork.reason : "", /Owner retired: worker-2/);
    assert.equal(swarm.currentRun().getWork(completedWorkId)?.status, "completed");
  } finally {
    await swarm.dispose();
  }
});

test("SessionSwarm defers validation of inactive teams until reset and preserves pendingResetTeam across concurrent resets", async () => {
  const invalidTeams = buildTeamDefinitions({
    broken: { members: { sec: { agent: "custom:missing", role: "reviewer" } } },
  });
  const swarmWithBrokenInactive = new SessionSwarm({
    teams: invalidTeams,
    validateTeam: (team) => {
      if (team.id === "broken") throw new Error("Unknown agent: custom:missing");
    },
    async openMember() {
      return { async prompt() {}, async abort() {}, async close() {} };
    },
  });
  try {
    const activeRunId = swarmWithBrokenInactive.currentRun().id;
    await assert.rejects(
      () => swarmWithBrokenInactive.reset("Switch to broken", "broken"),
      /Unknown agent: custom:missing/,
    );
    assert.equal(swarmWithBrokenInactive.currentRun().id, activeRunId);
    assert.equal(swarmWithBrokenInactive.currentTeam().id, "default");
  } finally {
    await swarmWithBrokenInactive.dispose();
  }

  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  const teams = buildTeamDefinitions({
    audit: { members: { sec: { agent: "custom:sec", role: "reviewer" } } },
  });
  const swarm = new SessionSwarm({
    teams,
    async openMember() {
      return {
        async prompt() {},
        async abort() {},
        async close() { await closeGate; },
      };
    },
  });

  try {
    swarm.currentRun().post("coordinator", { summary: "Open session", assign: ["worker-1"] });
    await new Promise((r) => setTimeout(r, 20));
    const firstReset = swarm.reset("Switch to audit", "audit");
    const secondReset = swarm.reset("Updated goal without team");
    releaseClose();
    const [firstStatus, secondStatus] = await Promise.all([firstReset, secondReset]);
    assert.equal(firstStatus.teamId, "audit");
    assert.equal(secondStatus.teamId, "audit");
    assert.equal(secondStatus.goal, "Updated goal without team");
  } finally {
    await swarm.dispose();
  }
});

test("SessionSwarm transitions blocked tracked work back to active on explicit retry reassignment", async () => {
  const seenStatuses: string[] = [];
  const swarm = new SessionSwarm({
    async openMember(member, _role, run) {
      return {
        async prompt(text: string) {
          const match = /"workItemId":"([^"]+)"/.exec(text);
          const workItemId = match?.[1];
          if (member === "worker-1" && workItemId) {
            const current = run.getWork(workItemId);
            if (current) seenStatuses.push(current.status);
            run.post(member, {
              workItemId,
              report: "completed",
              summary: "Retry succeeded",
              detail: "Completed on second attempt.",
              assign: ["coordinator"],
            });
          }
        },
        async abort() {},
        async close() {},
      };
    },
  });

  try {
    const initial = swarm.currentRun().post("coordinator", {
      summary: "Initial attempt",
      assign: ["worker-1"],
      track: true,
    });
    const workItemId = initial.workItemId!;
    await new Promise((r) => setTimeout(r, 30));
    swarm.currentRun().post("coordinator", {
      workItemId,
      report: "blocked",
      summary: "Needs retry",
      detail: "Temporary upstream failure.",
    });
    assert.equal(swarm.currentRun().getWork(workItemId)?.status, "blocked");

    seenStatuses.length = 0;
    swarm.currentRun().post("coordinator", {
      workItemId,
      summary: "Retry work",
      assign: ["worker-1"],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(seenStatuses, ["active"]);
    assert.equal(swarm.currentRun().getWork(workItemId)?.status, "completed");
  } finally {
    await swarm.dispose();
  }
});

test("prototype keys, whitespace agent/role, and invalid teams.default are rejected", () => {
  assert.equal(resolveTeamMember(DEFAULT_TEAM_DEFINITION, "constructor"), undefined);
  assert.equal(resolveTeamMember(DEFAULT_TEAM_DEFINITION, "toString"), undefined);

  const base = { version: 1, filesystem: { rules: [] } };
  assert.throws(
    () => parseExtensionConfig({ ...base, teams: { bad: { members: { a: { agent: "   " } } } } }),
    /must not be blank/,
  );
  assert.throws(
    () => parseExtensionConfig({ ...base, teams: { bad: { members: { a: { agent: "gear:worker", role: "   " } } } } }),
    /must not be blank/,
  );
  assert.throws(
    () => parseExtensionConfig({ ...base, teams: { bad: { members: { a: { agent: "gear:worker", role: " coordinator " } } } } }),
    /reserved role "coordinator"/,
  );
  assert.throws(
    () => parseExtensionConfig({ ...base, teams: { bad: { members: { a: { agent: "gear:worker", role: "Senior Reviewer" } } } } }),
    /invalid role/,
  );
  assert.throws(
    () => validateTeamDefinition(
      buildTeamDefinitions({ bad: { members: { a: { agent: "gear:worker", role: " coordinator " } } } }).bad!,
      () => { throw new Error("should not resolve"); },
    ),
    /reserved role "coordinator"/,
  );
  assert.throws(
    () => validateTeamDefinition(
      buildTeamDefinitions({ bad: { members: { a: { agent: "gear:worker", role: "Bad Role" } } } }).bad!,
      () => { throw new Error("should not resolve"); },
    ),
    /invalid role/,
  );

  const overriddenDefault = buildTeamDefinitions({
    default: { members: { bad: { agent: "custom:missing", role: "reviewer" } } },
  });
  assert.throws(
    () => new SessionSwarm({
      teams: overriddenDefault,
      validateTeam: (team) => {
        if (team.members.bad?.agent === "custom:missing") throw new Error("Unknown agent: custom:missing");
      },
      async openMember() {
        return { async prompt() {}, async abort() {}, async close() {} };
      },
    }),
    /Unknown agent: custom:missing/,
  );
});

test("SessionSwarm rejects prototype team IDs, preserves report: blocked on turn start, omits report prompt for non-owners, and exposes roster", async () => {
  const prompts = new Map<string, string>();
  const statusesSeen: string[] = [];
  let onWorkerTurn!: () => void;
  let onHelperTurn!: () => void;
  const workerDone = new Promise<void>((resolve) => { onWorkerTurn = resolve; });
  const helperDone = new Promise<void>((resolve) => { onHelperTurn = resolve; });

  const teams = buildTeamDefinitions({
    audit: {
      members: {
        owner: { agent: "gear:worker", role: "worker" },
        helper: { agent: "gear:reviewer", role: "reviewer" },
      },
    },
  });
  const swarm = new SessionSwarm({
    teams,
    defaultTeamId: "audit",
    async openMember(member, _role, run) {
      return {
        async prompt(text: string) {
          prompts.set(member, text);
          const match = /"workItemId":"([^"]+)"/.exec(text);
          if (member === "owner" && match?.[1]) {
            const item = run.getWork(match[1]);
            if (item) statusesSeen.push(item.status);
            onWorkerTurn();
          } else if (member === "helper") {
            onHelperTurn();
          }
        },
        async abort() {},
        async close() {},
      };
    },
  });

  try {
    await assert.rejects(() => swarm.reset("Bad", "constructor"), /Unknown team/);
    assert.deepEqual(swarm.status().roster, [
      { alias: "owner", role: "worker", agentId: "gear:worker" },
      { alias: "helper", role: "reviewer", agentId: "gear:reviewer" },
    ]);

    const tracked = swarm.currentRun().post("coordinator", {
      summary: "Tracked task",
      assign: ["owner"],
      track: true,
    });
    const workItemId = tracked.workItemId!;
    await workerDone;

    // A delivery that explicitly carries report: "blocked" must not be flipped back to "active".
    statusesSeen.length = 0;
    swarm.currentRun().post("coordinator", {
      workItemId,
      report: "blocked",
      summary: "Wait for secret",
      detail: "Missing credential",
      assign: ["owner"],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(swarm.currentRun().getWork(workItemId)?.status, "blocked");
    assert.deepEqual(statusesSeen, ["blocked"]);

    // Non-owner helper receives workItemId context without being told to call report.
    swarm.currentRun().post("coordinator", {
      workItemId,
      summary: "Please advise",
      assign: ["helper"],
    });
    await helperDone;
    assert.doesNotMatch(prompts.get("helper") ?? "", /report: "completed"/);
    assert.match(prompts.get("owner") ?? "", /report: "completed"/);

    // Same-tick batch [unreported, blocked] must stay blocked when the turn starts.
    const batchedBlocked = swarm.currentRun().post("coordinator", {
      summary: "Batched item",
      assign: ["owner"],
      track: true,
    });
    const batchId = batchedBlocked.workItemId!;
    swarm.currentRun().post("coordinator", {
      workItemId: batchId,
      report: "blocked",
      summary: "Stop on dep",
      detail: "Blocked in same tick",
      assign: ["owner"],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(swarm.currentRun().getWork(batchId)?.status, "blocked");
    assert.equal(statusesSeen.at(-1), "blocked");

    // Same-tick batch [blocked, unreported] transitions back to active.
    swarm.currentRun().post("coordinator", {
      workItemId: batchId,
      report: "blocked",
      summary: "Blocked again",
      detail: "Still waiting",
      assign: ["owner"],
    });
    swarm.currentRun().post("coordinator", {
      workItemId: batchId,
      summary: "Unblocked now",
      assign: ["owner"],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(swarm.currentRun().getWork(batchId)?.status, "active");
    assert.equal(statusesSeen.at(-1), "active");
  } finally {
    await swarm.dispose();
  }
});

test("SessionSwarm preserves passive report: blocked while owner turn is queued and attaches workItemId to helper failure notifications", async () => {
  let releaseFirst!: () => void;
  const firstBusy = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let onSecondTurn!: () => void;
  const secondTurnDone = new Promise<void>((resolve) => { onSecondTurn = resolve; });
  let workerTurns = 0;
  const notifications: Array<{ details?: { deliveries?: Array<{ author: string; summary: string; workItemId?: string }> } }> = [];
  const fakePi = {
    on() { return () => {}; },
    sendMessage(message: unknown) {
      notifications.push(message as { details?: { deliveries?: Array<{ author: string; summary: string; workItemId?: string }> } });
    },
  } as unknown as ExtensionAPI;

  const swarm = new SessionSwarm({
    pi: fakePi,
    async openMember(member) {
      return {
        async prompt() {
          if (member === "worker-1") {
            workerTurns += 1;
            if (workerTurns === 1) await firstBusy;
            else onSecondTurn();
            return;
          }
          if (member === "reviewer-1") {
            throw new Error("Helper failure");
          }
        },
        async abort() {},
        async close() {},
      };
    },
  });

  try {
    // Keep worker-1 busy on turn 1.
    swarm.currentRun().post("coordinator", { summary: "Busy turn 1", assign: ["worker-1"] });
    await new Promise((r) => setTimeout(r, 20));

    // Queue tracked work W1 while worker-1 is busy.
    const tracked = swarm.currentRun().post("coordinator", {
      summary: "Queued tracked work",
      assign: ["worker-1"],
      track: true,
    });
    const w1 = tracked.workItemId!;

    // Coordinator marks W1 blocked passively (no assign), and helper adds an unrelated passive note.
    swarm.currentRun().post("coordinator", {
      workItemId: w1,
      report: "blocked",
      summary: "Blocked on credential",
      detail: "Missing API key",
    });
    swarm.currentRun().addMember("reviewer-1");
    swarm.currentRun().post("reviewer-1", {
      workItemId: w1,
      summary: "Helper note",
    });
    assert.equal(swarm.currentRun().getWork(w1)?.status, "blocked");

    // Releasing turn 1 starts queued delivery for W1; passive blocked report must NOT be overwritten to active.
    releaseFirst();
    await secondTurnDone;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(swarm.currentRun().getWork(w1)?.status, "blocked");

    // Helper turn failure carries workItemId in coordinator notification.
    swarm.currentRun().post("coordinator", {
      workItemId: w1,
      summary: "Helper assist",
      assign: ["reviewer-1"],
    });
    await new Promise((r) => setTimeout(r, 30));
    const helperNotice = notifications
      .flatMap((msg) => msg.details?.deliveries ?? [])
      .find((item) => item.author === "reviewer-1" && item.summary === "reviewer-1 turn failed");
    assert.ok(helperNotice);
    assert.equal(helperNotice.workItemId, w1);
  } finally {
    await swarm.dispose();
  }
});

test("setupExtension discovers project agents before configuring teams, defers inactive team validation, and reports all agents in doctor", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-e2e-teams-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevChild = process.env.PI_GEAR_CHILD;
  const prevCwd = process.cwd();
  const runtimeSymbol = Symbol.for("pi.rostrix.runtime");
  const currentRuntime = () => (globalThis as typeof globalThis & { [runtimeSymbol]?: { dispose?: () => Promise<void> } })[runtimeSymbol];

  try {
    const agentDir = join(root, "agent");
    const projectDir = join(root, "project");
    await mkdir(join(agentDir, "gear"), { recursive: true });
    await mkdir(join(projectDir, ".pi", "rostrix"), { recursive: true });

    await writeFile(join(projectDir, ".pi", "rostrix", "sec-reviewer.json"), JSON.stringify({
      id: "custom:sec-reviewer",
      label: "Security Reviewer",
      description: "Project-scoped security reviewer",
      model: { preferred: "anthropic/claude-opus-4" },
      tools: { allow: ["read", "grep", "find"] },
    }), "utf8");
    await writeFile(join(projectDir, ".pi", "rostrix", "extra-helper.json"), JSON.stringify({
      id: "custom:extra-helper",
      label: "Extra Helper",
      description: "Discovered agent outside teams config",
      tools: { allow: ["read"] },
    }), "utf8");
    await writeFile(join(agentDir, "gear", "config.json"), JSON.stringify({
      version: 1,
      filesystem: { rules: [] },
      sandbox: { enabled: false },
      teams: {
        audit: {
          members: {
            sec: { agent: "custom:sec-reviewer", role: "reviewer" },
          },
        },
        "other-project": {
          members: {
            ghost: { agent: "custom:other-project-only", role: "worker" },
          },
        },
      },
    }), "utf8");

    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.PI_GEAR_CHILD;
    process.chdir(projectDir);
    await currentRuntime()?.dispose?.();

    const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
    const loaderUrl = new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
    const { loadExtensions } = await import(loaderUrl.href);
    const loaded = await loadExtensions([entry], projectDir);

    assert.deepEqual(loaded.errors, []);
    const ext = loaded.extensions[0]!;
    assert.equal(ext.commands.has("gear:agent-model"), true);
    assert.equal(ext.commands.has("gear:subagent-model"), false);

    const teamTool = ext.tools.get("team")!.definition;
    const before = await teamTool.execute("c1", { action: "status" }, new AbortController().signal, () => {}, {} as any);
    const beforeSnapshot = JSON.parse((before.content[0] as { text: string }).text);
    assert.equal(beforeSnapshot.teamId, "default");

    // Inactive team referencing a missing agent fails cleanly on reset without losing active run.
    await assert.rejects(
      () => teamTool.execute("c2", { action: "reset", team: "other-project" }, new AbortController().signal, () => {}, {} as any),
      /custom:other-project-only/,
    );

    // Valid discovered project agent team activates via reset.
    const switched = await teamTool.execute("c3", { action: "reset", team: "audit", goal: "Security pass" }, new AbortController().signal, () => {}, {} as any);
    const auditSnapshot = JSON.parse((switched.content[0] as { text: string }).text);
    assert.equal(auditSnapshot.teamId, "audit");
    assert.deepEqual(auditSnapshot.roster, [{ alias: "sec", role: "reviewer", agentId: "custom:sec-reviewer" }]);

    // Run /gear:doctor via registered command and verify active/inactive/unassigned/missing statuses.
    const sentMessages: Array<{ customType?: string; content?: string }> = [];
    loaded.runtime.sendMessage = (message: { customType?: string; content?: string }) => {
      sentMessages.push(message);
    };
    loaded.runtime.getActiveTools = () => ["team"];
    const doctorCmd = ext.commands.get("gear:doctor")!;
    await doctorCmd.handler("", {
      cwd: projectDir,
      model: { provider: "openai", id: "gpt-5" },
      thinkingLevel: "low",
      modelRegistry: { getAvailable: () => [{ provider: "anthropic", id: "claude-opus-4" }, { provider: "openai", id: "gpt-5" }] },
    } as any);
    const doctorText = sentMessages.find((m) => m.customType === "gear:doctor")?.content ?? "";
    assert.match(doctorText, /- custom:sec-reviewer: enabled · definition override · \(anthropic\) claude-opus-4 • low/);
    assert.match(doctorText, /- gear:worker: inactive · main inherit/);
    assert.match(doctorText, /- custom:extra-helper: disabled · main inherit/);
    assert.match(doctorText, /- custom:other-project-only: inactive · main inherit · \(openai\) gpt-5 • low · missing agent/);

    for (const handler of ext.handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown", reason: "quit" });
    }
  } finally {
    process.chdir(prevCwd);
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevChild === undefined) delete process.env.PI_GEAR_CHILD;
    else process.env.PI_GEAR_CHILD = prevChild;
    await currentRuntime()?.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});
