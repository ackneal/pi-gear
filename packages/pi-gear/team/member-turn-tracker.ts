import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { presentTool } from "../ui/activity/presentation.ts";
import type { SubagentActivity, TaskSnapshot } from "./types.ts";

const MAX_ACTIVITIES = 100;
const MAX_TEXT = 16_384;

type UsageSnapshot = NonNullable<TaskSnapshot["usage"]>;

interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costTotal: number;
  estimated?: boolean;
}

function hasDetailedUsage(usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } | undefined): boolean {
  if (!usage) return false;
  return (usage.input ?? 0) > 0
    || (usage.output ?? 0) > 0
    || (usage.cacheRead ?? 0) > 0
    || (usage.cacheWrite ?? 0) > 0
    || (usage.cost?.total ?? 0) > 0;
}

function hasNonZeroUsage(usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } } | undefined): boolean {
  return hasDetailedUsage(usage) || (usage?.totalTokens ?? 0) > 0;
}

export function mergeUsageSnapshots(a: UsageSnapshot | undefined, b: UsageSnapshot | undefined): UsageSnapshot | undefined {
  if (!a) return b ? cloneUsage(b) : undefined;
  if (!b) return cloneUsage(a);

  const input = a.input + b.input;
  const output = a.output + b.output;
  const cacheRead = (a.cacheRead ?? 0) + (b.cacheRead ?? 0);
  const cacheWrite = (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0);
  const totalTokens = (a.totalTokens ?? (a.input + a.output + (a.cacheRead ?? 0) + (a.cacheWrite ?? 0)))
    + (b.totalTokens ?? (b.input + b.output + (b.cacheRead ?? 0) + (b.cacheWrite ?? 0)));
  const costTotal = (a.cost?.total ?? 0) + (b.cost?.total ?? 0);

  return {
    input,
    output,
    ...(cacheRead > 0 ? { cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
    totalTokens,
    ...(a.estimated || b.estimated ? { estimated: true } : {}),
    ...(costTotal > 0 ? { cost: { total: costTotal } } : {}),
  };
}

function cloneUsage(usage: UsageSnapshot): UsageSnapshot {
  return {
    ...usage,
    ...(usage.cost ? { cost: { ...usage.cost } } : {}),
  };
}

export interface MemberTurnSnapshot {
  readonly turnId: string;
  readonly member: string;
  readonly role: string;
  readonly task: string;
  readonly requestDetail?: string;
  readonly run: TaskSnapshot;
}

export class MemberTurnTracker {
  readonly turnId: string;
  readonly member: string;
  readonly role: string;
  readonly task: string;
  readonly requestDetail: string | undefined;
  private readonly cwd: string;

  private readonly startedAt = Date.now();
  private readonly activeToolArgs = new Map<string, unknown>();
  private lastActivityAt = this.startedAt;
  private finishedAt: number | undefined;
  private status: TaskSnapshot["status"] = "running";
  private readonly activities: SubagentActivity[] = [];
  private activitiesTruncated = false;
  private toolActivitiesTruncated = false;
  private messageId = 0;
  private activeDeltaChars = 0;
  private activeTurnUsage: TurnUsage | undefined;
  private committedUsage: TurnUsage | undefined;
  private latestAssistantText = "";
  private result: string | undefined;
  private error: string | undefined;
  private retry: TaskSnapshot["retry"] | undefined;
  private readonly onUpdate: (() => void) | undefined;

  constructor(options: {
    turnId: string;
    member: string;
    role: string;
    task: string;
    cwd?: string;
    requestDetail?: string;
    onUpdate?: () => void;
  }) {
    this.turnId = options.turnId;
    this.member = options.member;
    this.role = options.role;
    this.task = options.task;
    this.cwd = options.cwd ?? process.cwd();
    this.requestDetail = options.requestDetail;
    this.onUpdate = options.onUpdate;
  }

  handleEvent(event: AgentSessionEvent): void {
    if (this.status !== "running") return;
    this.lastActivityAt = Date.now();

    if (event.type === "message_start" && event.message.role === "assistant") {
      this.messageId++;
      this.activeDeltaChars = 0;
      this.activeTurnUsage = undefined;
      this.latestAssistantText = "";
      return;
    }

    if (event.type === "message_update") {
      const stream = event.assistantMessageEvent;
      if (stream.type === "thinking_start") this.recordThinking(stream.contentIndex, "", false);
      if (stream.type === "thinking_delta") this.recordThinking(stream.contentIndex, stream.delta, true);
      if (stream.type === "thinking_end") this.recordThinking(stream.contentIndex, stream.content, false);
      if (
        (stream.type === "text_delta" || stream.type === "thinking_delta" || stream.type === "toolcall_delta")
        && typeof stream.delta === "string"
      ) {
        this.activeDeltaChars += stream.delta.length;
      }

      if (event.message.role === "assistant") {
        const u = event.message.usage;
        if (hasDetailedUsage(u) && u) {
          this.activeTurnUsage = {
            input: u.input,
            output: u.output,
            cacheRead: u.cacheRead,
            cacheWrite: u.cacheWrite,
            totalTokens: u.totalTokens,
            costTotal: u.cost.total,
          };
        } else if (this.activeDeltaChars > 0 && (!this.activeTurnUsage || this.activeTurnUsage.estimated)) {
          const estimatedOutput = Math.max(1, Math.ceil(this.activeDeltaChars / 4));
          this.activeTurnUsage = {
            input: 0,
            output: estimatedOutput,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: Math.max(u?.totalTokens ?? 0, estimatedOutput),
            costTotal: 0,
            estimated: true,
          };
        }
      }
      this.onUpdate?.();
      return;
    }

    if (event.type === "message_end" && event.message.role === "assistant") {
      const msg = event.message;
      const previous = this.activeTurnUsage;
      this.activeDeltaChars = 0;
      this.activeTurnUsage = undefined;

      if (hasNonZeroUsage(msg.usage) && msg.usage) {
        this.commitUsage({
          input: msg.usage.input,
          output: msg.usage.output,
          cacheRead: msg.usage.cacheRead,
          cacheWrite: msg.usage.cacheWrite,
          totalTokens: msg.usage.totalTokens,
          costTotal: msg.usage.cost.total,
        });
      } else if (previous && !previous.estimated) {
        this.commitUsage(previous);
      }

      if (Array.isArray(msg.content)) {
        msg.content.forEach((part, index) => {
          if (part.type === "thinking") this.recordThinking(index, part.thinking, false);
        });
        const text = msg.content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
        this.latestAssistantText = msg.stopReason === "toolUse" || !text ? "" : this.truncate(text);
      } else {
        this.latestAssistantText = "";
      }
      this.onUpdate?.();
      return;
    }

    if (event.type === "auto_retry_start") {
      this.retry = {
        active: true,
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        errorMessage: this.truncate(event.errorMessage),
      };
      this.append({ kind: "notice", level: "warning", text: this.truncate(`Retrying (${event.attempt}/${event.maxAttempts}): ${event.errorMessage}`) });
      this.onUpdate?.();
      return;
    }

    if (event.type === "auto_retry_end") {
      if (event.success) {
        this.retry = this.retry ? { ...this.retry, active: false, succeeded: true } : undefined;
      } else {
        this.retry = {
          ...(this.retry ?? { attempt: 1, maxAttempts: 1 }),
          active: false,
          succeeded: false,
          errorMessage: this.truncate(event.finalError || "Retry failed"),
        };
        this.append({ kind: "notice", level: "error", text: this.truncate(event.finalError || "Retry failed") });
      }
      this.onUpdate?.();
      return;
    }

    if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
      if ("parentToolCallId" in event && typeof (event as { parentToolCallId?: unknown }).parentToolCallId === "string") {
        return;
      }
      const now = Date.now();
      let activity = this.activities.find((item) => item.kind === "tool" && item.id === event.toolCallId);
      if (activity?.kind !== "tool") {
        activity = { kind: "tool", id: event.toolCallId, name: event.toolName, status: "running", startedAt: now };
        this.append(activity);
      }
      const rawArgs = event.type !== "tool_execution_end"
        ? (event.args ?? {})
        : (this.activeToolArgs.get(event.toolCallId) ?? activity.args);
      if (event.type !== "tool_execution_end") {
        this.activeToolArgs.set(event.toolCallId, rawArgs);
        const serialized = this.serialize(rawArgs);
        activity.args = serialized.length > MAX_TEXT
          ? { truncated: this.truncate(serialized) }
          : JSON.parse(serialized);
      } else {
        this.activeToolArgs.delete(event.toolCallId);
      }
      let rawResult: unknown;
      if (event.type === "tool_execution_update" || event.type === "tool_execution_end") {
        rawResult = event.type === "tool_execution_end" ? event.result : event.partialResult;
        activity.result = this.truncate(this.serialize(rawResult));
      }
      if (event.type === "tool_execution_end") {
        activity.status = event.isError ? "error" : "success";
        activity.finishedAt = now;
      }
      const durationMs = activity.startedAt !== undefined
        ? Math.max(0, (activity.finishedAt ?? now) - activity.startedAt)
        : undefined;
      activity.display = presentTool({
        name: event.toolName,
        args: rawArgs,
        ...(rawResult && typeof rawResult === "object" ? { result: rawResult as never } : {}),
        status: activity.status,
        cwd: this.cwd,
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      this.onUpdate?.();
    }
  }

  complete(result?: string, fallback?: string): MemberTurnSnapshot {
    if (this.status === "running") {
      this.activeToolArgs.clear();
      this.status = "success";
      this.finishedAt = Date.now();
      const text = result?.trim() || this.latestAssistantText || fallback?.trim();
      if (text) this.result = this.truncate(text);
      this.onUpdate?.();
    }
    return this.snapshot();
  }

  fail(error: string, aborted = false): MemberTurnSnapshot {
    if (this.status === "running") {
      this.activeToolArgs.clear();
      this.status = aborted ? "aborted" : "error";
      this.finishedAt = Date.now();
      this.error = this.truncate(error);
      this.onUpdate?.();
    }
    return this.snapshot();
  }

  snapshot(): MemberTurnSnapshot {
    const usage = this.currentUsage();
    const run: TaskSnapshot = {
      status: this.status,
      startedAt: this.startedAt,
      lastActivityAt: this.lastActivityAt,
      activities: this.activities.map((item) => ({ ...item })),
      ...(this.finishedAt !== undefined ? { finishedAt: this.finishedAt } : {}),
      ...(this.activitiesTruncated ? { activitiesTruncated: true } : {}),
      ...(this.toolActivitiesTruncated ? { toolActivitiesTruncated: true } : {}),
      ...(this.result !== undefined ? { result: this.result } : {}),
      ...(this.error !== undefined ? { error: this.error } : {}),
      ...(this.retry !== undefined ? { retry: { ...this.retry } } : {}),
      ...(usage ? { usage } : {}),
    };

    return {
      turnId: this.turnId,
      member: this.member,
      role: this.role,
      task: this.task,
      ...(this.requestDetail !== undefined ? { requestDetail: this.requestDetail } : {}),
      run,
    };
  }

  private currentUsage(): UsageSnapshot | undefined {
    const base = this.committedUsage ? toUsageSnapshot(this.committedUsage) : undefined;
    const live = this.activeTurnUsage ? toUsageSnapshot(this.activeTurnUsage) : undefined;
    return mergeUsageSnapshots(base, live);
  }

  private commitUsage(turn: TurnUsage): void {
    if (!this.committedUsage) {
      this.committedUsage = { ...turn };
      return;
    }
    this.committedUsage = {
      input: this.committedUsage.input + turn.input,
      output: this.committedUsage.output + turn.output,
      cacheRead: this.committedUsage.cacheRead + turn.cacheRead,
      cacheWrite: this.committedUsage.cacheWrite + turn.cacheWrite,
      totalTokens: this.committedUsage.totalTokens + turn.totalTokens,
      costTotal: this.committedUsage.costTotal + turn.costTotal,
    };
  }

  private truncate(value: string): string {
    if (value.length <= MAX_TEXT) return value;
    this.activitiesTruncated = true;
    return value.slice(0, MAX_TEXT);
  }

  private serialize(value: unknown): string {
    try {
      return JSON.stringify(value) ?? "null";
    } catch {
      this.activitiesTruncated = true;
      return JSON.stringify({ error: "Unserializable tool event payload" });
    }
  }

  private append(activity: SubagentActivity): void {
    this.activities.push(activity);
    if (this.activities.length > MAX_ACTIVITIES) {
      const removed = this.activities.shift();
      this.activitiesTruncated = true;
      if (removed?.kind === "tool") this.toolActivitiesTruncated = true;
    }
  }

  private recordThinking(contentIndex: number, text: string, append: boolean): void {
    const existing = this.activities.find((item) =>
      item.kind === "thinking" && item.messageId === this.messageId && item.contentIndex === contentIndex,
    );
    if (existing?.kind === "thinking") {
      existing.text = this.truncate(append ? existing.text + text : text);
    } else {
      this.append({ kind: "thinking", messageId: this.messageId, contentIndex, text: this.truncate(text) });
    }
  }
}

function toUsageSnapshot(turn: TurnUsage): UsageSnapshot {
  return {
    input: turn.input,
    output: turn.output,
    ...(turn.cacheRead > 0 ? { cacheRead: turn.cacheRead } : {}),
    ...(turn.cacheWrite > 0 ? { cacheWrite: turn.cacheWrite } : {}),
    totalTokens: turn.totalTokens,
    ...(turn.estimated ? { estimated: true } : {}),
    ...(turn.costTotal > 0 ? { cost: { total: turn.costTotal } } : {}),
  };
}
