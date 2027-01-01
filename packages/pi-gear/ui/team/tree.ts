import { stripVTControlCharacters } from "node:util";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { SubagentActivity } from "../../team/types.ts";
import { formatCompactToolRow, presentTool, type ToolPresentation } from "../activity/presentation.ts";
import { formatDuration, formatTokens, STATUS_ICON, type Theme } from "./format.ts";
import type { TaskViewSnapshot } from "./types.ts";

const DEFAULT_PREVIEW_ACTIVITIES = 3;

export interface TeamBranchNode {
  readonly branchKey: string;
  readonly turnId?: string;
  readonly member: string;
  readonly role: string;
  readonly task: string;
  readonly requestDetail?: string;
  readonly run?: TaskViewSnapshot;
  readonly queued?: boolean;
  readonly retired?: boolean;
}

export interface BranchHitRegion {
  readonly startRow: number;
  readonly endRow: number;
  readonly branchKey: string;
}

export class BranchExpansionStore {
  private readonly overrides = new Map<string, boolean>();

  get(key: string): boolean | undefined {
    return this.overrides.get(key);
  }

  set(key: string, expanded: boolean): void {
    this.overrides.set(key, expanded);
  }

  toggle(key: string, currentExpanded: boolean): boolean {
    const next = !currentExpanded;
    this.overrides.set(key, next);
    return next;
  }

  clear(): void {
    this.overrides.clear();
  }
}

export const sharedBranchExpansion = new BranchExpansionStore();

function cleanLine(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function excerpt(text: string | undefined, maxWidth: number): string | undefined {
  if (!text) return undefined;
  const first = cleanLine(text.split("\n").find((l) => l.trim()) ?? "");
  if (!first) return undefined;
  return truncateToWidth(first, Math.max(8, maxWidth), "…");
}

function isBranchExpanded(
  branch: TeamBranchNode,
  globalExpanded: boolean,
  store: BranchExpansionStore,
): boolean {
  if (globalExpanded) return true;
  const manual = store.get(branch.branchKey);
  if (manual !== undefined) return manual;
  return branch.run?.status === "running";
}

function toolPresentationForActivity(
  activity: Extract<SubagentActivity, { kind: "tool" }>,
  runStatus: TaskViewSnapshot["status"],
): ToolPresentation {
  const effectiveStatus = activity.status === "running" && runStatus !== "running"
    ? (runStatus === "unknown" ? "unknown" : "aborted")
    : activity.status;

  if (activity.display) {
    return effectiveStatus === activity.display.status
      ? activity.display
      : { ...activity.display, status: effectiveStatus };
  }

  const durationMs = activity.startedAt !== undefined && activity.finishedAt !== undefined
    ? Math.max(0, activity.finishedAt - activity.startedAt)
    : undefined;
  const fallbackArgs = activity.args && !activity.args.path && !activity.args.file_path && !activity.args.filepath && typeof activity.args.pattern === "string"
    ? { ...activity.args, path: activity.args.pattern }
    : activity.args;
  return presentTool({
    name: activity.name,
    args: fallbackArgs,
    status: effectiveStatus,
    cwd: ".",
    ...(durationMs !== undefined ? { durationMs } : {}),
  });
}

function branchHeaderLine(
  branch: TeamBranchNode,
  theme: Theme,
  width: number,
  spinnerFrame: string,
  now: number,
): string {
  const run = branch.run;
  let icon: string;
  let iconColor: "success" | "error" | "muted" | "accent" | "warning" | "dim";
  let rightText: string;

  if (branch.queued) {
    icon = "○";
    iconColor = "dim";
    rightText = "Queued";
  } else if (branch.retired && (!run || run.status === "aborted")) {
    icon = STATUS_ICON.aborted;
    iconColor = "warning";
    rightText = "Retired";
  } else if (!run) {
    icon = STATUS_ICON.unknown;
    iconColor = "muted";
    rightText = "Unavailable";
  } else if (run.status === "running") {
    icon = spinnerFrame;
    iconColor = "accent";
    rightText = formatDuration(Math.max(0, now - run.startedAt));
  } else if (run.status === "success") {
    icon = "✓";
    iconColor = "success";
    rightText = formatDuration(Math.max(0, (run.finishedAt ?? run.startedAt) - run.startedAt));
  } else if (run.status === "error" || run.status === "aborted") {
    icon = STATUS_ICON[run.status];
    iconColor = "error";
    const dur = formatDuration(Math.max(0, (run.finishedAt ?? run.startedAt) - run.startedAt));
    rightText = `${run.status === "aborted" ? "cancelled" : "failed"} · ${dur}`;
  } else {
    icon = STATUS_ICON.unknown;
    iconColor = "muted";
    rightText = "unknown";
  }

  const label = `${branch.member} · ${cleanLine(branch.task)}`;
  const left = `${theme.fg(iconColor, icon)} ${theme.bold(theme.fg("text", branch.member))}${branch.task ? theme.fg("muted", ` · ${cleanLine(branch.task)}`) : ""}`;
  const styledRight = theme.fg(iconColor === "error" ? "error" : "muted", rightText);
  const rightW = visibleWidth(styledRight);
  const leftW = visibleWidth(left);
  const minGap = 2;

  if (leftW + minGap + rightW <= width) {
    return `${left}${" ".repeat(width - leftW - rightW)}${styledRight}`;
  }
  if (width >= rightW + 10) {
    const clipped = truncateToWidth(left, Math.max(6, width - rightW - minGap), "…");
    const gap = " ".repeat(Math.max(minGap, width - visibleWidth(clipped) - rightW));
    return `${clipped}${gap}${styledRight}`;
  }
  return truncateToWidth(label, width, "…");
}

function summarizeObservedTokens(branches: readonly TeamBranchNode[]): { totalTokens: number; estimated: boolean; count: number } {
  const seenTurns = new Set<string>();
  let totalTokens = 0;
  let estimated = false;
  let count = 0;

  for (const branch of branches) {
    const usage = branch.run?.usage;
    if (!usage) continue;
    const dedupKey = branch.turnId ?? branch.branchKey;
    if (seenTurns.has(dedupKey)) continue;
    seenTurns.add(dedupKey);
    count++;
    const inTok = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    const outTok = usage.output ?? 0;
    totalTokens += Math.max(usage.totalTokens ?? 0, inTok + outTok);
    if (usage.estimated) estimated = true;
  }

  return { totalTokens, estimated, count };
}

export function renderTeamActivityTree(options: {
  readonly title: string;
  readonly branches: readonly TeamBranchNode[];
  readonly theme: Theme;
  readonly width: number;
  readonly spinnerFrame: string;
  readonly now: number;
  readonly globalExpanded: boolean;
  readonly expansionStore?: BranchExpansionStore;
  readonly showHeader?: boolean;
  readonly showFooter?: boolean;
  readonly headerLabel?: string;
}): { readonly lines: string[]; readonly hitMap: BranchHitRegion[] } {
  const {
    title,
    branches,
    theme,
    width,
    spinnerFrame,
    now,
    globalExpanded,
    expansionStore = sharedBranchExpansion,
    showHeader = true,
    showFooter = true,
    headerLabel = "Team",
  } = options;

  const safeWidth = Math.max(12, Math.floor(width));
  const lines: string[] = [];
  const hitMap: BranchHitRegion[] = [];

  const runningCount = branches.filter((b) => !b.queued && b.run?.status === "running").length;

  if (showHeader) {
    const rightStatus = runningCount > 0 ? `${runningCount} running` : `${branches.length} ${branches.length === 1 ? "member" : "members"}`;
    const left = `${theme.bold(theme.fg("toolTitle", headerLabel))}${title ? theme.fg("muted", ` · ${cleanLine(title)}`) : ""}`;
    const right = theme.fg(runningCount > 0 ? "accent" : "muted", rightStatus);
    const leftW = visibleWidth(left);
    const rightW = visibleWidth(right);
    if (leftW + 2 + rightW <= safeWidth) {
      lines.push(`${left}${" ".repeat(safeWidth - leftW - rightW)}${right}`);
    } else {
      lines.push(truncateToWidth(`${left} · ${right}`, safeWidth, "…"));
    }
  }

  const standaloneSingle = !showHeader && branches.length === 1;

  branches.forEach((branch, index) => {
    const isLastBranch = index === branches.length - 1;
    const branchConnector = standaloneSingle ? "" : theme.fg("dim", isLastBranch ? "└─ " : "├─ ");
    const childIndent = standaloneSingle ? "  " : theme.fg("dim", isLastBranch ? "   " : "│  ");
    const branchStartRow = lines.length;

    const headWidth = standaloneSingle ? safeWidth : Math.max(8, safeWidth - 3);
    const head = branchHeaderLine(branch, theme, headWidth, spinnerFrame, now);
    lines.push(`${branchConnector}${head}`);

    const expanded = isBranchExpanded(branch, globalExpanded, expansionStore);
    const run = branch.run;

    if (!expanded) {
      if (run?.status === "success" && run.result) {
        const ex = excerpt(run.result, safeWidth - 5);
        if (ex) lines.push(`${childIndent}  ${theme.fg("muted", ex)}`);
      } else if ((run?.status === "error" || run?.status === "aborted") && run.error) {
        const ex = excerpt(run.error, safeWidth - 5);
        if (ex) lines.push(`${childIndent}  ${theme.fg("error", ex)}`);
      } else if (run?.retry?.active) {
        lines.push(`${childIndent}  ${theme.fg("warning", `↻ Retrying model request (${run.retry.attempt}/${run.retry.maxAttempts})`)}`);
      }
      hitMap.push({ startRow: branchStartRow, endRow: lines.length - 1, branchKey: branch.branchKey });
      return;
    }

    if (run) {
      const tools = run.activities.filter((a): a is Extract<SubagentActivity, { kind: "tool" }> => a.kind === "tool");
      const visibleTools = globalExpanded || expansionStore.get(branch.branchKey) === true
        ? tools
        : tools.slice(-DEFAULT_PREVIEW_ACTIVITIES);
      const omittedCount = (run.toolActivitiesTruncated ? 1 : 0) + (tools.length - visibleTools.length);

      const childRows: string[] = [];
      if (globalExpanded && branch.requestDetail) {
        const reqEx = excerpt(branch.requestDetail, safeWidth - 7);
        if (reqEx) childRows.push(theme.fg("muted", reqEx));
      }
      if (omittedCount > 0) {
        childRows.push(theme.fg("dim", `${tools.length - visibleTools.length > 0 ? `${tools.length - visibleTools.length} earlier` : "Earlier"} tool activity omitted`));
      }

      for (const tool of visibleTools) {
        const pres = toolPresentationForActivity(tool, run.status);
        const formatted = formatCompactToolRow(pres, theme, Math.max(8, safeWidth - 7));
        for (const row of formatted) {
          childRows.push(row);
        }
      }

      if (run.retry?.active) {
        childRows.push(theme.fg("warning", `↻ Retrying model request (${run.retry.attempt}/${run.retry.maxAttempts})`));
      }

      if ((run.status === "error" || run.status === "aborted") && run.error) {
        const ex = excerpt(run.error, safeWidth - 7);
        if (ex) childRows.push(theme.fg("error", ex));
      } else if (run.status === "success" && run.result) {
        const ex = excerpt(run.result, safeWidth - 7);
        if (ex) childRows.push(theme.fg("muted", ex));
      }

      childRows.forEach((row, rowIndex) => {
        const subPrefix = theme.fg("dim", rowIndex === childRows.length - 1 ? "└─ " : "├─ ");
        lines.push(`${childIndent}${subPrefix}${truncateToWidth(row, Math.max(4, safeWidth - 6), "…")}`);
      });
    }

    hitMap.push({ startRow: branchStartRow, endRow: lines.length - 1, branchKey: branch.branchKey });
  });

  if (showFooter && branches.length > 0) {
    const started = branches.map((b) => b.run?.startedAt).filter((v): v is number => typeof v === "number");
    const finished = branches.map((b) => b.run?.finishedAt).filter((v): v is number => typeof v === "number");
    const allSettled = runningCount === 0 && branches.every((b) => !b.queued && b.run && b.run.status !== "running");
    const minStart = started.length > 0 ? Math.min(...started) : undefined;
    const maxEnd = allSettled && finished.length > 0 ? Math.max(...finished) : now;
    const elapsedStr = minStart !== undefined ? `Elapsed ${formatDuration(Math.max(0, maxEnd - minStart))}` : undefined;
    const tokens = summarizeObservedTokens(branches);
    const tokenStr = tokens.count > 0
      ? `Tokens ${tokens.estimated ? "~" : ""}${formatTokens(tokens.totalTokens)} (observed turns)`
      : undefined;
    const footerParts = [elapsedStr, tokenStr].filter(Boolean);
    if (footerParts.length > 0) {
      lines.push(truncateToWidth(theme.fg("muted", footerParts.join(" · ")), safeWidth, "…"));
    }
  }

  return { lines, hitMap };
}

export function handleTreeMouseEvent(
  event: TuiMouseEvent,
  hitMap: readonly BranchHitRegion[],
  branches: readonly TeamBranchNode[],
  globalExpanded: boolean,
  expansionStore: BranchExpansionStore,
  onToggle: () => void,
): ReturnType<NonNullable<Component["handleMouse"]>> {
  if (globalExpanded || event.type !== "click" || event.button !== "left") {
    return undefined;
  }
  const hit = hitMap.find((region) => event.y >= region.startRow && event.y <= region.endRow);
  if (!hit) return undefined;

  const branch = branches.find((b) => b.branchKey === hit.branchKey);
  if (!branch) return undefined;

  const currentExpanded = isBranchExpanded(branch, globalExpanded, expansionStore);
  expansionStore.toggle(hit.branchKey, currentExpanded);
  onToggle();
  return { handled: true, render: true };
}
