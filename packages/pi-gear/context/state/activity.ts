import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { BoardPost, TeamRun } from "pi-rostrix";
import type { FilesystemAccessService } from "../../execution/filesystem/guard.ts";
import type { PlanStep, TaskState } from "./types.ts";

const ENTRY = "pi-gear.plan-activity";
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const id = text(128);
const files = Type.Array(text(500), { minItems: 1, maxItems: 32 });
const result = Type.Union([Type.Literal("passed"), Type.Literal("failed"), Type.Literal("partial")]);
const postFields = { ref: id, runId: id, sequence: Type.Integer({ minimum: 1 }), summary: text(500), replyTo: Type.Optional(Type.Integer({ minimum: 1 })), handoff: Type.Optional(Type.Literal(true)) };
const entry = Type.Union([
  Type.Object({ ...postFields, members: Type.Array(id), author: Type.Optional(id), replaces: Type.Optional(text(512)) }),
  Type.Object({ ...postFields, author: id }),
  Type.Object({ ref: id, files, fingerprint: id, acceptance: id, check: text(500), result, summary: text(500) }),
]);
type Activity = Static<typeof entry>;
type Assignment = Extract<Activity, { members: string[] }>;
type Receipt = Extract<Activity, { fingerprint: string }>;
type PlanContext = Pick<ExtensionContext, "cwd" | "sessionManager">;
export interface PlanFollowUp {
  readonly step: number;
  readonly label: "Needs reassignment" | "Needs re-verification" | "Review missing handoff" | "Resolve reported check";
  readonly detail: string;
  readonly assignment?: string;
}

export interface PlanProgress {
  readonly notes: Record<number, string[]>;
  readonly followUps: PlanFollowUp[];
}

type TurnStatus = "running" | "success" | "error" | "aborted";
type Capture = Pick<Receipt, "ref" | "files" | "fingerprint" | "acceptance" | "check">;

const checkParams = Type.Object({
  action: Type.Union([Type.Literal("begin"), Type.Literal("record")]),
  step: Type.Optional(id),
  files: Type.Optional(files),
  check: Type.Optional(text(500)),
  captureId: Type.Optional(id),
  result: Type.Optional(result),
  summary: Type.Optional(text(500)),
}, { additionalProperties: false });

function assignmentRef(post: Assignment, member: string): string {
  return `${post.runId}/${post.sequence}/${member}`;
}

function delivery(records: readonly Activity[], assignment: Assignment, member: string) {
  return records.find(record => "runId" in record && record.handoff && record.ref === assignment.ref
    && record.runId === assignment.runId && record.replyTo === assignment.sequence && record.author === member);
}

export function planStepRef(state: TaskState, step: PlanStep): string | undefined {
  return state.planId && `${state.planId}/${step.id}`;
}

function acceptance(step: PlanStep): string {
  return createHash("sha256").update(JSON.stringify([step.outcome, step.doneWhen])).digest("hex");
}

export function setupPlanActivity(pi: ExtensionAPI, getState: () => TaskState | undefined, filesystem: FilesystemAccessService) {
  let context: PlanContext | undefined;
  let selection = 0;
  const captures = new Map<string, Capture>();
  let currentRun: (() => TeamRun) | undefined;
  let turnStatus: ((sequence: number, member: string) => TurnStatus | undefined) | undefined;

  function selectContext(ctx: PlanContext) {
    context = ctx;
    selection++;
    captures.clear();
  }
  pi.on("session_start", (_event, ctx) => selectContext(ctx));
  pi.on("session_tree", (_event, ctx) => selectContext(ctx));

  function records(ctx: PlanContext | undefined): Activity[] {
    return ctx?.sessionManager.getBranch().flatMap(item =>
      item.type === "custom" && item.customType === ENTRY && Value.Check(entry, item.data) ? [item.data] : [],
    ) ?? [];
  }

  function getStep(ref: string): PlanStep {
    const state = getState();
    const step = state?.steps.find(candidate => planStepRef(state, candidate) === ref);
    if (!step) throw new Error("Unknown plan step. Use task_state show to get the current step reference.");
    return step;
  }

  async function fingerprint(ctx: PlanContext, paths: readonly string[]): Promise<string> {
    const hash = createHash("sha256");
    const access = filesystem.forWorkspace(ctx.cwd);
    for (const path of paths) {
      if (isAbsolute(path) || path.includes("\0")) throw new Error("Use workspace-relative verification file paths.");
      const absolute = resolve(ctx.cwd, path);
      const local = relative(ctx.cwd, absolute);
      if (!local || local === ".." || local.startsWith(`..${sep}`)) throw new Error("Verification files must be inside the workspace.");
      const target = await access.authorize(absolute, "read");
      if (!target.withinWorkspace || target.decision !== "allow") throw new Error(`Verification file is not readable: ${path}`);
      const file = await open(target.canonicalPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const before = await file.stat();
        if (!before.isFile() || before.size > 4 * 1024 * 1024) throw new Error(`Expected a regular file of at most 4 MiB: ${path}`);
        const buffer = Buffer.alloc(before.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        const after = await file.stat();
        if (offset !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.size !== after.size) {
          throw new Error(`Verification file changed while being read: ${path}`);
        }
        hash.update(JSON.stringify([path, createHash("sha256").update(buffer.subarray(0, offset)).digest("hex")]));
      } finally {
        await file.close();
      }
    }
    return hash.digest("hex");
  }

  pi.registerTool({
    name: "plan_check",
    label: "Plan Verification",
    exposure: "model-only",
    parameters: checkParams,
    executionMode: "sequential",
    description: "Bind a reported test or review to selected workspace files. Before the check, call begin with step, files (workspace-relative files, including test inputs), and check (the command or review method). Run the check, then call record with captureId, result, and a short summary. The tool compares file contents before and after. It does not execute or independently attest the check. Use task_state to decide completion.",
    async execute(_id, params, _signal, _update, ctx) {
      if (params.action === "begin") {
        const { step, files: paths, check } = params;
        if (!step || !paths?.length || !check?.trim()) throw new Error("begin requires step, files, and check.");
        const criterion = acceptance(getStep(step));
        const selected = [...new Set(paths)].sort();
        const branch = selection;
        const digest = await fingerprint(ctx, selected);
        if (branch !== selection || acceptance(getStep(step)) !== criterion) throw new Error("Plan changed while capturing verification files.");
        for (const [key, capture] of captures) if (capture.ref === step) captures.delete(key);
        const captureId = randomUUID();
        captures.set(captureId, { ref: step, files: selected, fingerprint: digest, acceptance: criterion, check });
        return { content: [{ type: "text", text: `Capture ${captureId}. Run the check, then record the result.` }], details: { captureId } };
      }

      const { captureId, result: outcome, summary } = params;
      const capture = captureId && captures.get(captureId);
      if (!captureId || !capture || !outcome || !summary?.trim()) throw new Error("record requires a live captureId, result, and summary.");
      if (acceptance(getStep(capture.ref)) !== capture.acceptance ||
          await fingerprint(ctx, capture.files) !== capture.fingerprint ||
          captures.get(captureId) !== capture || acceptance(getStep(capture.ref)) !== capture.acceptance) {
        captures.delete(captureId);
        throw new Error("Verification inputs changed. Capture them again and rerun the check.");
      }
      captures.delete(captureId);
      pi.appendEntry(ENTRY, { ...capture, result: outcome, summary } satisfies Receipt);
      return { content: [{ type: "text", text: `Recorded ${outcome} for ${capture.ref}.` }], details: { ref: capture.ref, result: outcome } };
    },
  });

  function isLive(run: TeamRun | undefined, assignment: Assignment, member: string): boolean {
    return run?.id === assignment.runId && run.getPost(assignment.sequence)?.contextRef === assignment.ref
      && run.memberState(member) !== "retired";
  }

  async function describe(state: TaskState | undefined, ctx: PlanContext): Promise<PlanProgress> {
    const notes: Record<number, string[]> = {};
    const followUps: PlanFollowUp[] = [];
    if (!state?.planId) return { notes, followUps };

    const all = records(ctx);
    const run = currentRun?.();
    const openRun = run?.snapshot().status === "open" ? run : undefined;
    const digests = new Map<string, string | undefined>();
    for (const step of state.steps) {
      const ref = planStepRef(state, step);
      const activity = all.filter(record => record.ref === ref).reverse();
      const assignments: Array<{ member: string; post: Assignment }> = [];
      const receipts = new Map<string, Receipt>();
      const replacements = new Set<string>();
      for (const record of activity) {
        if ("members" in record) {
          if (record.replaces) replacements.add(record.replaces);
          for (const member of record.members) assignments.push({ member, post: record });
        } else if ("fingerprint" in record && !receipts.has(record.check)) {
          receipts.set(record.check, record);
        }
      }
      const lines: string[] = [];
      const action = (label: PlanFollowUp["label"], detail: string, assignment?: string) => {
        followUps.push({ step: step.id, label, detail, ...(assignment ? { assignment } : {}) });
        lines.push(`${label} · ${detail}`);
      };
      for (const { member, post: assignment } of assignments) {
        const key = assignmentRef(assignment, member);
        if (replacements.has(key)) continue;
        const reply = delivery(activity, assignment, member);
        const live = isLive(openRun, assignment, member);
        const status = live ? turnStatus?.(assignment.sequence, member) : undefined;
        const detail = `${member} · ${assignment.summary}`;

        if (reply) {
          lines.push(`Delivered by ${member} · ${reply.summary}`);
        } else if (step.status === "done") {
          lines.push(`Last assigned to ${detail}`);
        } else if (!live || status === "error" || status === "aborted") {
          action("Needs reassignment", detail, key);
        } else if (status === "success") {
          action("Review missing handoff", detail);
        } else {
          lines.push(`${status === "running" ? "Running" : "Queued"} · ${detail} · board #${assignment.sequence}`);
        }
      }

      const update = activity.find(record => "author" in record && record.author && !record.handoff);
      if (update && "author" in update && !("members" in update)) lines.push(`${update.author} reported ${update.summary}`);
      if (receipts.size === 0 && assignments.length) lines.push("Verification pending");
      let detailed = 0;
      for (const receipt of receipts.values()) {
        const key = JSON.stringify(receipt.files);
        const sameCriterion = receipt.acceptance === acceptance(step);
        if (sameCriterion && !digests.has(key)) digests.set(key, await fingerprint(ctx, receipt.files).catch(() => undefined));
        const current = sameCriterion && digests.get(key) === receipt.fingerprint;
        const report = `${receipt.check} · ${receipt.result} · ${receipt.summary}`;
        if (!current) action("Needs re-verification", report);
        else if (receipt.result !== "passed") action("Resolve reported check", report);
        if (detailed++ < 6) {
          lines.push(`Reported ${receipt.result} · ${receipt.check} · ${receipt.summary}`);
          if (current) lines.push(`Tracked files match verification · ${receipt.files.join(", ")}`);
        }
      }
      if (receipts.size > 6) lines.push(`${receipts.size - 6} older check details omitted`);
      if (lines.length) notes[step.id] = lines;
    }
    return { notes, followUps };
  }

  return {
    pruneCaptures() {
      const state = getState();
      for (const [key, capture] of captures) {
        if (!state?.steps.some(step => planStepRef(state, step) === capture.ref)) captures.delete(key);
      }
    },
    setRun(getRun: () => TeamRun, getTurnStatus: NonNullable<typeof turnStatus>) {
      currentRun = getRun;
      turnStatus = getTurnStatus;
    },
    validateRef(ref: string, run: TeamRun, member: string, parent: BoardPost | undefined) {
      getStep(ref);
      if (member !== "coordinator" && (!parent || !parent.assign.includes(member))) {
        throw new Error("Reply to your linked assignment when posting a plan update.");
      }
      if (parent && !records(context).some(record =>
        "runId" in record && record.runId === run.id && record.sequence === parent.sequence && record.ref === ref,
      )) throw new Error("The linked parent post is outside the current plan branch.");
    },
    replacementStep(key: string): string {
      const branch = records(context);
      if (branch.some(record => "members" in record && record.replaces === key)) {
        throw new Error("That assignment has already been replaced.");
      }
      for (const record of branch) {
        if (!("members" in record)) continue;
        const member = record.members.find(candidate => assignmentRef(record, candidate) === key);
        if (!member) continue;
        const step = getStep(record.ref);
        const run = currentRun?.();
        const live = run?.snapshot().status === "open" && isLive(run, record, member);
        const status = live ? turnStatus?.(record.sequence, member) : undefined;
        if (step.status === "done" || delivery(branch, record, member)
          || (live && status !== "error" && status !== "aborted")) {
          throw new Error("Only an outstanding assignment that needs reassignment can be replaced.");
        }
        return record.ref;
      }
      throw new Error("Unknown assignment. Use task_state show to get the reassignment reference.");
    },
    recordPost(run: TeamRun, post: BoardPost, replaces?: string) {
      if (!post.contextRef || !context) return;
      const members = post.assign.filter(member => member !== "coordinator");
      const completedWork = post.report === "completed" && post.workItemId !== undefined
        && post.replyTo !== undefined && run.getPost(post.replyTo)?.workItemId === post.workItemId;
      const activity = {
        ref: post.contextRef, runId: run.id, sequence: post.sequence, summary: post.summary, author: post.author,
        ...(members.length ? { members, ...(replaces ? { replaces } : {}) } : {}),
        ...(post.replyTo === undefined ? {} : { replyTo: post.replyTo }),
        ...(post.assign.length || completedWork ? { handoff: true as const } : {}),
      } satisfies Activity;
      pi.appendEntry(ENTRY, activity);
    },
    hasActivity(state: TaskState, ctx: PlanContext) {
      return state.planId !== undefined && records(ctx).some(record => record.ref.startsWith(`${state.planId}/`));
    },
    describe,
    async followUps(ctx: PlanContext) {
      return (await describe(getState(), ctx)).followUps;
    },
  };
}

export type PlanActivity = ReturnType<typeof setupPlanActivity>;
