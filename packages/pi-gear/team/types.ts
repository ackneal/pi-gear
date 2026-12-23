import type { CapabilitySpec } from "../capabilities/index.ts";
import type { ToolPresentation } from "../ui/activity/presentation.ts";

export type SubagentActivity =
  | { kind: "thinking"; text: string; contentIndex?: number; messageId?: number }
  | { kind: "tool"; id?: string; name: string; args?: Record<string, unknown>; status: "running" | "success" | "error"; result?: string; startedAt?: number; finishedAt?: number; display?: ToolPresentation }
  | { kind: "notice"; level: "info" | "warning" | "error"; text: string };
export type WorkflowStageStatus = "pending" | "active" | "completed" | "skipped" | "blocked" | "aborted";

export interface WorkflowStageSnapshot {
  id: string;
  label: string;
  optional?: boolean;
  status: WorkflowStageStatus;
  detail?: string;
}

export type WorkflowMemberStatus =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "aborted"
  | "cleaning_up";

export interface WorkflowMemberUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface WorkflowMemberSnapshot {
  id: string;
  role: string;
  scope?: string;
  status: WorkflowMemberStatus;
  usage?: WorkflowMemberUsage;
  usageComplete: boolean;
}

export interface WorkflowPostSnapshot {
  sequence: number;
  author: string;
  assign: readonly string[];
  summary: string;
  replyTo?: number;
  workItemId?: string;
}

export interface WorkflowSnapshot {
  workflowId: string;
  version: number;
  stages: WorkflowStageSnapshot[];
  members: WorkflowMemberSnapshot[];
  posts: WorkflowPostSnapshot[];
  totalPosts: number;
  postsTruncated?: boolean;
  teamUsage?: WorkflowMemberUsage;
  teamUsageComplete: boolean;
  cleaningUpCount?: number;
}

export interface TaskSnapshot {
  status: "running" | "success" | "error" | "aborted";
  startedAt: number;
  finishedAt?: number;
  lastActivityAt?: number;
  activities: SubagentActivity[];
  activitiesTruncated?: boolean;
  toolActivitiesTruncated?: boolean;
  modelSelection?: ModelSelection;
  result?: string;
  modelError?: string;
  error?: string;
  retry?: {
    active: boolean;
    attempt: number;
    maxAttempts: number;
    errorMessage?: string;
    succeeded?: boolean;
  };
  workflow?: WorkflowSnapshot;
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    cacheWrite1h?: number;
    reasoning?: number;
    totalTokens?: number;
    estimated?: boolean;
    cost?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      total?: number;
    };
  };
}
export interface SubagentPresentation { activity?: { starting?: string; complete?: string; drafting?: string; failed?: string; aborted?: string; }; }
export interface SubagentProfile { id: string; label: string; description: string; systemPrompt: string; capabilities: readonly CapabilitySpec[]; presentation?: SubagentPresentation; }
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export interface ModelSelection { model?: string; thinkingLevel?: ThinkingLevel; }
export interface RunSubagentOptions { task: string; profile: SubagentProfile; modelSelection?: ModelSelection; signal?: AbortSignal; onUpdate: (run: TaskSnapshot) => void; }
