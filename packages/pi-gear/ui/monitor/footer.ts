import {
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { Theme } from "../team/format.ts";
import {
  formatCwd,
  formatTokens,
  type MonitorSnapshot,
  type TeamStatusSnapshot,
} from "./state.ts";

function formatDurationCompact(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  return remSeconds === 0 ? `${minutes}m` : `${minutes}m ${remSeconds}s`;
}

function formatTurnsAndToolsSummary(snapshot: MonitorSnapshot): string | undefined {
  const turns = snapshot.sessionUsage.turns;
  const {
    total,
    errors,
    activeTools,
    nestedTotal,
    nestedErrors,
    activeNestedTools,
    nestedPartial,
  } = snapshot.tools;
  if (turns === 0 && total === 0 && activeTools.length === 0) return undefined;

  const activeSuffix = activeTools.length > 0 ? ` (+${activeTools.length})` : "";
  const rateSuffix = total > 0
    ? ` (${Math.round(((total - errors) / total) * 100)}%)`
    : "";

  let nestedSuffix = "";
  if ((nestedTotal ?? 0) > 0 || (activeNestedTools?.length ?? 0) > 0 || nestedPartial) {
    const count = nestedTotal ?? 0;
    const partialMark = nestedPartial ? "+" : "";
    const activeNestedMark = activeNestedTools && activeNestedTools.length > 0
      ? ` (+${activeNestedTools.length})`
      : "";
    const errorMark = nestedErrors && nestedErrors > 0 ? `/${nestedErrors}!` : "";
    nestedSuffix = ` · ↳ ${count}${partialMark}${activeNestedMark}${errorMark}`;
  }

  return `↻ step ${turns} · ⚙ activity ${total}${activeSuffix}${rateSuffix}${nestedSuffix}`;
}

function shortAgentLabel(id: string): string {
  return id.startsWith("gear:") ? id.slice("gear:".length) : id;
}

function formatRunningAgentsSummary(snapshot: MonitorSnapshot, now: number): string | undefined {
  const running = snapshot.tasks.filter((task) => task.status === "running" || task.status === "pending");
  if (running.length === 0) return undefined;

  let longestMs = 0;
  let focusTask = running[0];
  for (const task of running) {
    if (task.startedAt !== undefined) {
      const elapsed = now - task.startedAt;
      if (elapsed >= longestMs) {
        longestMs = elapsed;
        focusTask = task;
      }
    }
  }
  const agentLabel = focusTask ? shortAgentLabel(focusTask.agentId) : "agent";
  const prefix = running.length === 1 ? `◌ ${agentLabel}` : `◌ ${running.length} ${agentLabel}`;
  return longestMs > 0 ? `${prefix} (${formatDurationCompact(longestMs)})` : prefix;
}

function formatBranchDiff(snapshot: MonitorSnapshot): string | undefined {
  const branch = snapshot.git.branch;
  if (!branch) return undefined;

  const { totalInsertions, totalDeletions, files } = snapshot.git;
  const diffSummary = totalInsertions > 0 || totalDeletions > 0
    ? ` +${totalInsertions} -${totalDeletions}`
    : files.length > 0
      ? "*"
      : "";
  return `⎇ ${branch}${diffSummary}`;
}

function formatTeamStatusSummary(team: TeamStatusSnapshot | undefined, now: number): string | undefined {
  if (!team || team.activeCount <= 0) return undefined;
  const chevron = team.expanded ? "▾" : "▸";
  const label = team.activeCount === 1 && team.focusMember
    ? team.focusMember
    : `${team.activeCount} team`;
  const elapsedMs = team.oldestStartedAt !== undefined ? Math.max(0, now - team.oldestStartedAt) : 0;
  return elapsedMs > 0 ? `${chevron} ◌ ${label} (${formatDurationCompact(elapsedMs)})` : `${chevron} ◌ ${label}`;
}

interface FooterLine1Result {
  readonly line: string;
  readonly teamHitRange?: { readonly startCol: number; readonly endCol: number } | undefined;
}

function renderFooterLine1WithHit(
  snapshot: MonitorSnapshot,
  theme: Theme,
  width: number,
  now = Date.now(),
): FooterLine1Result {
  const sep = theme.fg("dim", " │ ");
  const cwdText = formatCwd(snapshot.cwd, snapshot.home);
  const workspace = `${theme.fg("accent", `(${snapshot.activeAgent})`)} ${theme.fg("dim", cwdText)}${snapshot.sessionName ? theme.fg("dim", ` • ${snapshot.sessionName}`) : ""}`;
  const parts: string[] = [workspace];

  const branchDiff = formatBranchDiff(snapshot);
  if (branchDiff) {
    parts.push(theme.fg("dim", branchDiff));
  }

  const runningText = formatRunningAgentsSummary(snapshot, now);
  if (runningText) {
    parts.push(theme.fg("warning", runningText));
  }

  let teamHitRange: { startCol: number; endCol: number } | undefined;
  const teamText = formatTeamStatusSummary(snapshot.team, now);
  if (teamText) {
    const prefix = parts.join(sep) + sep;
    const styledTeam = theme.fg(snapshot.team?.expanded ? "accent" : "warning", teamText);
    const startCol = visibleWidth(prefix);
    const endCol = startCol + visibleWidth(styledTeam);
    teamHitRange = { startCol, endCol };
    parts.push(styledTeam);
  }

  const leftText = parts.join(sep);
  const activityText = formatTurnsAndToolsSummary(snapshot);
  if (!activityText) {
    const line = truncateToWidth(leftText, width, width >= 20 ? theme.fg("dim", "...") : "");
    const visibleLimit = visibleWidth(line);
    const clampedHit = teamHitRange && teamHitRange.startCol < visibleLimit
      ? { startCol: teamHitRange.startCol, endCol: Math.min(teamHitRange.endCol, visibleLimit) }
      : undefined;
    return { line, teamHitRange: clampedHit };
  }

  const rightText = theme.fg(snapshot.tools.activeTools.length > 0 ? "accent" : "dim", activityText);
  const rightWidth = visibleWidth(rightText);
  if (width < rightWidth + 2) {
    const line = truncateToWidth(leftText, width, "");
    const visibleLimit = visibleWidth(line);
    const clampedHit = teamHitRange && teamHitRange.startCol < visibleLimit
      ? { startCol: teamHitRange.startCol, endCol: Math.min(teamHitRange.endCol, visibleLimit) }
      : undefined;
    return { line, teamHitRange: clampedHit };
  }

  const maxLeftWidth = Math.max(0, width - rightWidth - 1);
  const truncatedLeft = truncateToWidth(leftText, maxLeftWidth, theme.fg("dim", "..."));
  const visibleLeft = visibleWidth(truncatedLeft);
  const clampedHit = teamHitRange && teamHitRange.startCol < visibleLeft
    ? { startCol: teamHitRange.startCol, endCol: Math.min(teamHitRange.endCol, visibleLeft) }
    : undefined;
  const padding = " ".repeat(Math.max(1, width - visibleLeft - rightWidth));
  return { line: `${truncatedLeft}${padding}${rightText}`, teamHitRange: clampedHit };
}

export function renderFooterLine1(
  snapshot: MonitorSnapshot,
  theme: Theme,
  width: number,
  now = Date.now(),
): string {
  return renderFooterLine1WithHit(snapshot, theme, width, now).line;
}

export function renderFooterLine2(snapshot: MonitorSnapshot, theme: Theme, width: number): string {
  const usage = snapshot.sessionUsage;
  const statsParts: string[] = [];
  if (usage.input) statsParts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output) statsParts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead) statsParts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) statsParts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (usage.cacheHitRate !== undefined) {
    statsParts.push(`CH${usage.cacheHitRate.toFixed(1)}%`);
  }
  if (usage.cost || snapshot.model?.usingSubscription) {
    statsParts.push(`$${usage.cost.toFixed(3)}${snapshot.model?.usingSubscription ? " (sub)" : ""}`);
  }

  const pctValue = usage.contextPercent ?? 0;
  const pctStr = usage.contextPercent !== null ? pctValue.toFixed(1) : "?";
  const contextDisplay = `${pctStr}%/${formatTokens(usage.contextWindow)} (auto)`;
  const coloredContext = pctValue > 90
    ? theme.fg("error", contextDisplay)
    : pctValue > 70
      ? theme.fg("warning", contextDisplay)
      : contextDisplay;
  statsParts.push(coloredContext);

  let statsLeft = statsParts.join(" ");
  if (visibleWidth(statsLeft) > width) {
    statsLeft = truncateToWidth(statsLeft, width, "...");
  }
  const statsLeftWidth = visibleWidth(statsLeft);

  const model = snapshot.model;
  const modelName = model?.id || "no-model";
  let rightWithoutProvider = modelName;
  if (model?.reasoning) {
    const level = model.thinkingLevel || "off";
    rightWithoutProvider = level === "off" ? `${modelName} • thinking off` : `${modelName} • ${level}`;
  }

  const minPadding = 2;
  let rightSide = rightWithoutProvider;
  if (snapshot.availableProviderCount > 1 && model) {
    const withProvider = `(${model.provider}) ${rightWithoutProvider}`;
    if (statsLeftWidth + minPadding + visibleWidth(withProvider) <= width) {
      rightSide = withProvider;
    }
  }

  const rightWidth = visibleWidth(rightSide);
  const dimLeft = theme.fg("dim", statsLeft);
  if (statsLeftWidth + minPadding + rightWidth <= width) {
    const padding = " ".repeat(width - statsLeftWidth - rightWidth);
    return dimLeft + theme.fg("dim", padding + rightSide);
  }

  const availableForRight = width - statsLeftWidth - minPadding;
  if (availableForRight > 0) {
    const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
    const padding = " ".repeat(Math.max(0, width - statsLeftWidth - visibleWidth(truncatedRight)));
    return dimLeft + theme.fg("dim", padding + truncatedRight);
  }
  return dimLeft;
}

export function renderMonitorFooter(
  snapshot: MonitorSnapshot,
  theme: Theme,
  width: number,
  now = Date.now(),
): string[] {
  const lines = [
    renderFooterLine1(snapshot, theme, width, now),
    renderFooterLine2(snapshot, theme, width),
  ];

  if (snapshot.extensionStatuses.size > 0) {
    const statusLine = Array.from(snapshot.extensionStatuses.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, text]) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim())
      .join(" ");
    if (statusLine) {
      lines.push(truncateToWidth(statusLine, width, theme.fg("dim", "...")));
    }
  }
  return lines;
}

export function createMonitorFooterComponent(
  getSnapshot: () => MonitorSnapshot,
  theme: Theme,
  onToggleTeam?: () => void,
): Component & {
  dispose?(): void;
} {
  let lastTeamHit: { readonly startCol: number; readonly endCol: number } | undefined;

  return {
    invalidate() {},
    render(width: number): string[] {
      const snapshot = getSnapshot();
      const now = Date.now();
      const line1 = renderFooterLine1WithHit(snapshot, theme, width, now);
      lastTeamHit = line1.teamHitRange;
      const lines = [
        line1.line,
        renderFooterLine2(snapshot, theme, width),
      ];
      if (snapshot.extensionStatuses.size > 0) {
        const statusLine = Array.from(snapshot.extensionStatuses.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, text]) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim())
          .join(" ");
        if (statusLine) {
          lines.push(truncateToWidth(statusLine, width, theme.fg("dim", "...")));
        }
      }
      return lines;
    },
    handleMouse(event: TuiMouseEvent) {
      if (
        !onToggleTeam
        || event.type !== "click"
        || event.button !== "left"
        || event.y !== 0
        || !lastTeamHit
      ) {
        return undefined;
      }
      if (event.x >= lastTeamHit.startCol && event.x < lastTeamHit.endCol) {
        onToggleTeam();
        return { handled: true, render: true };
      }
      return undefined;
    },
  };
}
