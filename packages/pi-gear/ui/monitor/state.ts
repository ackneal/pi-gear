import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import type { TaskRecord } from "pi-rostrix";
import { EMPTY_GIT_SNAPSHOT, type WorkspaceGitSnapshot } from "./git-status.ts";

export interface ToolStatsSnapshot {
  readonly total: number;
  readonly errors: number;
  readonly activeTools: readonly string[];
  readonly nestedTotal?: number | undefined;
  readonly nestedErrors?: number | undefined;
  readonly activeNestedTools?: readonly string[] | undefined;
  readonly nestedPartial?: boolean | undefined;
}

export interface SessionUsageSnapshot {
  readonly turns: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cost: number;
  /** Weighted session cache hit rate across cache-reporting turns; undefined when unavailable. */
  readonly cacheHitRate?: number | undefined;
  readonly contextTokens: number | null;
  readonly contextWindow: number;
  readonly contextPercent: number | null;
}

export interface TeamStatusSnapshot {
  readonly activeCount: number;
  readonly focusMember?: string | undefined;
  readonly oldestStartedAt?: number | undefined;
  readonly expanded: boolean;
}

export interface MonitorSnapshot {
  readonly cwd: string;
  readonly home?: string | undefined;
  readonly sessionName?: string | undefined;
  readonly git: WorkspaceGitSnapshot;
  readonly activeAgent: string;
  readonly tasks: readonly TaskRecord[];
  readonly team?: TeamStatusSnapshot | undefined;
  readonly tools: ToolStatsSnapshot;
  readonly sessionUsage: SessionUsageSnapshot;
  readonly model?: {
    readonly id: string;
    readonly provider: string;
    readonly reasoning: boolean;
    readonly thinkingLevel?: string | undefined;
    readonly usingSubscription: boolean;
  } | undefined;
  readonly availableProviderCount: number;
  readonly extensionStatuses: ReadonlyMap<string, string>;
}

export interface ToolStatsTracker {
  recordStart(toolCallId: string, toolName: string, parentToolCallId?: string): void;
  recordEnd(toolCallId: string, toolName: string, isError: boolean, parentToolCallId?: string): void;
  clearActive(): void;
  resetFromEntries(entries: readonly SessionEntryLike[]): void;
  snapshot(): ToolStatsSnapshot;
}

export interface NestedToolCallRecordLike {
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly status?: "ok" | "error" | "unfinished" | undefined;
  readonly durationMs?: number | undefined;
}

export interface NestedToolCallsLike {
  readonly calls?: readonly NestedToolCallRecordLike[] | undefined;
  readonly complete?: boolean | undefined;
}

export interface SessionEntryLike {
  readonly type: string;
  readonly usage?: UsageLike | undefined;
  readonly message?: {
    readonly role?: string | undefined;
    readonly usage?: UsageLike | undefined;
    readonly toolName?: string | undefined;
    readonly isError?: boolean | undefined;
    readonly nestedCalls?: NestedToolCallsLike | undefined;
  } | undefined;
}

export interface UsageLike {
  readonly input?: number | undefined;
  readonly output?: number | undefined;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
  readonly cost?: { readonly total?: number | undefined } | undefined;
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

export function formatCwd(cwd: string, home?: string): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const rel = relative(resolvedHome, resolvedCwd);
  const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  if (!inside) return cwd;
  return rel === "" ? "~" : `~${sep}${rel}`;
}

const MAX_SEEN_TOOL_IDS = 2048;

export function createToolStatsTracker(): ToolStatsTracker {
  const activeOuter = new Map<string, string>();
  const activeNested = new Map<string, { readonly toolName: string; readonly parentToolCallId: string }>();
  const completedIds = new Set<string>();
  let total = 0;
  let errors = 0;
  let nestedTotal = 0;
  let nestedErrors = 0;
  let nestedPartial = false;

  const rememberCompleted = (toolCallId: string): boolean => {
    if (completedIds.has(toolCallId)) return false;
    completedIds.add(toolCallId);
    if (completedIds.size > MAX_SEEN_TOOL_IDS) {
      const oldest = completedIds.values().next().value;
      if (oldest !== undefined) completedIds.delete(oldest);
    }
    return true;
  };

  const recordOuterResult = (isError: boolean) => {
    total += 1;
    if (isError) errors += 1;
  };

  const recordNestedResult = (isError: boolean) => {
    nestedTotal += 1;
    if (isError) nestedErrors += 1;
  };

  const pruneOrphanedNested = (parentToolCallId: string) => {
    for (const [id, entry] of activeNested.entries()) {
      if (entry.parentToolCallId === parentToolCallId) {
        activeNested.delete(id);
      }
    }
  };

  return {
    recordStart(toolCallId, toolName, parentToolCallId) {
      if (parentToolCallId !== undefined) {
        activeNested.set(toolCallId, { toolName, parentToolCallId });
      } else {
        activeOuter.set(toolCallId, toolName);
      }
    },
    recordEnd(toolCallId, _toolName, isError, parentToolCallId) {
      if (parentToolCallId !== undefined) {
        activeNested.delete(toolCallId);
        if (!rememberCompleted(toolCallId)) return;
        recordNestedResult(isError);
      } else {
        activeOuter.delete(toolCallId);
        pruneOrphanedNested(toolCallId);
        if (!rememberCompleted(toolCallId)) return;
        recordOuterResult(isError);
      }
    },
    clearActive() {
      activeOuter.clear();
      activeNested.clear();
    },
    resetFromEntries(entries) {
      activeOuter.clear();
      activeNested.clear();
      completedIds.clear();
      total = 0;
      errors = 0;
      nestedTotal = 0;
      nestedErrors = 0;
      nestedPartial = false;

      for (const entry of entries) {
        if (entry.type !== "message" || entry.message?.role !== "toolResult") continue;
        if (!entry.message.toolName) continue;
        recordOuterResult(Boolean(entry.message.isError));

        const nested = entry.message.nestedCalls;
        if (nested) {
          if (nested.complete === false) nestedPartial = true;
          for (const call of nested.calls ?? []) {
            if (call.status === "unfinished") {
              nestedPartial = true;
              continue;
            }
            recordNestedResult(call.status === "error");
          }
        }
      }
    },
    snapshot() {
      return {
        total,
        errors,
        activeTools: [...activeOuter.values()],
        ...(nestedTotal > 0 || activeNested.size > 0 || nestedPartial
          ? {
              nestedTotal,
              nestedErrors,
              activeNestedTools: [...activeNested.values()].map((entry) => entry.toolName),
              ...(nestedPartial ? { nestedPartial: true } : {}),
            }
          : {}),
      };
    },
  };
}

export function summarizeSessionUsage(
  entries: readonly SessionEntryLike[],
  contextUsage?: { readonly tokens: number | null; readonly contextWindow: number; readonly percent: number | null } | undefined,
  fallbackContextWindow = 0,
): SessionUsageSnapshot {
  let turns = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let cacheReportedPromptTokens = 0;
  let cacheReportedReadTokens = 0;
  let hasCacheData = false;

  const add = (usage: UsageLike | undefined) => {
    if (!usage) return;
    input += usage.input ?? 0;
    output += usage.output ?? 0;
    cacheRead += usage.cacheRead ?? 0;
    cacheWrite += usage.cacheWrite ?? 0;
    cost += usage.cost?.total ?? 0;
  };

  for (const entry of entries) {
    if (entry.type === "usage") {
      add(entry.usage);
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      turns += 1;
      if (entry.message.usage) {
        const u = entry.message.usage;
        add(u);
        const reportsCache = u.cacheRead !== undefined || u.cacheWrite !== undefined;
        if (reportsCache) {
          const promptTokens = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
          if (promptTokens > 0) {
            hasCacheData = true;
            cacheReportedPromptTokens += promptTokens;
            cacheReportedReadTokens += u.cacheRead ?? 0;
          }
        }
      }
    } else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.usage) {
      add(entry.message.usage);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      add(entry.usage);
    }
  }

  const cacheHitRate = hasCacheData && cacheReportedPromptTokens > 0
    ? (cacheReportedReadTokens / cacheReportedPromptTokens) * 100
    : undefined;

  return {
    turns,
    input,
    output,
    cacheRead,
    cacheWrite,
    cost,
    cacheHitRate,
    contextTokens: contextUsage?.tokens ?? null,
    contextWindow: contextUsage?.contextWindow ?? fallbackContextWindow,
    contextPercent: contextUsage?.percent ?? null,
  };
}

export interface MonitorState {
  git: WorkspaceGitSnapshot;
  footerData: ReadonlyFooterDataProvider | undefined;
  readonly toolTracker: ToolStatsTracker;
}

export function createMonitorState(): MonitorState {
  return {
    git: EMPTY_GIT_SNAPSHOT,
    footerData: undefined,
    toolTracker: createToolStatsTracker(),
  };
}
