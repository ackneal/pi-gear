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

export interface ContentPartLike {
  readonly type?: string | undefined;
  readonly text?: string | undefined;
  readonly data?: string | undefined;
}

export interface SessionEntryLike {
  readonly type: string;
  readonly usage?: UsageLike | undefined;
  readonly message?: {
    readonly role?: string | undefined;
    readonly usage?: UsageLike | undefined;
    readonly stopReason?: string | undefined;
    readonly toolName?: string | undefined;
    readonly isError?: boolean | undefined;
    readonly durationMs?: number | undefined;
    readonly content?: string | readonly ContentPartLike[] | undefined;
    readonly nestedCalls?: NestedToolCallsLike | undefined;
  } | undefined;
}

export interface SessionManagerLike {
  readonly getBranch?: (() => readonly unknown[]) | undefined;
  readonly getEntries: () => readonly unknown[];
}

export function readSessionEntries(sessionManager: SessionManagerLike): readonly SessionEntryLike[] {
  const entries = sessionManager.getBranch ? sessionManager.getBranch() : sessionManager.getEntries();
  return entries as readonly SessionEntryLike[];
}

export function modelSupportsCache(
  model?: {
    readonly cost?: {
      readonly cacheRead?: number | undefined;
      readonly cacheWrite?: number | undefined;
    } | undefined;
  } | undefined,
): boolean {
  return Boolean(model && ((model.cost?.cacheRead ?? 0) > 0 || (model.cost?.cacheWrite ?? 0) > 0));
}

export function pruneDescendantToolCalls<
  T extends { readonly parentToolCallId?: string | undefined },
>(
  active: Map<string, T>,
  rootToolCallId: string,
  onDelete?: (toolCallId: string) => void,
): void {
  const queue: string[] = [rootToolCallId];
  for (let i = 0; i < queue.length; i += 1) {
    const parentId = queue[i]!;
    for (const [id, entry] of active.entries()) {
      if (entry.parentToolCallId === parentId) {
        active.delete(id);
        onDelete?.(id);
        queue.push(id);
      }
    }
  }
}

export function replayNestedToolCalls(
  nested: NestedToolCallsLike | undefined,
  callbacks: {
    readonly onPartial: () => void;
    readonly onCompleted: (call: NestedToolCallRecordLike) => void;
  },
): void {
  if (!nested) return;
  if (nested.complete === false) callbacks.onPartial();
  for (const call of nested.calls ?? []) {
    if (call.status === "unfinished") {
      callbacks.onPartial();
      continue;
    }
    callbacks.onCompleted(call);
  }
}

export interface UsageAccumulatorSnapshot {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cost: number;
  readonly cacheHitRate?: number | undefined;
  readonly latestCacheHitRate?: number | undefined;
  readonly cacheReportedPromptTokens: number;
  readonly cacheReportedReadTokens: number;
}

export interface UsageAccumulator {
  add(usage: UsageLike | undefined, isAssistantTurn: boolean): void;
  setCacheSupported(supported: boolean): void;
  reset(cacheSupported?: boolean): void;
  snapshot(): UsageAccumulatorSnapshot;
}

/**
 * Accumulates session usage and cache hit rates across Pi 1.11.0 Usage records.
 *
 * Pi 1.11.0 initializes `cacheRead` and `cacheWrite` to `0` for all providers,
 * including non-caching local endpoints. Zero-cache assistant turns are held
 * pending until either `cacheSupported` is true or a turn reports non-zero
 * `cacheRead`/`cacheWrite`, at which point pending prompt tokens are folded
 * retroactively into the weighted denominator.
 */
export function createUsageAccumulator(
  options: { readonly cacheSupported?: boolean | undefined } = {},
): UsageAccumulator {
  let cacheSupported = options.cacheSupported ?? false;
  let observedCacheActivity = false;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let confirmedPromptTokens = 0;
  let confirmedReadTokens = 0;
  let pendingZeroCachePromptTokens = 0;
  let pendingLatestZeroCacheTurn = false;
  let latestCacheHitRate: number | undefined;

  const flushPending = () => {
    if (pendingZeroCachePromptTokens > 0) {
      confirmedPromptTokens += pendingZeroCachePromptTokens;
      pendingZeroCachePromptTokens = 0;
    }
    if (pendingLatestZeroCacheTurn) {
      latestCacheHitRate = 0;
      pendingLatestZeroCacheTurn = false;
    }
  };

  return {
    add(usage, isAssistantTurn) {
      if (!usage) return;
      input += usage.input ?? 0;
      output += usage.output ?? 0;
      cacheRead += usage.cacheRead ?? 0;
      cacheWrite += usage.cacheWrite ?? 0;
      cost += usage.cost?.total ?? 0;

      if (!isAssistantTurn) return;
      const hasCacheFields = usage.cacheRead !== undefined || usage.cacheWrite !== undefined;
      if (!hasCacheFields) return;

      const read = usage.cacheRead ?? 0;
      const write = usage.cacheWrite ?? 0;
      const promptTokens = (usage.input ?? 0) + read + write;
      if (promptTokens <= 0) return;

      if (read > 0 || write > 0) {
        observedCacheActivity = true;
      }

      if (cacheSupported || observedCacheActivity) {
        flushPending();
        confirmedPromptTokens += promptTokens;
        confirmedReadTokens += read;
        latestCacheHitRate = (read / promptTokens) * 100;
        pendingLatestZeroCacheTurn = false;
      } else {
        pendingZeroCachePromptTokens += promptTokens;
        pendingLatestZeroCacheTurn = true;
      }
    },
    setCacheSupported(supported) {
      cacheSupported = supported;
      if (supported) {
        flushPending();
      }
    },
    reset(nextCacheSupported = cacheSupported) {
      cacheSupported = nextCacheSupported;
      observedCacheActivity = false;
      input = 0;
      output = 0;
      cacheRead = 0;
      cacheWrite = 0;
      cost = 0;
      confirmedPromptTokens = 0;
      confirmedReadTokens = 0;
      pendingZeroCachePromptTokens = 0;
      pendingLatestZeroCacheTurn = false;
      latestCacheHitRate = undefined;
    },
    snapshot() {
      const cacheHitRate = confirmedPromptTokens > 0
        ? (confirmedReadTokens / confirmedPromptTokens) * 100
        : undefined;
      return {
        input,
        output,
        cacheRead,
        cacheWrite,
        cost,
        cacheHitRate,
        latestCacheHitRate,
        cacheReportedPromptTokens: confirmedPromptTokens,
        cacheReportedReadTokens: confirmedReadTokens,
      };
    },
  };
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

  return {
    recordStart(toolCallId, toolName, parentToolCallId) {
      if (completedIds.has(toolCallId)) return;
      if (parentToolCallId !== undefined) {
        activeNested.set(toolCallId, { toolName, parentToolCallId });
      } else {
        activeOuter.set(toolCallId, toolName);
      }
    },
    recordEnd(toolCallId, _toolName, isError, parentToolCallId) {
      const resolvedParentId = parentToolCallId ?? activeNested.get(toolCallId)?.parentToolCallId;
      if (resolvedParentId !== undefined) {
        activeNested.delete(toolCallId);
        pruneDescendantToolCalls(activeNested, toolCallId);
        if (!rememberCompleted(toolCallId)) return;
        recordNestedResult(isError);
      } else {
        activeOuter.delete(toolCallId);
        pruneDescendantToolCalls(activeNested, toolCallId);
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

        replayNestedToolCalls(entry.message.nestedCalls, {
          onPartial: () => {
            nestedPartial = true;
          },
          onCompleted: (call) => {
            recordNestedResult(call.status === "error");
          },
        });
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
  options?: { readonly cacheSupported?: boolean | undefined } | undefined,
): SessionUsageSnapshot {
  let turns = 0;
  const usage = createUsageAccumulator({ cacheSupported: options?.cacheSupported });

  for (const entry of entries) {
    if (entry.type === "usage") {
      usage.add(entry.usage, false);
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      turns += 1;
      usage.add(entry.message.usage, true);
    } else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.usage) {
      usage.add(entry.message.usage, false);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      usage.add(entry.usage, false);
    }
  }

  const totals = usage.snapshot();

  return {
    turns,
    input: totals.input,
    output: totals.output,
    cacheRead: totals.cacheRead,
    cacheWrite: totals.cacheWrite,
    cost: totals.cost,
    cacheHitRate: totals.cacheHitRate,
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
