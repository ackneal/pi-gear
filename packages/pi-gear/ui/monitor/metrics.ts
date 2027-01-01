import type { AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createUsageAccumulator,
  modelSupportsCache,
  pruneDescendantToolCalls,
  readSessionEntries,
  replayNestedToolCalls,
  type ContentPartLike,
  type SessionEntryLike,
  type UsageAccumulator,
  type UsageLike,
} from "./state.ts";

const MAX_TOOL_RECORDS = 500;
const MAX_TURN_RECORDS = 200;
const MAX_SEEN_IDS = 2048;
const MAX_INTERVALS = 1000;
const MAX_BY_TOOL_ENTRIES = 256;
const MAX_CHILD_OBSERVERS = 64;

export interface SessionMetricsIdentity {
  readonly sessionId?: string | undefined;
  readonly branchId?: string | undefined;
  readonly runId?: string | undefined;
  readonly memberId?: string | undefined;
  readonly workId?: string | undefined;
  readonly role?: string | undefined;
}

export type ToolOutcome = "success" | "error" | "blocked";
export type UsageSource = "assistant" | "toolResult" | "other";

export interface TimeInterval {
  readonly start: number;
  readonly end: number;
}

export interface ToolMetricRecord {
  readonly toolCallId: string;
  readonly parentToolCallId?: string | undefined;
  readonly toolName: string;
  readonly outcome: ToolOutcome;
  /** Authoritative execute() duration from Pi tool_execution_end.durationMs; absent when tool never ran. */
  readonly durationMs?: number | undefined;
  /** UTF-8 bytes of tool result content measured at tool_result hook boundary or pre-execution result. */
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
  /** Internal denominator preserved for exact weighted aggregation across benchmark trials. */
  readonly cacheReportedPromptTokens: number;
  readonly cacheReportedReadTokens: number;
}

export interface SessionMetricsSnapshot {
  readonly identity: SessionMetricsIdentity;
  readonly wallTimeMs: number;
  readonly activeSpans?: readonly TimeInterval[] | undefined;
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
    readonly outerBlocked: number;
    readonly nestedTotal: number;
    readonly nestedErrors: number;
    readonly nestedBlocked: number;
    readonly nestedPartial: boolean;
    readonly cumulativeDurationMs: number;
    readonly nestedCumulativeDurationMs: number;
    readonly criticalPathDurationMs: number;
    readonly resultBytesTotal: number;
    readonly nestedResultBytesTotal: number;
    readonly byTool: Readonly<Record<string, ToolBreakdownMetrics>>;
    readonly byNestedTool: Readonly<Record<string, ToolBreakdownMetrics>>;
  };
  readonly usage: UsageMetricsSnapshot;
  readonly compactions: number;
  /** Number of provider auto-retry attempts started (`auto_retry_start` events). */
  readonly retries: number;
  /** Number of retry sequences that ended unsuccessfully (`auto_retry_end` with `success === false`). */
  readonly failedRetries: number;
  readonly truncated: boolean;
  readonly recentTurns: readonly TurnMetricRecord[];
  readonly recentTools: readonly ToolMetricRecord[];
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

interface MutableToolBreakdown {
  calls: number;
  errors: number;
  durationMs: number;
  resultBytes: number;
}

export function measureContentBytes(
  content: readonly ContentPartLike[] | undefined,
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

function extractResultContent(result: unknown): readonly ContentPartLike[] | undefined {
  if (!result || typeof result !== "object") return undefined;
  const content = (result as { content?: unknown }).content;
  return Array.isArray(content) ? (content as readonly ContentPartLike[]) : undefined;
}

function extractFirstText(content: readonly ContentPartLike[] | undefined): string | undefined {
  if (!content) return undefined;
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      return part.text;
    }
  }
  return undefined;
}

/**
 * Classifies a completed tool call consistently across live `tool_execution_end` and transcript replay.
 *
 * Pi 1.11.0 leaves `durationMs` undefined whenever `execute()` never ran (pre-execution abort,
 * schema validation failure, missing tool, or `beforeToolCall` policy block). Known Pi pre-execution
 * abort/validation/missing-tool messages are classified as `"error"` rather than `"blocked"`.
 */
function classifyToolOutcome(
  isError: boolean,
  durationMs: number | undefined,
  content: readonly ContentPartLike[] | undefined,
): ToolOutcome {
  if (!isError) return "success";
  if (durationMs !== undefined) return "error";

  const text = extractFirstText(content)?.trim();
  if (
    text !== undefined
    && (
      text === "Operation aborted"
      || /^Validation failed for tool\b/.test(text)
      || /^Tool\s+(?:"[^"]+"|\S+)\s+not found\b/.test(text)
    )
  ) {
    return "error";
  }
  return "blocked";
}

function mergeTimeIntervals(intervals: readonly TimeInterval[]): TimeInterval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals]
    .filter((iv) => iv.end >= iv.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length === 0) return [];

  const merged: TimeInterval[] = [];
  let curStart = sorted[0]!.start;
  let curEnd = sorted[0]!.end;

  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]!;
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      merged.push({ start: curStart, end: curEnd });
      curStart = next.start;
      curEnd = next.end;
    }
  }
  merged.push({ start: curStart, end: curEnd });
  return merged;
}

export function computeCriticalPathMs(intervals: readonly TimeInterval[]): number {
  let total = 0;
  for (const iv of mergeTimeIntervals(intervals)) {
    total += iv.end - iv.start;
  }
  return total;
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function snapshotBreakdownMap(
  source: ReadonlyMap<string, MutableToolBreakdown>,
): Record<string, ToolBreakdownMetrics> {
  const out: Record<string, ToolBreakdownMetrics> = {};
  for (const [name, stats] of source.entries()) {
    out[name] = { ...stats };
  }
  return out;
}

export class SessionMetricsObserver {
  private identity: SessionMetricsIdentity;
  private readonly now: () => number;
  private readonly includeToolResultUsage: boolean;
  private readonly explicitCacheSupported: boolean | undefined;
  private modelCacheSupported = false;
  private readonly usage: UsageAccumulator;

  private agentStartedAtMs: number | undefined;
  private wallTimeMs = 0;
  private readonly agentSpans: TimeInterval[] = [];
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
  private completedCriticalPathMs = 0;
  private readonly recentTools: ToolMetricRecord[] = [];
  private readonly recentTurns: TurnMetricRecord[] = [];
  private readonly byTool = new Map<string, MutableToolBreakdown>();
  private readonly byNestedTool = new Map<string, MutableToolBreakdown>();

  private outerTotal = 0;
  private outerErrors = 0;
  private outerBlocked = 0;
  private nestedTotal = 0;
  private nestedErrors = 0;
  private nestedBlocked = 0;
  private nestedPartial = false;
  private cumulativeDurationMs = 0;
  private nestedCumulativeDurationMs = 0;
  private resultBytesTotal = 0;
  private nestedResultBytesTotal = 0;

  private compactions = 0;
  private retries = 0;
  private failedRetries = 0;
  private truncated = false;

  constructor(options: {
    readonly identity?: SessionMetricsIdentity | undefined;
    readonly now?: (() => number) | undefined;
    /** Include usage reported on toolResult messages (default: true). */
    readonly includeToolResultUsage?: boolean | undefined;
    /** Explicit hint that the active provider/model supports prompt caching. */
    readonly cacheSupported?: boolean | undefined;
  } = {}) {
    this.identity = { ...options.identity };
    this.now = options.now ?? (() => performance.now());
    this.includeToolResultUsage = options.includeToolResultUsage ?? true;
    this.explicitCacheSupported = options.cacheSupported;
    this.usage = createUsageAccumulator({ cacheSupported: this.effectiveCacheSupported() });
  }

  setIdentity(patch: Partial<SessionMetricsIdentity>): void {
    const next: Record<string, string | undefined> = { ...this.identity };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    this.identity = next as SessionMetricsIdentity;
  }

  private effectiveCacheSupported(): boolean {
    return this.explicitCacheSupported ?? this.modelCacheSupported;
  }

  setModelCacheSupported(supported: boolean): void {
    this.modelCacheSupported = supported;
    if (this.explicitCacheSupported === undefined) {
      this.usage.setCacheSupported(supported);
    }
  }

  onAgentStart(now = this.now()): void {
    if (this.agentStartedAtMs === undefined) {
      this.agentStartedAtMs = now;
    }
  }

  onAgentEnd(now = this.now()): void {
    if (this.activeTurn) {
      this.onTurnEnd(true, now);
    } else if (this.toolIntervals.length > 0) {
      this.completedCriticalPathMs += computeCriticalPathMs(this.toolIntervals);
      this.toolIntervals.length = 0;
    }

    if (this.agentStartedAtMs !== undefined) {
      const end = Math.max(this.agentStartedAtMs, now);
      this.wallTimeMs += end - this.agentStartedAtMs;
      this.recordAgentSpan({ start: this.agentStartedAtMs, end });
      this.agentStartedAtMs = undefined;
    }
    this.clearActive();
  }

  clearActive(): void {
    this.activeTools.clear();
    this.pendingResultBytes.clear();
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
    if (this.toolIntervals.length > 0) {
      this.completedCriticalPathMs += computeCriticalPathMs(this.toolIntervals);
      this.toolIntervals.length = 0;
    }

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

  onUsage(usage: UsageLike | undefined, source: boolean | UsageSource): void {
    if (!usage) return;
    if (source === "toolResult" && !this.includeToolResultUsage) return;
    const isAssistantTurn = source === true || source === "assistant";
    this.usage.add(usage, isAssistantTurn);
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
    readonly content?: readonly ContentPartLike[] | undefined;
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
      readonly result?: unknown;
    },
    now = this.now(),
  ): void {
    const active = this.activeTools.get(event.toolCallId);
    this.activeTools.delete(event.toolCallId);
    const parentToolCallId = event.parentToolCallId ?? active?.parentToolCallId;

    pruneDescendantToolCalls(this.activeTools, event.toolCallId, (id) => {
      this.pendingResultBytes.delete(id);
    });

    if (!this.rememberCompletedId(event.toolCallId)) return;

    const startedAtMs = active?.startedAtMs ?? now;
    const finishedAtMs = now;
    const durationMs = event.durationMs;
    const fallbackContent = extractResultContent(event.result);
    let resultBytes = this.pendingResultBytes.get(event.toolCallId);
    this.pendingResultBytes.delete(event.toolCallId);
    if (resultBytes === undefined && fallbackContent !== undefined) {
      resultBytes = measureContentBytes(fallbackContent);
    }

    const outcome = classifyToolOutcome(event.isError, durationMs, fallbackContent);
    const isBlocked = outcome === "blocked";

    if (parentToolCallId !== undefined) {
      this.nestedTotal += 1;
      if (event.isError) this.nestedErrors += 1;
      if (isBlocked) this.nestedBlocked += 1;
      if (durationMs !== undefined && durationMs >= 0) {
        this.nestedCumulativeDurationMs += durationMs;
      }
      if (resultBytes !== undefined) this.nestedResultBytesTotal += resultBytes;
      if (this.activeTurn) this.activeTurn.nestedToolCount += 1;
      this.addToolBreakdown(
        this.byNestedTool,
        event.toolName,
        outcome !== "success",
        durationMs ?? 0,
        resultBytes ?? 0,
      );
    } else {
      this.outerTotal += 1;
      if (event.isError) this.outerErrors += 1;
      if (isBlocked) this.outerBlocked += 1;
      if (durationMs !== undefined && durationMs >= 0) {
        this.cumulativeDurationMs += durationMs;
      }
      if (active !== undefined && durationMs !== undefined) {
        if (this.toolIntervals.length >= MAX_INTERVALS) {
          this.completedCriticalPathMs += computeCriticalPathMs(this.toolIntervals);
          this.toolIntervals.length = 0;
        }
        this.toolIntervals.push({ start: startedAtMs, end: finishedAtMs });
      }
      if (resultBytes !== undefined) this.resultBytesTotal += resultBytes;
      if (this.activeTurn) this.activeTurn.toolCount += 1;
      this.addToolBreakdown(
        this.byTool,
        event.toolName,
        outcome !== "success",
        durationMs ?? 0,
        resultBytes ?? 0,
      );
    }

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

  onCompaction(usage?: UsageLike): void {
    this.compactions += 1;
    if (usage) {
      this.onUsage(usage, "other");
    }
  }

  onRetryStart(): void {
    this.retries += 1;
  }

  onRetryEnd(success: boolean): void {
    if (!success) {
      this.failedRetries += 1;
    }
  }

  resetFromEntries(
    entries: readonly SessionEntryLike[],
    options?: { readonly cacheSupported?: boolean | undefined },
  ): void {
    this.agentStartedAtMs = undefined;
    this.wallTimeMs = 0;
    this.agentSpans.length = 0;
    this.activeTurn = undefined;
    this.turnSeq = 0;
    this.completedCriticalPathMs = 0;
    this.nestedCumulativeDurationMs = 0;

    this.activeTools.clear();
    this.completedToolIds.clear();
    this.pendingResultBytes.clear();
    this.toolIntervals.length = 0;
    this.recentTools.length = 0;
    this.recentTurns.length = 0;
    this.byTool.clear();
    this.byNestedTool.clear();
    this.firstDeltas.length = 0;

    this.turns = 0;
    this.abortedTurns = 0;
    this.firstDeltaCount = 0;
    this.firstDeltaMaxMs = undefined;
    this.firstDeltaLastMs = undefined;
    this.outerTotal = 0;
    this.outerErrors = 0;
    this.outerBlocked = 0;
    this.nestedTotal = 0;
    this.nestedErrors = 0;
    this.nestedBlocked = 0;
    this.nestedPartial = false;
    this.cumulativeDurationMs = 0;
    this.resultBytesTotal = 0;
    this.nestedResultBytesTotal = 0;
    this.usage.reset(options?.cacheSupported ?? this.effectiveCacheSupported());
    this.compactions = 0;
    this.retries = 0;
    this.failedRetries = 0;
    this.truncated = false;

    for (const entry of entries) {
      if (entry.type === "usage") {
        this.onUsage(entry.usage, "other");
      } else if (entry.type === "compaction") {
        this.onCompaction(entry.usage);
      } else if (entry.type === "branch_summary") {
        this.onUsage(entry.usage, "other");
      } else if (entry.type === "message" && entry.message?.role === "assistant") {
        this.turns += 1;
        if (entry.message.stopReason === "aborted") {
          this.abortedTurns += 1;
        }
        this.onUsage(entry.message.usage, "assistant");
      } else if (entry.type === "message" && entry.message?.role === "toolResult") {
        if (entry.message.usage) {
          this.onUsage(entry.message.usage, "toolResult");
        }
        if (entry.message.toolName) {
          this.outerTotal += 1;
          const isError = Boolean(entry.message.isError);
          const durationMs =
            typeof entry.message.durationMs === "number" && entry.message.durationMs >= 0
              ? entry.message.durationMs
              : undefined;
          const content = Array.isArray(entry.message.content) ? entry.message.content : undefined;
          const resultBytes = content ? measureContentBytes(content) : 0;
          const outcome = classifyToolOutcome(isError, durationMs, content);

          if (isError) this.outerErrors += 1;
          if (outcome === "blocked") this.outerBlocked += 1;
          if (durationMs !== undefined) this.cumulativeDurationMs += durationMs;
          this.resultBytesTotal += resultBytes;
          this.addToolBreakdown(
            this.byTool,
            entry.message.toolName,
            isError,
            durationMs ?? 0,
            resultBytes,
          );

          replayNestedToolCalls(entry.message.nestedCalls, {
            onPartial: () => {
              this.nestedPartial = true;
            },
            onCompleted: (call) => {
              this.nestedTotal += 1;
              const callError = call.status === "error";
              if (callError) this.nestedErrors += 1;
              const callDuration =
                typeof call.durationMs === "number" && call.durationMs >= 0 ? call.durationMs : 0;
              this.nestedCumulativeDurationMs += callDuration;
              if (call.name) {
                this.addToolBreakdown(this.byNestedTool, call.name, callError, callDuration, 0);
              }
            },
          });
        }
      }
    }
  }

  snapshot(now = this.now()): SessionMetricsSnapshot {
    const activeWall = this.agentStartedAtMs !== undefined
      ? Math.max(0, now - this.agentStartedAtMs)
      : 0;
    const activeSpans: TimeInterval[] = this.agentSpans.map((span) => ({ ...span }));
    if (this.agentStartedAtMs !== undefined) {
      activeSpans.push({ start: this.agentStartedAtMs, end: Math.max(this.agentStartedAtMs, now) });
    }
    const usage = this.usage.snapshot();

    return {
      identity: { ...this.identity },
      wallTimeMs: this.wallTimeMs + activeWall,
      ...(activeSpans.length > 0 ? { activeSpans } : {}),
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
        outerBlocked: this.outerBlocked,
        nestedTotal: this.nestedTotal,
        nestedErrors: this.nestedErrors,
        nestedBlocked: this.nestedBlocked,
        nestedPartial: this.nestedPartial,
        cumulativeDurationMs: this.cumulativeDurationMs,
        nestedCumulativeDurationMs: this.nestedCumulativeDurationMs,
        criticalPathDurationMs: this.completedCriticalPathMs + computeCriticalPathMs(this.toolIntervals),
        resultBytesTotal: this.resultBytesTotal,
        nestedResultBytesTotal: this.nestedResultBytesTotal,
        byTool: snapshotBreakdownMap(this.byTool),
        byNestedTool: snapshotBreakdownMap(this.byNestedTool),
      },
      usage: {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        cost: usage.cost,
        ...(usage.cacheHitRate !== undefined ? { cacheHitRate: usage.cacheHitRate } : {}),
        ...(usage.latestCacheHitRate !== undefined
          ? { latestCacheHitRate: usage.latestCacheHitRate }
          : {}),
        cacheReportedPromptTokens: usage.cacheReportedPromptTokens,
        cacheReportedReadTokens: usage.cacheReportedReadTokens,
      },
      compactions: this.compactions,
      retries: this.retries,
      failedRetries: this.failedRetries,
      truncated: this.truncated,
      recentTurns: this.recentTurns.map((t) => ({ ...t })),
      recentTools: this.recentTools.map((t) => ({ ...t })),
    };
  }

  private recordAgentSpan(span: TimeInterval): void {
    const prev = this.agentSpans[this.agentSpans.length - 1];
    if (prev && span.start <= prev.end) {
      this.agentSpans[this.agentSpans.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, span.end),
      };
      return;
    }
    this.pushBounded(this.agentSpans, span, MAX_TURN_RECORDS);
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

  private addToolBreakdown(
    target: Map<string, MutableToolBreakdown>,
    toolName: string,
    isError: boolean,
    durationMs: number,
    resultBytes: number,
  ): void {
    const existing = target.get(toolName);
    if (existing) {
      existing.calls += 1;
      if (isError) existing.errors += 1;
      existing.durationMs += Math.max(0, durationMs);
      existing.resultBytes += Math.max(0, resultBytes);
      return;
    }
    if (target.size >= MAX_BY_TOOL_ENTRIES) {
      this.truncated = true;
      return;
    }
    target.set(toolName, {
      calls: 1,
      errors: isError ? 1 : 0,
      durationMs: Math.max(0, durationMs),
      resultBytes: Math.max(0, resultBytes),
    });
  }

  private pushBounded<T>(target: T[], item: T, limit: number): void {
    target.push(item);
    if (target.length > limit) {
      target.shift();
      this.truncated = true;
    }
  }
}

interface SessionManagerIdentityLike {
  readonly getSessionId?: (() => string | undefined) | undefined;
  readonly getLeafId?: (() => string | null | undefined) | undefined;
}

function attachSessionMetricsInternal(
  pi: ExtensionAPI,
  getObserver: () => SessionMetricsObserver,
): () => void {
  let active = true;

  const syncModelCacheSupport = (
    observer: SessionMetricsObserver,
    ctx?: {
      readonly model?: {
        readonly cost?: {
          readonly cacheRead?: number | undefined;
          readonly cacheWrite?: number | undefined;
        } | undefined;
      } | undefined;
    },
  ) => {
    if (ctx?.model !== undefined) {
      observer.setModelCacheSupported(modelSupportsCache(ctx.model));
    }
  };

  const syncSessionIdentity = (
    observer: SessionMetricsObserver,
    ctx?: { readonly sessionManager?: unknown },
  ) => {
    const sm = ctx?.sessionManager as SessionManagerIdentityLike | undefined;
    const patch: Record<string, string | undefined> = {};
    let hasPatch = false;
    if (typeof sm?.getSessionId === "function") {
      patch.sessionId = sm.getSessionId();
      hasPatch = true;
    }
    if (typeof sm?.getLeafId === "function") {
      patch.branchId = sm.getLeafId() ?? undefined;
      hasPatch = true;
    }
    if (hasPatch) {
      observer.setIdentity(patch as Partial<SessionMetricsIdentity>);
    }
  };

  const unsubscribers: Array<() => void> = [];
  const register = (unsub: unknown): void => {
    if (typeof unsub === "function") {
      unsubscribers.push(unsub as () => void);
    }
  };

  register(pi.on("session_start", (_event, ctx) => {
    if (!active) return;
    const observer = getObserver();
    syncModelCacheSupport(observer, ctx);
    syncSessionIdentity(observer, ctx);
    observer.resetFromEntries(readSessionEntries(ctx.sessionManager));
  }));

  register(pi.on("agent_start", () => {
    if (!active) return;
    getObserver().onAgentStart();
  }));

  register(pi.on("agent_end", () => {
    if (!active) return;
    getObserver().onAgentEnd();
  }));

  register(pi.on("turn_start", () => {
    if (!active) return;
    getObserver().onTurnStart();
  }));

  register(pi.on("turn_end", (event) => {
    if (!active) return;
    const msg = (event as { message?: { stopReason?: string } }).message;
    getObserver().onTurnEnd(msg?.stopReason === "aborted");
  }));

  register(pi.on("message_update", (event) => {
    if (!active) return;
    getObserver().onMessageUpdate(event);
  }));

  register(pi.on("message_end", (event, ctx) => {
    if (!active) return;
    const observer = getObserver();
    syncModelCacheSupport(observer, ctx);
    const message = event.message as { role?: string; usage?: UsageLike } | undefined;
    if (message?.role === "assistant") {
      observer.onUsage(message.usage, "assistant");
    } else if (message?.role === "toolResult" && message.usage) {
      observer.onUsage(message.usage, "toolResult");
    }
  }));

  register(pi.on("tool_execution_start", (event) => {
    if (!active) return;
    getObserver().onToolExecutionStart(event);
  }));

  register(pi.on("tool_result", (event) => {
    if (!active) return;
    getObserver().onToolResult(event);
  }));

  register(pi.on("tool_execution_end", (event) => {
    if (!active) return;
    getObserver().onToolExecutionEnd(event);
  }));

  register(pi.on("session_compact", (event) => {
    if (!active) return;
    getObserver().onCompaction(event?.compactionEntry?.usage);
  }));

  register(pi.on("session_tree", (_event, ctx) => {
    if (!active) return;
    const observer = getObserver();
    syncModelCacheSupport(observer, ctx);
    syncSessionIdentity(observer, ctx);
    observer.resetFromEntries(readSessionEntries(ctx.sessionManager));
  }));

  return () => {
    if (!active) return;
    active = false;
    for (const unsub of unsubscribers.splice(0, unsubscribers.length)) {
      unsub();
    }
  };
}

export function attachSessionMetrics(
  pi: ExtensionAPI,
  observer: SessionMetricsObserver,
): () => void {
  return attachSessionMetricsInternal(pi, () => observer);
}

/** Records provider retry events from an AgentSessionEvent stream without duplicating ExtensionAPI hooks. */
export function observeRetryEvent(
  observer: SessionMetricsObserver,
  event: Pick<AgentSessionEvent, "type"> & { readonly success?: boolean },
): void {
  if (event.type === "auto_retry_start") {
    observer.onRetryStart();
  } else if (event.type === "auto_retry_end") {
    observer.onRetryEnd(Boolean(event.success));
  }
}

/** Observes a full AgentSessionEvent stream when ExtensionAPI hooks are not attached to the same observer. */
export function observeAgentSessionEvent(
  observer: SessionMetricsObserver,
  event: AgentSessionEvent,
  now?: number,
): void {
  switch (event.type) {
    case "agent_start":
      observer.onAgentStart(now);
      return;
    case "agent_end":
      observer.onAgentEnd(now);
      return;
    case "turn_start":
      observer.onTurnStart(now);
      return;
    case "turn_end": {
      const msg = event.message as { stopReason?: string } | undefined;
      observer.onTurnEnd(msg?.stopReason === "aborted", now);
      return;
    }
    case "message_update":
      observer.onMessageUpdate(event, now);
      return;
    case "message_end": {
      const msg = event.message as { role?: string; usage?: UsageLike } | undefined;
      if (msg?.role === "assistant") {
        observer.onUsage(msg.usage, "assistant");
      } else if (msg?.role === "toolResult" && msg.usage) {
        observer.onUsage(msg.usage, "toolResult");
      }
      return;
    }
    case "tool_execution_start": {
      const parentToolCallId = "parentToolCallId" in event
        ? (event as { parentToolCallId?: string }).parentToolCallId
        : undefined;
      observer.onToolExecutionStart(
        {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        },
        now,
      );
      return;
    }
    case "tool_execution_end": {
      const parentToolCallId = "parentToolCallId" in event
        ? (event as { parentToolCallId?: string }).parentToolCallId
        : undefined;
      observer.onToolExecutionEnd(
        {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          isError: event.isError,
          durationMs: event.durationMs,
          result: event.result,
          ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        },
        now,
      );
      return;
    }
    case "compaction_end":
      if (!event.aborted && event.result !== undefined) {
        observer.onCompaction(event.result.usage);
      }
      return;
    case "auto_retry_start":
    case "auto_retry_end":
      observeRetryEvent(observer, event);
      return;
  }
}

export interface AggregatedSessionMetricsSnapshot {
  /** Merged active wall-clock duration across Main and parallel child sessions (never sums overlapping spans). */
  readonly wallTimeMs: number;
  /** Sum of individual session wall-clock durations across Main and children. */
  readonly cumulativeWallTimeMs: number;
  readonly sessionCount: number;
  readonly turns: number;
  readonly abortedTurns: number;
  readonly tools: {
    readonly outerTotal: number;
    readonly outerErrors: number;
    readonly outerBlocked: number;
    readonly nestedTotal: number;
    readonly nestedErrors: number;
    readonly nestedBlocked: number;
    readonly nestedPartial: boolean;
    readonly cumulativeDurationMs: number;
    readonly nestedCumulativeDurationMs: number;
    /** Sum of each session's per-turn critical path duration (raw tool intervals are not retained across snapshots). */
    readonly criticalPathDurationMs: number;
    readonly resultBytesTotal: number;
    readonly nestedResultBytesTotal: number;
    readonly byTool: Readonly<Record<string, ToolBreakdownMetrics>>;
    readonly byNestedTool: Readonly<Record<string, ToolBreakdownMetrics>>;
  };
  readonly usage: UsageMetricsSnapshot;
  readonly compactions: number;
  readonly retries: number;
  readonly failedRetries: number;
  readonly truncated: boolean;
  readonly main?: SessionMetricsSnapshot | undefined;
  readonly children: readonly SessionMetricsSnapshot[];
}

function mergeBreakdowns(
  target: Map<string, MutableToolBreakdown>,
  source: Readonly<Record<string, ToolBreakdownMetrics>>,
  onTruncate: () => void,
): void {
  for (const [name, stats] of Object.entries(source)) {
    const existing = target.get(name);
    if (existing) {
      existing.calls += stats.calls;
      existing.errors += stats.errors;
      existing.durationMs += stats.durationMs;
      existing.resultBytes += stats.resultBytes;
      continue;
    }
    if (target.size >= MAX_BY_TOOL_ENTRIES) {
      onTruncate();
      continue;
    }
    target.set(name, { ...stats });
  }
}

/**
 * Aggregates Main and in-memory child session snapshots without relying on Main JSONL
 * or double-counting overlapping wall time across parallel sessions.
 */
export function aggregateSessionMetrics(options: {
  readonly main?: SessionMetricsSnapshot | undefined;
  readonly children?: readonly SessionMetricsSnapshot[] | undefined;
  readonly truncated?: boolean | undefined;
}): AggregatedSessionMetricsSnapshot {
  const children = options.children ? [...options.children] : [];
  const all: SessionMetricsSnapshot[] = [
    ...(options.main ? [options.main] : []),
    ...children,
  ];

  const spans: TimeInterval[] = [];
  let cumulativeWallTimeMs = 0;
  let maxWallTimeMs = 0;
  let turns = 0;
  let abortedTurns = 0;
  let outerTotal = 0;
  let outerErrors = 0;
  let outerBlocked = 0;
  let nestedTotal = 0;
  let nestedErrors = 0;
  let nestedBlocked = 0;
  let nestedPartial = false;
  let cumulativeDurationMs = 0;
  let nestedCumulativeDurationMs = 0;
  let criticalPathDurationMs = 0;
  let resultBytesTotal = 0;
  let nestedResultBytesTotal = 0;
  const byTool = new Map<string, MutableToolBreakdown>();
  const byNestedTool = new Map<string, MutableToolBreakdown>();

  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let cacheReportedPromptTokens = 0;
  let cacheReportedReadTokens = 0;

  let compactions = 0;
  let retries = 0;
  let failedRetries = 0;
  let truncated = Boolean(options.truncated);
  const markTruncated = () => { truncated = true; };

  for (const snap of all) {
    cumulativeWallTimeMs += snap.wallTimeMs;
    if (snap.wallTimeMs > maxWallTimeMs) maxWallTimeMs = snap.wallTimeMs;
    if (snap.activeSpans && snap.activeSpans.length > 0) {
      for (const span of snap.activeSpans) spans.push(span);
    }

    turns += snap.turns;
    abortedTurns += snap.abortedTurns;

    outerTotal += snap.tools.outerTotal;
    outerErrors += snap.tools.outerErrors;
    outerBlocked += snap.tools.outerBlocked;
    nestedTotal += snap.tools.nestedTotal;
    nestedErrors += snap.tools.nestedErrors;
    nestedBlocked += snap.tools.nestedBlocked;
    if (snap.tools.nestedPartial) nestedPartial = true;
    cumulativeDurationMs += snap.tools.cumulativeDurationMs;
    nestedCumulativeDurationMs += snap.tools.nestedCumulativeDurationMs;
    criticalPathDurationMs += snap.tools.criticalPathDurationMs;
    resultBytesTotal += snap.tools.resultBytesTotal;
    nestedResultBytesTotal += snap.tools.nestedResultBytesTotal;
    mergeBreakdowns(byTool, snap.tools.byTool, markTruncated);
    mergeBreakdowns(byNestedTool, snap.tools.byNestedTool, markTruncated);

    input += snap.usage.input;
    output += snap.usage.output;
    cacheRead += snap.usage.cacheRead;
    cacheWrite += snap.usage.cacheWrite;
    cost += snap.usage.cost;
    cacheReportedPromptTokens += snap.usage.cacheReportedPromptTokens;
    cacheReportedReadTokens += snap.usage.cacheReportedReadTokens;

    compactions += snap.compactions;
    retries += snap.retries;
    failedRetries += snap.failedRetries;
    if (snap.truncated) truncated = true;
  }

  const mergedSpanMs = spans.length > 0 ? computeCriticalPathMs(spans) : 0;
  const wallTimeMs = Math.min(cumulativeWallTimeMs, Math.max(maxWallTimeMs, mergedSpanMs));
  const cacheHitRate = cacheReportedPromptTokens > 0
    ? (cacheReportedReadTokens / cacheReportedPromptTokens) * 100
    : undefined;

  return {
    wallTimeMs,
    cumulativeWallTimeMs,
    sessionCount: all.length,
    turns,
    abortedTurns,
    tools: {
      outerTotal,
      outerErrors,
      outerBlocked,
      nestedTotal,
      nestedErrors,
      nestedBlocked,
      nestedPartial,
      cumulativeDurationMs,
      nestedCumulativeDurationMs,
      criticalPathDurationMs,
      resultBytesTotal,
      nestedResultBytesTotal,
      byTool: snapshotBreakdownMap(byTool),
      byNestedTool: snapshotBreakdownMap(byNestedTool),
    },
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      cost,
      ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
      ...(options.main?.usage.latestCacheHitRate !== undefined
        ? { latestCacheHitRate: options.main.usage.latestCacheHitRate }
        : {}),
      cacheReportedPromptTokens,
      cacheReportedReadTokens,
    },
    compactions,
    retries,
    failedRetries,
    truncated,
    ...(options.main ? { main: options.main } : {}),
    children,
  };
}

export interface ChildSessionMetricsHandle {
  readonly observer: SessionMetricsObserver;
  attachExtension(childPi: ExtensionAPI): () => void;
  observeEvent(event: AgentSessionEvent, now?: number): void;
}

/**
 * Session-scoped opt-in collector wiring one Main observer and bounded in-process child
 * observers (keyed by #40 runId + memberId) into one aggregated snapshot without double-counting.
 */
export class SessionMetricsCollector {
  private readonly now: (() => number) | undefined;
  private readonly cacheSupported: boolean | undefined;
  private readonly maxChildObservers: number;
  private mainObserver: SessionMetricsObserver | undefined;
  private readonly children = new Map<string, SessionMetricsObserver>();
  private readonly childIdentities = new Map<string, SessionMetricsIdentity>();
  private readonly childExtensionAttachments = new Map<string, number>();
  private resetGeneration = 0;
  private truncated = false;

  constructor(options: {
    readonly now?: (() => number) | undefined;
    readonly cacheSupported?: boolean | undefined;
    readonly maxChildObservers?: number | undefined;
  } = {}) {
    this.now = options.now;
    this.cacheSupported = options.cacheSupported;
    this.maxChildObservers = Math.max(1, options.maxChildObservers ?? MAX_CHILD_OBSERVERS);
  }

  main(identity?: Partial<SessionMetricsIdentity>): SessionMetricsObserver {
    if (!this.mainObserver) {
      this.mainObserver = new SessionMetricsObserver({
        identity: { memberId: "coordinator", role: "coordinator", ...identity },
        now: this.now,
        cacheSupported: this.cacheSupported,
      });
    } else if (identity) {
      this.mainObserver.setIdentity(identity);
    }
    return this.mainObserver;
  }

  /**
   * Attaches Main session metrics to Pi's ExtensionAPI. Note that Pi 1.11.0 ExtensionAPI does not
   * emit `auto_retry_*` events; SDK callers needing Main retry counts should also forward
   * `AgentSessionEvent`s to `observeRetryEvent(collector.main(), event)`.
   */
  attachMain(pi: ExtensionAPI, identity?: Partial<SessionMetricsIdentity>): () => void {
    return attachSessionMetrics(pi, this.main(identity));
  }

  private mergeChildIdentity(key: string, patch: Partial<SessionMetricsIdentity>): SessionMetricsIdentity {
    const next: Record<string, string | undefined> = { ...(this.childIdentities.get(key) ?? {}) };
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete next[field];
      } else {
        next[field] = value;
      }
    }
    const merged = next as SessionMetricsIdentity;
    this.childIdentities.set(key, merged);
    return merged;
  }

  private ensureChildObserver(key: string, fallbackIdentity?: SessionMetricsIdentity): SessionMetricsObserver {
    let observer = this.children.get(key);
    if (observer) {
      // Refresh recency (LRU) so active retained child sessions are evicted last.
      this.children.delete(key);
      this.children.set(key, observer);
      return observer;
    }

    if (this.children.size >= this.maxChildObservers) {
      const oldest = this.children.keys().next().value;
      if (oldest !== undefined) {
        this.children.delete(oldest);
        if ((this.childExtensionAttachments.get(oldest) ?? 0) === 0) {
          this.childIdentities.delete(oldest);
        }
        this.truncated = true;
      }
    }

    observer = new SessionMetricsObserver({
      identity: this.childIdentities.get(key) ?? fallbackIdentity,
      now: this.now,
      cacheSupported: this.cacheSupported,
    });
    this.children.set(key, observer);
    return observer;
  }

  forChild(identity: {
    readonly runId: string;
    readonly memberId: string;
    readonly role?: string | undefined;
    readonly workId?: string | undefined;
  }): ChildSessionMetricsHandle {
    const key = `${identity.runId}:${identity.memberId}`;
    const mergedIdentity = this.mergeChildIdentity(key, identity);
    const observer = this.ensureChildObserver(key, mergedIdentity);
    observer.setIdentity(identity);

    const self = this;
    let boundObserver = observer;
    let boundGeneration = this.resetGeneration;
    return {
      get observer() {
        const live = self.children.get(key);
        if (live) {
          boundObserver = live;
          boundGeneration = self.resetGeneration;
          return live;
        }
        if (boundGeneration !== self.resetGeneration) {
          boundObserver = new SessionMetricsObserver({
            identity: self.childIdentities.get(key) ?? mergedIdentity,
            now: self.now,
            cacheSupported: self.cacheSupported,
          });
          boundGeneration = self.resetGeneration;
        }
        return boundObserver;
      },
      attachExtension(childPi: ExtensionAPI) {
        self.childExtensionAttachments.set(key, (self.childExtensionAttachments.get(key) ?? 0) + 1);
        const detach = attachSessionMetricsInternal(childPi, () => self.ensureChildObserver(key, mergedIdentity));
        let detached = false;
        return () => {
          if (detached) return;
          detached = true;
          const remaining = (self.childExtensionAttachments.get(key) ?? 1) - 1;
          if (remaining <= 0) {
            self.childExtensionAttachments.delete(key);
            if (!self.children.has(key)) {
              self.childIdentities.delete(key);
            }
          } else {
            self.childExtensionAttachments.set(key, remaining);
          }
          detach();
        };
      },
      observeEvent(event: AgentSessionEvent, now?: number) {
        const liveObserver = self.ensureChildObserver(key, mergedIdentity);
        if ((self.childExtensionAttachments.get(key) ?? 0) > 0) {
          observeRetryEvent(liveObserver, event);
        } else {
          observeAgentSessionEvent(liveObserver, event, now);
        }
      },
    };
  }

  /**
   * Resets collected counters and child observers while keeping any attached Main and retained
   * child extension hooks wired (for example after a warmup turn in live warm-cache benchmarks).
   */
  reset(): void {
    this.resetGeneration += 1;
    this.mainObserver?.resetFromEntries([]);
    this.children.clear();
    for (const key of [...this.childIdentities.keys()]) {
      if ((this.childExtensionAttachments.get(key) ?? 0) === 0) {
        this.childIdentities.delete(key);
      }
    }
    this.truncated = false;
  }

  snapshot(now?: number): AggregatedSessionMetricsSnapshot {
    const main = this.mainObserver?.snapshot(now);
    const children = [...this.children.values()].map((observer) => observer.snapshot(now));
    return aggregateSessionMetrics({
      main,
      children,
      truncated: this.truncated,
    });
  }
}
