import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, truncateToWidth } from "@earendil-works/pi-tui";
import type {
  SubagentActivity,
  SubagentPresentation,
  WorkflowMemberStatus,
  WorkflowStageStatus,
} from "../../subagents/runtime/types.ts";
import type { TaskViewSnapshot } from "./types.ts";
import { readableProvider, usefulText } from "./text-policy.ts";

export type Theme = {
  fg(
    color:
      | "toolTitle"
      | "muted"
      | "error"
      | "thinkingText"
      | "toolOutput"
      | "text"
      | "accent"
      | "border"
      | "dim"
      | "warning"
      | "success",
    text: string,
  ): string;
  bold(text: string): string;
};
export type SubagentDisplayMetadata = { id: string; label: string; presentation?: SubagentPresentation };

const SUPPORTED_WORKFLOW_VERSION = 1;

export const STALLED_THRESHOLD_MS = 15_000;
export const STATUS_ICON = { running: "◌", success: "●", error: "✗", aborted: "✗", unknown: "?" } as const;

export function titleCase(value: string): string {
  return value.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function formatToolCount(tools: readonly Extract<SubagentActivity, { kind: "tool" }>[]): string {
  const completed = tools.filter((item) => item.status === "success").length;
  const failed = tools.filter((item) => item.status === "error").length;
  return failed > 0 ? `${completed}/${tools.length} tools · ${failed} failed` : `${completed}/${tools.length} tools`;
}

function metadataLabel(metadata: SubagentDisplayMetadata): string {
  return titleCase(metadata.label).trim() || titleCase(metadata.id) || "Subagent";
}

function activityPhrase(metadata: SubagentDisplayMetadata, phrase: "starting" | "complete" | "drafting" | "failed" | "aborted", fallback: string): string {
  return metadata.presentation?.activity?.[phrase] ?? fallback;
}

function singleLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
}

function compact(text: string): string {
  const oneLine = singleLine(text);
  return oneLine.length > 100 ? `${oneLine.slice(0, 99).trimEnd()}…` : oneLine;
}

function failure(run: TaskViewSnapshot, metadata: SubagentDisplayMetadata): string {
  const label = metadataLabel(metadata);
  return run.status === "aborted" ? activityPhrase(metadata, "aborted", `${label} aborted`) : activityPhrase(metadata, "failed", `${label} failed`);
}

function activity(run: TaskViewSnapshot | undefined, metadata: SubagentDisplayMetadata): string {
  const label = metadataLabel(metadata);
  if (!run) return activityPhrase(metadata, "starting", `Starting ${label.toLowerCase()}`);
  if (run.status === "unknown") return "Status unavailable";
  if (run.status === "success") return activityPhrase(metadata, "complete", `${label} complete`);
  if (run.status === "error" || run.status === "aborted") return failure(run, metadata);
  const latestRunning = [...run.activities].reverse().find((item): item is Extract<SubagentActivity, { kind: "tool" }> => item.kind === "tool" && item.status === "running");
  if (latestRunning) return `${readableProvider(latestRunning.name)} running`;
  const latestThought = [...run.activities].reverse().find((item): item is Extract<SubagentActivity, { kind: "thinking" }> => item.kind === "thinking" && Boolean(usefulText(item.text)));
  if (latestThought) return usefulText(latestThought.text).replace(/\s+/g, " ");
  const latestCompleted = [...run.activities].reverse().find((item): item is Extract<SubagentActivity, { kind: "tool" }> => item.kind === "tool" && item.status !== "running");
  if (latestCompleted) return `${readableProvider(latestCompleted.name)} ${latestCompleted.status === "success" ? "complete" : "failed"}`;
  return run.result ? activityPhrase(metadata, "drafting", `Drafting ${label.toLowerCase()}`) : activityPhrase(metadata, "starting", `Starting ${label.toLowerCase()}`);
}

export function idleDuration(run: TaskViewSnapshot | undefined, now = Date.now()): number {
  if (run?.status !== "running") return 0;
  return Math.max(0, now - (run.lastActivityAt ?? run.startedAt));
}

function runDuration(run: TaskViewSnapshot | undefined, now = Date.now()): number {
  return Math.max(0, (run?.finishedAt ?? now) - (run?.startedAt ?? now));
}

export function formatTokens(count: number): string {
  if (count < 1000) return `${count}`;
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

export function formatCost(cost: number): string {
  if (cost <= 0) return "$0.000";
  if (cost < 1) return `$${cost.toFixed(3)}`;
  return `$${cost.toFixed(2)}`;
}

export function formatUsage(usage: TaskViewSnapshot["usage"]): string | undefined {
  if (!usage) return undefined;
  const inTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  const outTokens = usage.output ?? 0;
  const totalTokens = Math.max(usage.totalTokens ?? 0, inTokens + outTokens);
  const totalCost = usage.cost?.total ?? 0;
  const outStr = usage.estimated ? `~${formatTokens(outTokens)}` : formatTokens(outTokens);
  return `↑${formatTokens(inTokens)} ↓${outStr} Σ${formatTokens(totalTokens)} · ${formatCost(totalCost)}${usage.estimated ? " (est.)" : ""}`;
}

export function formatDuration(durationMs: number): string {
  const elapsed = Math.max(0, durationMs);
  if (elapsed < 1_000) return `${elapsed}ms`;
  if (elapsed < 60_000) return `${(elapsed / 1_000).toFixed(elapsed < 10_000 ? 1 : 0).replace(/\.0$/, "")}s`;
  const seconds = Math.floor(elapsed / 1_000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function observedTeamUsage(workflow: TaskViewSnapshot["workflow"]): string | undefined {
  const usage = workflow?.teamUsage;
  if (!usage) return undefined;

  const scope = workflow.teamUsageComplete ? "Observed team usage" : "Observed team usage (incomplete)";
  return `${scope} · ${formatUsage({ ...usage, cost: { total: usage.cost } })}`;
}

function scopedUsage(run: TaskViewSnapshot | undefined): string | undefined {
  const workflow = run?.workflow;
  const teamUsage = observedTeamUsage(workflow);
  if (teamUsage) return teamUsage;

  const leadUsage = formatUsage(run?.usage);
  const incomplete = workflow && !workflow.teamUsageComplete ? "Team usage incomplete" : undefined;
  if (leadUsage) return `${incomplete ? `${incomplete} · ` : ""}Lead usage only · ${leadUsage}`;
  return incomplete;
}

function runSummary(run: TaskViewSnapshot | undefined, metadata: SubagentDisplayMetadata, now = Date.now()): string {
  const tools = run?.activities.filter((item): item is Extract<SubagentActivity, { kind: "tool" }> => item.kind === "tool") ?? [];
  let toolStr: string;
  if (!tools.length) {
    const hasThought = run?.activities.some((item) => item.kind === "thinking" && Boolean(usefulText(item.text)));
    const name = metadataLabel(metadata);
    const label = run?.status === "unknown" ? "Status unavailable" : hasThought ? "Thinking" : run?.status === "success" ? activityPhrase(metadata, "complete", `${name} complete`) : run?.status === "error" || run?.status === "aborted" ? failure(run, metadata) : activityPhrase(metadata, "starting", `Starting ${name.toLowerCase()}`);
    toolStr = compact(label);
  } else {
    toolStr = formatToolCount(tools);
  }
  const usageStr = scopedUsage(run);
  const durStr = formatDuration(runDuration(run, now));
  const workflow = run?.workflow;
  const cleaningCount = workflow?.cleaningUpCount ?? 0;
  const activeStage = run?.status === "running" && workflow?.version === SUPPORTED_WORKFLOW_VERSION
    ? workflow.stages.find((stage) => stage.status === "active")
    : undefined;
  const workflowStr = cleaningCount > 0
    ? `Cleaning up ${cleaningCount} ${cleaningCount === 1 ? "member" : "members"}`
    : activeStage
      ? compact(`${activeStage.label}${activeStage.detail ? ` (${activeStage.detail})` : ""}`)
      : undefined;
  return [toolStr, ...(usageStr ? [usageStr] : []), durStr, ...(workflowStr ? [workflowStr] : [])].join(" · ");
}

export function collapsed(run: TaskViewSnapshot | undefined, metadata: SubagentDisplayMetadata, theme: Theme, icon: string = STATUS_ICON[run?.status ?? "running"], now = Date.now(), task?: string, showActivity = true): string {
  const status = run?.status ?? "running";
  const title = theme.bold(theme.fg("toolTitle", `Agent(${metadata.id || metadataLabel(metadata)}${task ? `: ${compact(task)}` : ""})`));
  const iconColor = status === "error" || status === "aborted" ? "error" : status === "success" ? "success" : "muted";
  const idle = idleDuration(run, now);
  const idleSuffix = status === "running" && idle >= STALLED_THRESHOLD_MS ? ` · idle ${formatDuration(idle)}` : "";
  return `${theme.fg(iconColor, icon)} ${title}${showActivity ? theme.fg("muted", ` · ${compact(activity(run, metadata))}`) : ""}\n  ${theme.fg("dim", "└")} ${theme.fg("muted", `${runSummary(run, metadata, now)}${idleSuffix}`)}`;
}

const STAGE_ICON: Record<WorkflowStageStatus, string> = {
  completed: "✓",
  active: "●",
  skipped: "–",
  blocked: "✗",
  aborted: "✗",
  pending: "○",
};

const MEMBER_STATUS_LABEL: Record<WorkflowMemberStatus, string> = {
  pending: "Not started",
  running: "Running",
  waiting: "Waiting for subtasks",
  completed: "Completed",
  failed: "Failed",
  aborted: "Cancelled",
  cleaning_up: "Cleaning up",
};

export function expandedWorkflow(run: TaskViewSnapshot | undefined, theme: Theme, width: number): string {
  const workflow = run?.workflow;
  if (!workflow || width < 1) return "";

  const memberStatus = (status: WorkflowMemberStatus) => status === "cleaning_up" && !(workflow.cleaningUpCount && workflow.cleaningUpCount > 0)
    ? "Was cleaning up (outcome unknown)"
    : MEMBER_STATUS_LABEL[status];
  const sections: string[] = [];

  if (workflow.version === SUPPORTED_WORKFLOW_VERSION && workflow.stages.length > 0) {
    const stageChain = workflow.stages
      .map((stage) => `${stage.label} ${STAGE_ICON[stage.status]}${stage.detail ? ` (${stage.detail})` : ""}`)
      .join(" → ");
    const stageLines = [
      theme.fg("muted", truncateToWidth("Workflow", width)),
      theme.fg("text", truncateToWidth(singleLine(stageChain), width)),
    ];
    const scopedMembers = workflow.members.filter((member) => Boolean(member.scope));
    for (const [index, member] of scopedMembers.entries()) {
      const branch = index === scopedMembers.length - 1 ? "└" : "├";
      const row = `  ${branch} ${singleLine(member.id)} · ${memberStatus(member.status)} · ${compact(member.scope ?? "")}`;
      const color = member.status === "failed" || member.status === "aborted"
        ? "error"
        : member.status === "completed"
          ? "success"
          : "muted";
      stageLines.push(theme.fg(color, truncateToWidth(row, width)));
    }
    sections.push(stageLines.join("\n"));
  }

  if (workflow.members.length > 0) {
    const running = run?.status === "running";
    const incompleteSuffix = !running && !workflow.teamUsageComplete ? " · Usage incomplete" : "";
    const memberHeader = running ? "Member usage (so far)" : `Member usage${incompleteSuffix}`;
    const memberLines = [theme.fg("muted", truncateToWidth(memberHeader, width))];
    for (const member of workflow.members) {
      const usage = member.usage;
      const usageText = usage
        ? `${member.usageComplete ? "" : "Usage incomplete · "}${formatUsage({ ...usage, cost: { total: usage.cost } })}`
        : member.status === "pending"
          ? "Not started"
          : "Unavailable";
      const row = `${singleLine(member.id)} · ${memberStatus(member.status)} · ${usageText}`;
      const color = member.status === "failed" || member.status === "aborted"
        ? "error"
        : member.status === "cleaning_up"
          ? "warning"
          : member.status === "completed"
            ? "success"
            : "muted";
      memberLines.push(theme.fg(color, truncateToWidth(row, width)));
    }
    const teamUsage = observedTeamUsage(workflow);
    if (teamUsage) memberLines.push(theme.fg("text", truncateToWidth(teamUsage, width)));
    sections.push(memberLines.join("\n"));
  }

  if (workflow.posts.length > 0) {
    const postHeader = workflow.postsTruncated
      ? `Message stream (showing latest ${workflow.posts.length}/${workflow.totalPosts})`
      : "Message stream";
    const postLines = [theme.fg("muted", truncateToWidth(postHeader, width))];
    for (const post of workflow.posts) {
      const seq = `#${String(post.sequence).padStart(2, "0")}`;
      const to = post.assign.length > 0 ? ` → ${post.assign.join(", ")}` : "";
      const reply = post.replyTo !== undefined ? ` (reply to #${String(post.replyTo).padStart(2, "0")})` : "";
      const row = `${seq} ${post.author}${to}${reply} · ${compact(post.summary)}`;
      postLines.push(theme.fg("muted", truncateToWidth(singleLine(row), width)));
    }
    sections.push(postLines.join("\n"));
  }

  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

export function expandedDetails(run: TaskViewSnapshot | undefined, theme: Theme, width: number): string {
  if (!run) return "";

  const lines: string[] = [];
  const result = run.result?.trim();
  if (result) {
    const markdown = new Markdown(result, 0, 0, getMarkdownTheme(), {
      color: (text) => theme.fg("text", text),
    });
    lines.push(...markdown.render(width));
  }

  const notices = run.activities.filter((item): item is Extract<SubagentActivity, { kind: "notice" }> => item.kind === "notice");
  for (const notice of notices) {
    const color = notice.level === "error" ? "error" : notice.level === "warning" ? "warning" : "muted";
    const text = usefulText(notice.text);
    if (text) lines.push(...text.split("\n").map((line) => theme.fg(color, line)));
  }

  const error = usefulText(run.error);
  if (error) lines.push(...error.split("\n").map((line) => theme.fg("error", line)));
  return lines.length ? `\n\n${lines.join("\n")}` : "";
}
