import { formatPlanFollowUps } from "./report.ts";
import type {
  AgentToolResult,
  MessageRenderOptions,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text, wrapTextWithAnsi, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { BoardPost, WorkflowAdvanceResult, WorkflowSnapshot } from "pi-rostrix";
import type { MemberTurnSnapshot, SessionSwarm, SwarmStatusSnapshot } from "../../team/swarm.ts";
import { padOutput } from "../tools/padding.ts";
import { expandedActivity } from "./activity.ts";
import {
  collapsed,
  expandedDetails,
  formatUsage,
  STATUS_ICON,
  type Theme,
} from "./format.ts";
import { Spinner, spinnerFrameAt } from "./spinner.ts";
import { parseTeammateRole } from "../../team/workflows.ts";
import {
  handleTreeMouseEvent,
  renderTeamActivityTree,
  sharedBranchExpansion,
  type BranchHitRegion,
  type TeamBranchNode,
} from "./tree.ts";
import type { TaskViewSnapshot } from "./types.ts";

type ToolRenderContext = {
  invalidate?: () => void;
  args?: Record<string, unknown>;
  lastComponent?: unknown;
  isError?: boolean;
};

type SwarmTurnSource = Pick<SessionSwarm, "getTurnForPost" | "subscribeTurns" | "currentRun"> & {
  resolveMember?: SessionSwarm["resolveMember"];
};

type TurnCard = Pick<MemberTurnSnapshot, "member" | "role" | "task" | "requestDetail"> & {
  readonly run?: TaskViewSnapshot;
};

const MEMBER_ICON = {
  active: "●",
  waiting: "○",
  retired: "×",
} as const;

const WORKFLOW_STAGE_ICON = {
  completed: "✓",
  active: "●",
  skipped: "–",
  pending: "○",
} as const;

function oneLine(text: string, max = 100): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function firstText(result: AgentToolResult<unknown>, fallback: string): string {
  const entry = result.content.find((part) => part.type === "text");
  return entry && "text" in entry && typeof entry.text === "string" && entry.text.trim()
    ? entry.text
    : fallback;
}

function shortRef(ref: string): string {
  return ref.length > 12 ? `${ref.slice(0, 8)}…` : ref;
}

function indentBlock(text: string, theme: Theme, color: "muted" | "text" | "toolOutput" = "text"): string {
  return text
    .split("\n")
    .map((line) => `  ${theme.fg(color, line)}`)
    .join("\n");
}

function renderWrappedText(text: string, width: number, indentSecondary = false): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  if (!indentSecondary) return wrapTextWithAnsi(text, safeWidth);
  const indent = " ".repeat(Math.min(2, Math.max(0, safeWidth - 1)));
  return text.split("\n").flatMap((line, index) =>
    index === 0
      ? wrapTextWithAnsi(line, safeWidth)
      : wrapTextWithAnsi(line.replace(/\t/g, "   "), Math.max(1, safeWidth - indent.length)).map((part) => indent + part),
  );
}

export function emptyRenderCall(): Component {
  return {
    render: () => [],
    invalidate: () => {},
  };
}

function formatTurnCardLines(
  turn: TurnCard,
  expanded: boolean,
  theme: Theme,
  width: number,
  icon: string,
  now: number,
  showActivity = false,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const metadata = { id: turn.member, label: turn.role };
  const head = collapsed(
    turn.run,
    metadata,
    theme,
    icon,
    now,
    expanded ? undefined : turn.task,
    showActivity,
  );
  if (!expanded) {
    return renderWrappedText(head, safeWidth);
  }

  const requestText = turn.requestDetail ?? turn.task;
  const body = head
    + (requestText ? `\n${requestText.split("\n").map((line) => theme.fg("muted", line)).join("\n")}` : "")
    + expandedActivity(turn.run, theme, Math.max(1, safeWidth - 2))
    + expandedDetails(turn.run, theme, Math.max(1, safeWidth - 2));
  return renderWrappedText(body, safeWidth, true);
}

/**
 * Zero-height widget that drives TUI redraws while peer-to-peer teammate turns
 * (emitted as gear:member_turn messages) are running in the conversation stream.
 */
export class PeerTurnRedrawDriver implements Component {
  private readonly tui: TUI;
  private readonly swarm: Pick<SessionSwarm, "hasRunningPeerTurns" | "subscribeTurns">;
  private readonly spinner: Spinner;
  private readonly unsubscribe: () => void;

  constructor(swarm: Pick<SessionSwarm, "hasRunningPeerTurns" | "subscribeTurns">, tui: TUI) {
    this.tui = tui;
    this.swarm = swarm;
    this.spinner = new Spinner(() => this.tui.requestRender());
    this.unsubscribe = swarm.subscribeTurns(() => {
      this.syncSpinner();
      this.tui.requestRender();
    });
    this.syncSpinner();
  }

  render(): string[] {
    return [];
  }

  invalidate(): void {}

  dispose(): void {
    this.unsubscribe();
    this.spinner.dispose();
  }

  private syncSpinner(): void {
    if (this.swarm.hasRunningPeerTurns()) {
      this.spinner.start();
    } else {
      this.spinner.stop();
    }
  }
}

export interface BoardHistoryLookup {
  getTurnForPost(post: BoardPost, member: string): MemberTurnSnapshot | undefined;
}

export class BoardAssignResultComponent implements Component {
  private readonly invalidateView: () => void;
  private readonly swarm: SwarmTurnSource;
  private readonly history: BoardHistoryLookup | undefined;
  private readonly spinner: Spinner;
  private readonly cards = new Map<string, TeamBranchNode>();
  private hitMap: BranchHitRegion[] = [];
  private branches: TeamBranchNode[] = [];
  private unsubscribe: (() => void) | undefined;
  private post!: BoardPost;
  private teammates: readonly string[] = [];
  private options: ToolRenderResultOptions = { expanded: false, isPartial: false };
  private theme!: Theme;

  constructor(invalidateView: () => void, swarm: SwarmTurnSource, history?: BoardHistoryLookup) {
    this.invalidateView = invalidateView;
    this.swarm = swarm;
    this.history = history;
    this.spinner = new Spinner(() => this.invalidateView());
  }

  update(post: BoardPost, teammates: readonly string[], options: ToolRenderResultOptions, theme: Theme): void {
    if (this.post !== post) this.cards.clear();
    this.post = post;
    this.teammates = teammates;
    this.options = options;
    this.theme = theme;
    this.refresh();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    if (this.cards.size === 0) {
      return renderWrappedText(formatBoardPostHeader(this.post, this.post.assign, this.post.summary, this.theme), safeWidth);
    }

    this.branches = [...this.cards.values()];
    const rendered = renderTeamActivityTree({
      title: this.post.summary,
      branches: this.branches,
      theme: this.theme,
      width: safeWidth,
      spinnerFrame: this.spinner.frame,
      now: Date.now(),
      globalExpanded: this.options.expanded,
      expansionStore: sharedBranchExpansion,
      showHeader: this.branches.length > 1,
      headerLabel: `Board #${this.post.sequence}`,
    });
    this.hitMap = rendered.hitMap;
    return rendered.lines;
  }

  handleMouse(event: TuiMouseEvent): ReturnType<NonNullable<Component["handleMouse"]>> {
    return handleTreeMouseEvent(
      event,
      this.hitMap,
      this.branches,
      this.options.expanded,
      sharedBranchExpansion,
      () => this.invalidateView(),
    );
  }

  invalidate(): void {}

  dispose(): void {
    this.releaseSubscription();
    this.spinner.dispose();
  }

  private refresh(): void {
    const run = this.swarm.currentRun();
    const { sequence } = this.post;
    const runSnapshot = run.snapshot();
    // The live tool result and board hold the same post object. Sequence and time can both repeat after reset.
    const postInCurrentRun = Number.isSafeInteger(sequence)
      && sequence >= 1
      && Number.isSafeInteger(sequence + 1)
      && run.listPosts({ before: sequence + 1, limit: 1 })[0] === this.post;
    const open = postInCurrentRun && runSnapshot.status === "open";
    let anyActive = false;

    for (const member of this.teammates) {
      const live = postInCurrentRun ? this.swarm.getTurnForPost(sequence, member) : undefined;
      const cached = this.cards.get(member);
      const retired = postInCurrentRun && run.memberState(member) === "retired";

      if (live && (live.run.status !== "running" || (open && !retired))) {
        this.cards.set(member, {
          branchKey: live.turnId,
          turnId: live.turnId,
          member: live.member,
          role: live.role,
          task: live.task,
          ...(live.requestDetail ? { requestDetail: live.requestDetail } : {}),
          run: live.run,
          retired,
        });
        if (live.run.status === "running") {
          anyActive = true;
        }
        continue;
      }

      if (cached?.run && cached.run.status !== "running") {
        this.cards.set(member, cached);
        continue;
      }

      if (!postInCurrentRun) {
        const historical = this.history?.getTurnForPost(this.post, member);
        if (historical) {
          const degraded = historical.run.status === "running";
          this.cards.set(member, {
            branchKey: historical.turnId,
            turnId: historical.turnId,
            member: historical.member,
            role: historical.role,
            task: historical.task,
            ...(historical.requestDetail ? { requestDetail: historical.requestDetail } : {}),
            run: degraded
              ? {
                  ...historical.run,
                  status: "unknown",
                  finishedAt: historical.run.finishedAt ?? historical.run.lastActivityAt ?? historical.run.startedAt,
                }
              : historical.run,
          });
          continue;
        }
      }

      if (open && !retired && postInCurrentRun) {
        this.cards.set(member, {
          branchKey: `${runSnapshot.id}:${sequence}:${member}`,
          member,
          role: this.swarm.resolveMember?.(member)?.role ?? parseTeammateRole(member) ?? "worker",
          task: this.post.summary,
          queued: true,
        });
        anyActive = true;
        continue;
      }

      const finishedAt = Date.now();
      const baseNode = cached ?? (postInCurrentRun
        ? {
            branchKey: `${runSnapshot.id}:${sequence}:${member}`,
            member,
            role: this.swarm.resolveMember?.(member)?.role ?? parseTeammateRole(member) ?? "worker",
            task: this.post.summary,
          }
        : undefined);
      if (!baseNode) continue;

      this.cards.set(member, {
        ...baseNode,
        queued: false,
        retired,
        run: {
          ...(baseNode.run ?? { startedAt: finishedAt, activities: [] }),
          status: retired ? "aborted" : "unknown",
          finishedAt,
        },
      });
    }

    if (anyActive) {
      if (!this.unsubscribe) {
        this.unsubscribe = this.swarm.subscribeTurns(() => {
          this.refresh();
          this.invalidateView();
        });
      }
      this.spinner.start();
    } else {
      this.releaseSubscription();
      this.spinner.stop();
    }
  }

  private releaseSubscription(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }
}

export interface MemberTurnLookup {
  getTurn(turnId: string): MemberTurnSnapshot | undefined;
  getHistoricalTurn?(turnId: string): MemberTurnSnapshot | undefined;
}

export function renderMemberTurnMessage(
  message: { readonly details?: MemberTurnSnapshot; readonly content?: unknown },
  options: MessageRenderOptions,
  theme: Theme,
  swarm?: MemberTurnLookup,
  onToggle?: () => void,
): Component | undefined {
  const details = message.details;
  if (!details) return undefined;

  let hitMap: BranchHitRegion[] = [];
  let branches: TeamBranchNode[] = [];

  const component: Component = {
    render(width: number) {
      const live = swarm?.getTurn(details.turnId);
      const historical = live ? undefined : swarm?.getHistoricalTurn?.(details.turnId);
      const turn = live ?? historical ?? details;
      const isRunning = turn.run.status === "running";
      const isLiveRunning = isRunning && live !== undefined;
      const isHistoricalUnknown = isRunning && live === undefined;
      const effectiveRun: TaskViewSnapshot = isHistoricalUnknown
        ? { ...turn.run, status: "unknown" }
        : turn.run;
      const now = isLiveRunning ? Date.now() : (turn.run.finishedAt ?? turn.run.startedAt);
      branches = [{
        branchKey: turn.turnId,
        turnId: turn.turnId,
        member: turn.member,
        role: turn.role,
        task: turn.task,
        ...(turn.requestDetail ? { requestDetail: turn.requestDetail } : {}),
        run: effectiveRun,
      }];
      const rendered = renderTeamActivityTree({
        title: turn.task,
        branches,
        theme,
        width,
        spinnerFrame: spinnerFrameAt(),
        now,
        globalExpanded: options.expanded,
        expansionStore: sharedBranchExpansion,
        showHeader: false,
      });
      hitMap = rendered.hitMap;
      return rendered.lines;
    },
    handleMouse(event: TuiMouseEvent): ReturnType<NonNullable<Component["handleMouse"]>> {
      return handleTreeMouseEvent(
        event,
        hitMap,
        branches,
        options.expanded,
        sharedBranchExpansion,
        () => onToggle?.(),
      );
    },
    invalidate() {},
  };
  return padOutput(component);
}

function formatWorkflowChain(workflow: WorkflowSnapshot, theme: Theme): string {
  return workflow.stages
    .map((stage) => {
      const icon = WORKFLOW_STAGE_ICON[stage.status];
      const text = `${stage.label} ${icon}`;
      return stage.status === "completed"
        ? theme.fg("success", text)
        : stage.status === "active"
          ? theme.fg("accent", text)
          : theme.fg("muted", text);
    })
    .join(theme.fg("dim", " → "));
}

function formatTeamSnapshotExpanded(snapshot: SwarmStatusSnapshot, theme: Theme): string {
  const lines: string[] = [];
  if (snapshot.teamId && snapshot.teamId !== "default") {
    lines.push(`${theme.fg("muted", "Team")} ${theme.bold(theme.fg("text", snapshot.teamId))}`);
  }
  if (snapshot.workflow) {
    lines.push(`${theme.fg("muted", "Workflow")} ${theme.bold(theme.fg("text", snapshot.workflow.workflowId))} ${theme.fg("muted", `— ${snapshot.workflow.goal}`)}`);
    lines.push(`  ${formatWorkflowChain(snapshot.workflow, theme)}`);
  } else {
    lines.push(`${theme.fg("muted", "Goal")} ${theme.fg("text", snapshot.goal)}`);
  }

  lines.push(theme.fg("muted", "Members"));
  for (const member of snapshot.members) {
    const iconColor = member.status === "active" ? "accent" : member.status === "retired" ? "dim" : "muted";
    const usage = formatUsage(member.usage);
    const agentSuffix = member.agentId && member.agentId !== `gear:${member.role}` ? theme.fg("dim", ` [${member.agentId}]`) : "";
    const usageSuffix = usage ? theme.fg("muted", ` · ${usage}`) : "";
    const queued = member.queued ? theme.fg("muted", ` · ${member.queued} queued`) : "";
    lines.push(`  ${theme.fg(iconColor, MEMBER_ICON[member.status])} ${theme.fg("text", member.id)}${agentSuffix} ${theme.fg("muted", member.status)}${queued}${usageSuffix}`);
  }

  if (snapshot.work && snapshot.work.length > 0) {
    lines.push(theme.fg("muted", "Work"));
    for (const item of snapshot.work) {
      const owner = item.assignee ? theme.fg("muted", ` (${item.assignee})`) : "";
      const outcome = item.status === "completed"
        ? theme.fg("dim", ` [${shortRef(item.resultRef)}]`)
        : item.status === "blocked"
          ? theme.fg("error", ` — ${oneLine(item.reason, 60)}`)
          : "";
      lines.push(`  ${theme.fg("dim", `[${item.status}]`)} ${theme.fg("text", oneLine(item.title, 70))}${owner}${outcome}`);
    }
  }

  const followUps = formatPlanFollowUps(snapshot);
  if (followUps.length) lines.push(theme.fg("muted", "Plan follow-ups"), ...followUps.map(line => `  ${oneLine(line, 160)}`));

  if (snapshot.recentPosts.length > 0) {
    lines.push(theme.fg("muted", "Recent posts"));
    for (const post of snapshot.recentPosts) {
      const targets = post.assign.length > 0 ? theme.fg("accent", ` → ${post.assign.join(", ")}`) : "";
      const refTag = post.detailRef ? theme.fg("dim", ` [${shortRef(post.detailRef)}]`) : "";
      const step = post.contextRef ? theme.fg("dim", ` · plan step ${oneLine(post.contextRef.split("/").at(-1) ?? "", 20)}`) : "";
      lines.push(`  ${theme.fg("dim", `#${post.sequence}`)} ${theme.fg("text", post.author)}${targets} ${theme.fg("muted", `· ${oneLine(post.summary, 80)}`)}${step}${refTag}`);
    }
  }

  return lines.join("\n");
}

export function renderTeamReportMessage(
  message: { readonly details?: SwarmStatusSnapshot; readonly content?: unknown },
  _options: MessageRenderOptions,
  theme: Theme,
): Component {
  const text = message.details
    ? formatTeamSnapshotExpanded(message.details, theme)
    : typeof message.content === "string"
      ? theme.fg("text", message.content)
      : "";
  return padOutput(new Text(text, 0, 0));
}

function formatBoardPostHeader(post: BoardPost | undefined, assign: readonly string[], summary: string, theme: Theme): string {
  const seq = post ? `#${post.sequence}` : "";
  const targetStr = assign.length > 0 ? ` ${theme.fg("accent", `→ ${assign.join(", ")}`)}` : "";
  return `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", `Board ${seq}`.trim()))}${targetStr}${summary ? theme.fg("muted", ` · ${oneLine(summary, 90)}`) : ""}`;
}

export function renderBoardPostResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: ToolRenderContext,
  swarm?: SwarmTurnSource,
  history?: BoardHistoryLookup,
): Component {
  if (context.isError) {
    const err = oneLine(firstText(result, "Board post failed"));
    return padOutput(new Text(`${theme.fg("error", "✗")} ${theme.bold(theme.fg("toolTitle", "Board"))} ${theme.fg("error", err)}`, 0, 0));
  }

  const post = result.details && typeof result.details === "object" && "sequence" in result.details
    ? (result.details as BoardPost)
    : undefined;
  const assign = post?.assign ?? (Array.isArray(context.args?.assign) ? context.args.assign.map(String) : []);
  const teammates = assign.filter((member) => member !== "coordinator");
  if (post && swarm && teammates.length > 0) {
    const component = context.lastComponent instanceof BoardAssignResultComponent
      ? context.lastComponent
      : new BoardAssignResultComponent(() => context.invalidate?.(), swarm, history);
    component.update(post, teammates, options, theme);
    return padOutput(component);
  }

  const summary = post?.summary ?? (typeof context.args?.summary === "string" ? context.args.summary : "");
  const header = formatBoardPostHeader(post, assign, summary, theme);

  if (!options.expanded) {
    return padOutput(new Text(header, 0, 0));
  }

  const lines = [header];
  const detail = typeof context.args?.detail === "string" ? context.args.detail.trim() : "";
  if (detail) lines.push(indentBlock(detail, theme, "toolOutput"));
  const meta: string[] = [];
  if (post?.workItemId) meta.push(`work ${shortRef(post.workItemId)}`);
  if (post?.report) meta.push(`report ${post.report}`);
  if (post?.replyTo !== undefined) meta.push(`replyTo #${post.replyTo}`);
  if (post?.detailRef) meta.push(`ref ${post.detailRef}`);
  if (post?.refs && post.refs.length > 0) meta.push(`refs: ${post.refs.join(", ")}`);
  if (meta.length > 0) lines.push(`  ${theme.fg("dim", meta.join(" · "))}`);

  return padOutput(new Text(lines.join("\n"), 0, 0));
}

export function renderBoardListResult(
  result: AgentToolResult<readonly BoardPost[]>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: ToolRenderContext,
): Component {
  if (context.isError) {
    const err = oneLine(firstText(result, "Board list failed"));
    return padOutput(new Text(`${theme.fg("error", "✗")} ${theme.bold(theme.fg("toolTitle", "Board list"))} ${theme.fg("error", err)}`, 0, 0));
  }

  const posts = Array.isArray(result.details) ? result.details : [];
  const countLabel = posts.length === 0 ? "empty" : `${posts.length} ${posts.length === 1 ? "post" : "posts"}`;
  const header = `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", "Board list"))} ${theme.fg("muted", `· ${countLabel}`)}`;

  if (!options.expanded || posts.length === 0) {
    return padOutput(new Text(header, 0, 0));
  }

  const lines = [header];
  for (const post of posts) {
    const targets = post.assign.length > 0 ? theme.fg("accent", ` → ${post.assign.join(", ")}`) : "";
    const refTag = post.detailRef ? theme.fg("dim", ` [${shortRef(post.detailRef)}]`) : "";
    lines.push(`  ${theme.fg("dim", `#${post.sequence}`)} ${theme.fg("text", post.author)}${targets} ${theme.fg("muted", `· ${oneLine(post.summary, 80)}`)}${refTag}`);
  }
  return padOutput(new Text(lines.join("\n"), 0, 0));
}

export function renderBoardReadResult(
  result: AgentToolResult<{ ref: string }>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: ToolRenderContext,
): Component {
  if (context.isError) {
    const err = oneLine(firstText(result, "Board read failed"));
    return padOutput(new Text(`${theme.fg("error", "✗")} ${theme.bold(theme.fg("toolTitle", "Board read"))} ${theme.fg("error", err)}`, 0, 0));
  }

  const text = firstText(result, "");
  const ref = result.details?.ref ?? (typeof context.args?.ref === "string" ? context.args.ref : "");
  const header = `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", "Board read"))} ${theme.fg("muted", `· ${shortRef(ref)} (${text.length} chars)`)}`;

  if (!options.expanded || !text) {
    return padOutput(new Text(header, 0, 0));
  }

  return padOutput(new Text(`${header}\n${indentBlock(text, theme, "toolOutput")}`, 0, 0));
}

export function renderTeamResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: ToolRenderContext,
): Component {
  const action = typeof context.args?.action === "string" ? context.args.action : "status";
  if (context.isError) {
    const err = oneLine(firstText(result, "Team action failed"));
    return padOutput(new Text(`${theme.fg("error", "✗")} ${theme.bold(theme.fg("toolTitle", `Team ${action}`))} ${theme.fg("error", err)}`, 0, 0));
  }

  const details = result.details;
  let header = `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", `Team ${action}`))}`;
  let snapshot: SwarmStatusSnapshot | undefined;

  if (action === "advance" && details && typeof details === "object" && "advanced" in details) {
    const adv = details as WorkflowAdvanceResult;
    if (adv.advanced) {
      const last = adv.snapshot.history[adv.snapshot.history.length - 1];
      const transition = last ? `${last.fromStage} → ${last.toStage ?? "completed"}` : (adv.snapshot.currentStage ?? "completed");
      header = `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", "Team workflow"))} ${theme.fg("muted", `· ${transition}`)}`;
    } else {
      header = `${theme.fg("error", "✗")} ${theme.bold(theme.fg("toolTitle", "Team workflow"))} ${theme.fg("error", `· blocked: ${oneLine(adv.reason, 80)}`)}`;
    }
    if (!options.expanded) return padOutput(new Text(header, 0, 0));
    const lines = [header, `  ${formatWorkflowChain(adv.snapshot, theme)}`];
    return padOutput(new Text(lines.join("\n"), 0, 0));
  }

  if (action === "start_workflow" && details && typeof details === "object" && "workflowId" in details) {
    const wf = details as WorkflowSnapshot;
    const stage = wf.status === "completed" ? "completed" : (wf.currentStage ?? "active");
    header = `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", "Team workflow"))} ${theme.fg("muted", `· ${wf.workflowId} (${stage}) · ${oneLine(wf.goal, 60)}`)}`;
    if (!options.expanded) return padOutput(new Text(header, 0, 0));
    return padOutput(new Text(`${header}\n  ${formatWorkflowChain(wf, theme)}`, 0, 0));
  }

  if (action === "retire" && details && typeof details === "object" && "retired" in details) {
    const retired = (details as { retired: readonly string[]; status?: SwarmStatusSnapshot }).retired;
    snapshot = (details as { status?: SwarmStatusSnapshot }).status;
    header = `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", "Team retire"))} ${theme.fg("muted", `· ${retired.join(", ")}`)}`;
  } else if (details && typeof details === "object" && "runId" in details) {
    snapshot = details as SwarmStatusSnapshot;
    if (action === "clear_workflow") {
      header = `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", "Team workflow"))} ${theme.fg("muted", "· cleared")}`;
    } else if (action === "reset") {
      header = `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", "Team reset"))} ${theme.fg("muted", `· ${oneLine(snapshot.goal, 70)}`)}`;
    } else {
      const teammates = snapshot.members.filter((m) => m.id !== "coordinator");
      const wfText = snapshot.workflow
        ? ` · ${snapshot.workflow.workflowId} (${snapshot.workflow.status === "completed" ? "done" : (snapshot.workflow.currentStage ?? "active")})`
        : "";
      header = `${theme.fg("success", "●")} ${theme.bold(theme.fg("toolTitle", "Team status"))} ${theme.fg("muted", `· ${teammates.length} ${teammates.length === 1 ? "teammate" : "teammates"}${wfText}`)}`;
    }
  }

  if (!options.expanded || !snapshot) {
    return padOutput(new Text(header, 0, 0));
  }

  return padOutput(new Text(`${header}\n${formatTeamSnapshotExpanded(snapshot, theme)}`, 0, 0));
}
