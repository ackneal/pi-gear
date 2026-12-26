import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionEntryLike, UsageLike } from "./state.ts";

const MAX_TOOL_RECORDS = 500;
const MAX_TURN_RECORDS = 200;
const MAX_SEEN_IDS = 2048;
const MAX_INTERVALS = 1000;

export interface SessionMetricsIdentity {
  readonly sessionId?: string | undefined;
  readonly branchId?: string | undefined;
  readonly runId?: string | undefined;
  readonly memberId?: string | undefined;
  readonly workId?: string | undefined;
  readonly role?: string | undefined;
}

export type ToolOutcome = "success" | "error" | "aborted" | "blocked";

export interface ToolMetricRecord {
  readonly toolCallId: string;
  readonly parentToolCallId?: string | undefined;
  readonly toolName: string;
  readonly outcome: ToolOutcome;
  /** Authoritative execute() duration from Pi tool_execution_end.durationMs; absent when tool never ran. */
  readonly durationMs?: number | undefined;
  /** UTF-8 bytes of tool result content measured at tool_result hook boundary. */
  readonly resultBytes?: number | undefined;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
}

export interface TurnMetricRecord {
  readonly turnIndex: number;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly durationMs: number;
  /** Observed request-to-first-delta latency within this turn; undefined when no delta was observed. */
  readonly firstDeltaMs?: number | undefined;
  readonly toolCount: number;
  readonly nestedToolCount: number;
  readonly aborted: boolean;
}

export interface ToolBreakdownMetrics {
  readonly calls: number;
  readonly errors: number;
  readonly durationMs: number;
  readonly resultBytes: number;
}

export interface UsageMetricsSnapshot {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cost: number;
  /** Weighted session cache hit rate across cache-reporting turns; undefined when unavailable. */
  readonly cacheHitRate?: number | undefined;
  /** Most recent cache-reporting assistant turn hit rate; undefined when unavailable. */
  readonly latestCacheHitRate?: number | undefined;
  /** Internal denominator preserved for exact weighted aggregation across Main + children. */
  readonly cacheReportedPromptTokens: number;
  readonly cacheReportedReadTokens: number;
}

export interface SessionMetricsSnapshot {
  readonly identity: SessionMetricsIdentity;
  readonly wallTimeMs: number;
  readonly turns: number;
  readonly abortedTurns: number;
  readonly firstDeltaMs: {
    readonly count: number;
    readonly medianMs?: number | undefined;
    readonly maxMs?: number | undefined;
    readonly lastMs?: number | undefined;
  };
  readonly tools: {
    readonly outerTotal: number;
    readonly outerErrors: number;
    readonly outerAborted: number;
    readonly outerBlocked: number;
    readonly nestedTotal: number;
    readonly nestedErrors: number;
    readonly nestedAborted: number;
    readonly nestedBlocked: number;
    readonly nestedPartial: boolean;
    readonly cumulativeDurationMs: number;
    readonly criticalPathDurationMs: number;
    readonly resultBytesTotal: number;
    readonly nestedResultBytesTotal: number;
    readonly byTool: Readonly<Record<string, ToolBreakdownMetrics>>;
  };
  readonly usage: UsageMetricsSnapshot;
  readonly compactions: number;
  readonly retries: number;
  readonly truncated: boolean;
  readonly recentTurns: readonly TurnMetricRecord[];
  readonly recentTools: readonly ToolMetricRecord[];
}

export interface AggregatedMetricsSnapshot {
  readonly main?: SessionMetricsSnapshot | undefined;
  readonly children: Readonly<Record<string, SessionMetricsSnapshot>>;
  readonly totals: {
    readonly wallTimeMs: number;
    readonly turns: number;
    readonly abortedTurns: number;
    readonly outerTools: number;
    readonly outerToolErrors: number;
    readonly nestedTools: number;
    readonly nestedToolErrors: number;
    readonly nestedPartial: boolean;
    readonly cumulativeToolDurationMs: number;
    readonly resultBytesTotal: number;
    readonly nestedResultBytesTotal: number;
    readonly compactions: number;
    readonly retries: number;
    readonly usage: UsageMetricsSnapshot;
  };
}

interface ActiveToolState {
  readonly toolCallId: string;
  readonly parentToolCallId?: string | undefined;
  readonly toolName: string;
  readonly startedAtMs: number;
}

interface ActiveTurnState {
  readonly turnIndex: number;
  readonly startedAtMs: number;
  firstDeltaMs?: number | undefined;
  toolCount: number;
  nestedToolCount: number;
}

interface TimeInterval {
  readonly start: number;
  readonly end: number;
}

export function measureContentBytes(
  content: readonly { readonly type?: string; readonly text?: string; readonly data?: string }[] | undefined,
): number {
  if (!content || content.length === 0) return 0;
  let total = 0;
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string") {
      total += Buffer.byteLength(part.text, "utf8");
    } else if (part.type === "image" && typeof part.data === "string") {
      total += Buffer.byteLength(part.data, "utf8");
    }
  }
  return total;
}

export function computeCriticalPathMs(intervals: readonly TimeInterval[]): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals]
    .filter((iv) => iv.end >= iv.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length === 0) return 0;

  let total = 0;
  let curStart = sorted[0]!.start;
  let curEnd = sorted[0]!.end;

  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]!;
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      total += curEnd - curStart;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  total += curEnd - curStart;
  return total;
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export class SessionMetricsObserver {
  private identity: SessionMetricsIdentity;
  private readonly now: () => number;

  private agentStartedAtMs: number | undefined;
  private wallTimeMs = 0;
  private activeTurn: ActiveTurnState | undefined;
  private turnSeq = 0;
  private turns = 0;
  private abortedTurns = 0;

  private readonly firstDeltas: number[] = [];
  private firstDeltaCount = 0;
  private firstDeltaMaxMs: number | undefined;
  private firstDeltaLastMs: number | undefined;

  private readonly activeTools = new Map<string, ActiveToolState>();
  private readonly completedToolIds = new Set<string>();
  private readonly pendingResultBytes = new Map<string, number>();
  private readonly toolIntervals: TimeInterval[] = [];
  private readonly recentTools: ToolMetricRecord[] = [];
  private readonly recentTurns: TurnMetricRecord[] = [];
  private readonly byTool = new Map<string, { calls: number; errors: number; durationMs: number; resultBytes: number }>();

  private outerTotal = 0;
  private outerErrors = 0;
  private outerAborted = 0;
  private outerBlocked = 0;
  private nestedTotal = 0;
  private nestedErrors = 0;
  private nestedAborted = 0;
  private nestedBlocked = 0;
  private nestedPartial = false;
  private cumulativeDurationMs = 0;
  private resultBytesTotal = 0;
  private nestedResultBytesTotal = 0;

  private input = 0;
  private output = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private cost = 0;
  private cacheReportedPromptTokens = 0;
  private cacheReportedReadTokens = 0;
  private latestCacheHitRate: number | undefined;

  private compactions = 0;
  private retries = 0;
  private truncated = false;

  constructor(options: {
    readonly identity?: SessionMetricsIdentity | undefined;
    readonly now?: (() => number) | undefined;
  } = {}) {
    this.identity = { ...options.identity };
    this.now = options.now ?? (() => performance.now());
  }

  setIdentity(patch: Partial<SessionMetricsIdentity>): void {
    this.identity = { ...this.identity, ...patch };
  }

  onAgentStart(now = this.now()): void {
    if (this.agentStartedAtMs === undefined) {
      this.agentStartedAtMs = now;
    }
  }

  onAgentEnd(now = this.now()): void {
    if (this.agentStartedAtMs !== undefined) {
      this.wallTimeMs += Math.max(0, now - this.agentStartedAtMs);
      this.agentStartedAtMs = undefined;
    }
  }

  onTurnStart(now = this.now()): void {
    if (this.activeTurn) {
      this.onTurnEnd(true, now);
    }
    this.turnSeq += 1;
    this.activeTurn = {
      turnIndex: this.turnSeq,
      startedAtMs: now,
      toolCount: 0,
      nestedToolCount: 0,
    };
  }

  onTurnEnd(aborted = false, now = this.now()): void {
    const turn = this.activeTurn;
    this.activeTurn = undefined;
    if (!turn) return;

    this.turns += 1;
    if (aborted) this.abortedTurns += 1;

    const record: TurnMetricRecord = {
      turnIndex: turn.turnIndex,
      startedAtMs: turn.startedAtMs,
      finishedAtMs: now,
      durationMs: Math.max(0, now - turn.startedAtMs),
      ...(turn.firstDeltaMs !== undefined ? { firstDeltaMs: turn.firstDeltaMs } : {}),
      toolCount: turn.toolCount,
      nestedToolCount: turn.nestedToolCount,
      aborted,
    };
    this.pushBounded(this.recentTurns, record, MAX_TURN_RECORDS);
  }

  onMessageUpdate(
    event: { readonly assistantMessageEvent?: { readonly type?: string } | undefined },
    now = this.now(),
  ): void {
    if (!this.activeTurn || this.activeTurn.firstDeltaMs !== undefined) return;
    const type = event.assistantMessageEvent?.type;
    if (type !== "text_delta" && type !== "thinking_delta" && type !== "toolcall_delta") return;

    const deltaMs = Math.max(0, now - this.activeTurn.startedAtMs);
    this.activeTurn.firstDeltaMs = deltaMs;
    this.firstDeltaCount += 1;
    this.firstDeltaLastMs = deltaMs;
    if (this.firstDeltaMaxMs === undefined || deltaMs > this.firstDeltaMaxMs) {
      this.firstDeltaMaxMs = deltaMs;
    }
    this.pushBounded(this.firstDeltas, deltaMs, MAX_TURN_RECORDS);
  }

  onUsage(usage: UsageLike | undefined, isAssistantTurn: boolean): void {
    if (!usage) return;
    this.input += usage.input ?? 0;
    this.output += usage.output ?? 0;
    this.cacheRead += usage.cacheRead ?? 0;
    this.cacheWrite += usage.cacheWrite ?? 0;
    this.cost += usage.cost?.total ?? 0;

    if (!isAssistantTurn) return;
    const reportsCache = usage.cacheRead !== undefined || usage.cacheWrite !== undefined;
    if (!reportsCache) return;

    const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    if (promptTokens <= 0) return;

    this.cacheReportedPromptTokens += promptTokens;
    this.cacheReportedReadTokens += usage.cacheRead ?? 0;
    this.latestCacheHitRate = ((usage.cacheRead ?? 0) / promptTokens) * 100;
  }

  onToolCallBlocked(
    toolCallId: string,
    toolName: string,
    parentToolCallId?: string,
    now = this.now(),
  ): void {
    if (!this.rememberCompletedId(toolCallId)) return;
    this.activeTools.delete(toolCallId);

    if (parentToolCallId !== undefined) {
      this.nestedTotal += 1;
      this.nestedErrors += 1;
      this.nestedBlocked += 1;
      if (this.activeTurn) this.activeTurn.nestedToolCount += 1;
    } else {
      this.outerTotal += 1;
      this.outerErrors += 1;
      this.outerBlocked += 1;
      if (this.activeTurn) this.activeTurn.toolCount += 1;
    }

    this.addToolBreakdown(toolName, true, 0, 0);
    this.pushBounded(
      this.recentTools,
      {
        toolCallId,
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        toolName,
        outcome: "blocked",
        startedAtMs: now,
        finishedAtMs: now,
      },
      MAX_TOOL_RECORDS,
    );
  }

  onToolExecutionStart(
    event: {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly parentToolCallId?: string | undefined;
    },
    now = this.now(),
  ): void {
    if (this.completedToolIds.has(event.toolCallId)) return;
    this.activeTools.set(event.toolCallId, {
      toolCallId: event.toolCallId,
      ...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}),
      toolName: event.toolName,
      startedAtMs: now,
    });
  }

  onToolResult(event: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly parentToolCallId?: string | undefined;
    readonly content?: readonly { readonly type?: string; readonly text?: string; readonly data?: string }[] | undefined;
  }): void {
    const bytes = measureContentBytes(event.content);
    this.pendingResultBytes.set(event.toolCallId, bytes);
    if (this.pendingResultBytes.size > MAX_SEEN_IDS) {
      const oldest = this.pendingResultBytes.keys().next().value;
      if (oldest !== undefined) this.pendingResultBytes.delete(oldest);
    }
  }

  onToolExecutionEnd(
    event: {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly isError: boolean;
      readonly durationMs?: number | undefined;
      readonly parentToolCallId?: string | undefined;
      readonly aborted?: boolean | undefined;
    },
    now = this.now(),
  ): void {
    const active = this.activeTools.get(event.toolCallId);
    this.activeTools.delete(event.toolCallId);
    if (!this.rememberCompletedId(event.toolCallId)) return;

    const parentToolCallId = event.parentToolCallId ?? active?.parentToolCallId;
    const startedAtMs = active?.startedAtMs ?? now;
    const finishedAtMs = now;
    const durationMs = event.durationMs;
    const resultBytes = this.pendingResultBytes.get(event.toolCallId);
    this.pendingResultBytes.delete(event.toolCallId);

    const outcome: ToolOutcome = event.aborted
      ? "aborted"
      : event.isError
        ? "error"
        : "success";

    if (parentToolCallId !== undefined) {
      this.nestedTotal += 1;
      if (event.isError || event.aborted) this.nestedErrors += 1;
      if (event.aborted) this.nestedAborted += 1;
      if (resultBytes !== undefined) this.nestedResultBytesTotal += resultBytes;
      if (this.activeTurn) this.activeTurn.nestedToolCount += 1;
    } else {
      this.outerTotal += 1;
      if (event.isError || event.aborted) this.outerErrors += 1;
      if (event.aborted) this.outerAborted += 1;
      if (resultBytes !== undefined) this.resultBytesTotal += resultBytes;
      if (this.activeTurn) this.activeTurn.toolCount += 1;
    }

    if (durationMs !== undefined && durationMs >= 0) {
      this.cumulativeDurationMs += durationMs;
    }
    if (active !== undefined) {
      this.pushBounded(this.toolIntervals, { start: startedAtMs, end: finishedAtMs }, MAX_INTERVALS);
    }

    this.addToolBreakdown(
      event.toolName,
      outcome !== "success",
      durationMs ?? 0,
      resultBytes ?? 0,
    );

    this.pushBounded(
      this.recentTools,
      {
        toolCallId: event.toolCallId,
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        toolName: event.toolName,
        outcome,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(resultBytes !== undefined ? { resultBytes } : {}),
        startedAtMs,
        finishedAtMs,
      },
      MAX_TOOL_RECORDS,
    );
  }

  onCompaction(): void {
    this.compactions += 1;
  }

  onRetry(): void {
    this.retries += 1;
  }

  resetFromEntries(entries: readonly SessionEntryLike[]): void {
    this.activeTools.clear();
    this.completedToolIds.clear();
    this.pendingResultBytes.clear();
    this.toolIntervals.length = 0;
    this.recentTools.length = 0;
    this.recentTurns.length = 0;
    this.byTool.clear();
    this.firstDeltas.length = 0;

    this.turns = 0;
    this.abortedTurns = 0;
    this.firstDeltaCount = 0;
    this.firstDeltaMaxMs = undefined;
    this.firstDeltaLastMs = undefined;
    this.outerTotal = 0;
    this.outerErrors = 0;
    this.outerAborted = 0;
    this.outerBlocked = 0;
    this.nestedTotal = 0;
    this.nestedErrors = 0;
    this.nestedAborted = 0;
    this.nestedBlocked = 0;
    this.nestedPartial = false;
    this.cumulativeDurationMs = 0;
    this.resultBytesTotal = 0;
    this.nestedResultBytesTotal = 0;
    this.input = 0;
    this.output = 0;
    this.cacheRead = 0;
    this.cacheWrite = 0;
    this.cost = 0;
    this.cacheReportedPromptTokens = 0;
    this.cacheReportedReadTokens = 0;
    this.latestCacheHitRate = undefined;
    this.compactions = 0;
    this.retries = 0;
    this.truncated = false;

    for (const entry of entries) {
      if (entry.type === "usage") {
        this.onUsage(entry.usage, false);
      } else if (entry.type === "compaction") {
        this.compactions += 1;
        this.onUsage(entry.usage, false);
      } else if (entry.type === "branch_summary") {
        this.onUsage(entry.usage, false);
      } else if (entry.type === "message" && entry.message?.role === "assistant") {
        this.turns += 1;
        this.onUsage(entry.message.usage, true);
      } else if (entry.type === "message" && entry.message?.role === "toolResult") {
        if (entry.message.usage) {
          this.onUsage(entry.message.usage, false);
        }
        if (entry.message.toolName) {
          this.outerTotal += 1;
          const isError = Boolean(entry.message.isError);
          if (isError) this.outerErrors += 1;
          this.addToolBreakdown(entry.message.toolName, isError, 0, 0);

          const nested = entry.message.nestedCalls;
          if (nested) {
            if (nested.complete === false) this.nestedPartial = true;
            for (const call of nested.calls ?? []) {
              this.nestedTotal += 1;
              const callError = call.status === "error";
              if (callError) this.nestedErrors += 1;
              if (typeof call.durationMs === "number" && call.durationMs >= 0) {
                this.cumulativeDurationMs += call.durationMs;
              }
              if (call.name) {
                this.addToolBreakdown(call.name, callError, call.durationMs ?? 0, 0);
              }
            }
          }
        }
      }
    }
  }

  snapshot(now = this.now()): SessionMetricsSnapshot {
    const activeWall = this.agentStartedAtMs !== undefined
      ? Math.max(0, now - this.agentStartedAtMs)
      : 0;
    const cacheHitRate = this.cacheReportedPromptTokens > 0
      ? (this.cacheReportedReadTokens / this.cacheReportedPromptTokens) * 100
      : undefined;

    const byToolObj: Record<string, ToolBreakdownMetrics> = {};
    for (const [name, stats] of this.byTool.entries()) {
      byToolObj[name] = { ...stats };
    }

    return {
      identity: { ...this.identity },
      wallTimeMs: this.wallTimeMs + activeWall,
      turns: this.turns,
      abortedTurns: this.abortedTurns,
      firstDeltaMs: {
        count: this.firstDeltaCount,
        ...(this.firstDeltas.length > 0 ? { medianMs: median(this.firstDeltas) } : {}),
        ...(this.firstDeltaMaxMs !== undefined ? { maxMs: this.firstDeltaMaxMs } : {}),
        ...(this.firstDeltaLastMs !== undefined ? { lastMs: this.firstDeltaLastMs } : {}),
      },
      tools: {
        outerTotal: this.outerTotal,
        outerErrors: this.outerErrors,
        outerAborted: this.outerAborted,
        outerBlocked: this.outerBlocked,
        nestedTotal: this.nestedTotal,
        nestedErrors: this.nestedErrors,
        nestedAborted: this.nestedAborted,
        nestedBlocked: this.nestedBlocked,
        nestedPartial: this.nestedPartial,
        cumulativeDurationMs: this.cumulativeDurationMs,
        criticalPathDurationMs: computeCriticalPathMs(this.toolIntervals),
        resultBytesTotal: this.resultBytesTotal,
        nestedResultBytesTotal: this.nestedResultBytesTotal,
        byTool: byToolObj,
      },
      usage: {
        input: this.input,
        output: this.output,
        cacheRead: this.cacheRead,
        cacheWrite: this.cacheWrite,
        cost: this.cost,
        ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
        ...(this.latestCacheHitRate !== undefined ? { latestCacheHitRate: this.latestCacheHitRate } : {}),
        cacheReportedPromptTokens: this.cacheReportedPromptTokens,
        cacheReportedReadTokens: this.cacheReportedReadTokens,
      },
      compactions: this.compactions,
      retries: this.retries,
      truncated: this.truncated,
      recentTurns: this.recentTurns.map((t) => ({ ...t })),
      recentTools: this.recentTools.map((t) => ({ ...t })),
    };
  }

  toJsonlLine(now = this.now()): string {
    return JSON.stringify(this.snapshot(now));
  }

  private rememberCompletedId(toolCallId: string): boolean {
    if (this.completedToolIds.has(toolCallId)) return false;
    this.completedToolIds.add(toolCallId);
    if (this.completedToolIds.size > MAX_SEEN_IDS) {
      const oldest = this.completedToolIds.values().next().value;
      if (oldest !== undefined) this.completedToolIds.delete(oldest);
    }
    return true;
  }

  private addToolBreakdown(toolName: string, isError: boolean, durationMs: number, resultBytes: number): void {
    const existing = this.byTool.get(toolName);
    if (existing) {
      existing.calls += 1;
      if (isError) existing.errors += 1;
      existing.durationMs += Math.max(0, durationMs);
      existing.resultBytes += Math.max(0, resultBytes);
    } else {
      this.byTool.set(toolName, {
        calls: 1,
        errors: isError ? 1 : 0,
        durationMs: Math.max(0, durationMs),
        resultBytes: Math.max(0, resultBytes),
      });
    }
  }

  private pushBounded<T>(target: T[], item: T, limit: number): void {
    target.push(item);
    if (target.length > limit) {
      target.shift();
      this.truncated = true;
    }
  }
}

export class SessionMetricsAggregator {
  private mainSnapshot: SessionMetricsSnapshot | undefined;
  private readonly childSnapshots = new Map<string, SessionMetricsSnapshot>();

  setMain(snapshot: SessionMetricsSnapshot): void {
    this.mainSnapshot = snapshot;
  }

  setChild(childKey: string, snapshot: SessionMetricsSnapshot): void {
    this.childSnapshots.set(childKey, snapshot);
  }

  removeChild(childKey: string): void {
    this.childSnapshots.delete(childKey);
  }

  snapshot(): AggregatedMetricsSnapshot {
    const all: SessionMetricsSnapshot[] = [];
    if (this.mainSnapshot) all.push(this.mainSnapshot);
    const children: Record<string, SessionMetricsSnapshot> = {};
    for (const [key, value] of this.childSnapshots.entries()) {
      children[key] = value;
      all.push(value);
    }

    let wallTimeMs = 0;
    let turns = 0;
    let abortedTurns = 0;
    let outerTools = 0;
    let outerToolErrors = 0;
    let nestedTools = 0;
    let nestedToolErrors = 0;
    let nestedPartial = false;
    let cumulativeToolDurationMs = 0;
    let resultBytesTotal = 0;
    let nestedResultBytesTotal = 0;
    let compactions = 0;
    let retries = 0;
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let cost = 0;
    let cacheReportedPromptTokens = 0;
    let cacheReportedReadTokens = 0;

    for (const item of all) {
      wallTimeMs = Math.max(wallTimeMs, item.wallTimeMs);
      turns += item.turns;
      abortedTurns += item.abortedTurns;
      outerTools += item.tools.outerTotal;
      outerToolErrors += item.tools.outerErrors;
      nestedTools += item.tools.nestedTotal;
      nestedToolErrors += item.tools.nestedErrors;
      if (item.tools.nestedPartial) nestedPartial = true;
      cumulativeToolDurationMs += item.tools.cumulativeDurationMs;
      resultBytesTotal += item.tools.resultBytesTotal;
      nestedResultBytesTotal += item.tools.nestedResultBytesTotal;
      compactions += item.compactions;
      retries += item.retries;
      input += item.usage.input;
      output += item.usage.output;
      cacheRead += item.usage.cacheRead;
      cacheWrite += item.usage.cacheWrite;
      cost += item.usage.cost;
      cacheReportedPromptTokens += item.usage.cacheReportedPromptTokens;
      cacheReportedReadTokens += item.usage.cacheReportedReadTokens;
    }

    const cacheHitRate = cacheReportedPromptTokens > 0
      ? (cacheReportedReadTokens / cacheReportedPromptTokens) * 100
      : undefined;

    return {
      ...(this.mainSnapshot ? { main: this.mainSnapshot } : {}),
      children,
      totals: {
        wallTimeMs,
        turns,
        abortedTurns,
        outerTools,
        outerToolErrors,
        nestedTools,
        nestedToolErrors,
        nestedPartial,
        cumulativeToolDurationMs,
        resultBytesTotal,
        nestedResultBytesTotal,
        compactions,
        retries,
        usage: {
          input,
          output,
          cacheRead,
          cacheWrite,
          cost,
          ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
          cacheReportedPromptTokens,
          cacheReportedReadTokens,
        },
      },
    };
  }
}

export function attachSessionMetrics(
  pi: ExtensionAPI,
  observer: SessionMetricsObserver,
): void {
  pi.on("agent_start", () => {
    observer.onAgentStart();
  });

  pi.on("agent_end", () => {
    observer.onAgentEnd();
  });

  pi.on("turn_start", () => {
    observer.onTurnStart();
  });

  pi.on("turn_end", (event) => {
    const msg = (event as { message?: { stopReason?: string } }).message;
    observer.onTurnEnd(msg?.stopReason === "aborted");
  });

  pi.on("message_update", (event) => {
    observer.onMessageUpdate(event);
  });

  pi.on("message_end", (event) => {
    const message = event.message as { role?: string; usage?: UsageLike } | undefined;
    if (message?.role === "assistant") {
      observer.onUsage(message.usage, true);
    } else if (message?.role === "toolResult" && message.usage) {
      observer.onUsage(message.usage, false);
    }
  });

  pi.on("tool_execution_start", (event) => {
    observer.onToolExecutionStart(event);
  });

  pi.on("tool_result", (event) => {
    observer.onToolResult(event);
  });

  pi.on("tool_execution_end", (event) => {
    observer.onToolExecutionEnd(event);
  });

  pi.on("session_compact", () => {
    observer.onCompaction();
  });

  pi.on("session_tree", (_event, ctx) => {
    observer.resetFromEntries(ctx.sessionManager.getEntries() as readonly SessionEntryLike[]);
  });
}
