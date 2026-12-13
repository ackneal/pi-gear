import type { TaskRecord } from "pi-rostrix";
import type { ModelSelection, TaskSnapshot, WorkflowSnapshot } from "./runtime/types.ts";

const MAX_WORKFLOW_ENTRIES = 100;
const taskWorkflows = new Map<string, WorkflowSnapshot>();

export function setTaskWorkflow(taskId: string, workflow: WorkflowSnapshot): void {
  if (!taskId) return;
  if (!taskWorkflows.has(taskId) && taskWorkflows.size >= MAX_WORKFLOW_ENTRIES) {
    const oldest = taskWorkflows.keys().next().value;
    if (oldest !== undefined) taskWorkflows.delete(oldest);
  }
  taskWorkflows.set(taskId, workflow);
}

export function getTaskWorkflow(taskId: string): WorkflowSnapshot | undefined {
  return taskId ? taskWorkflows.get(taskId) : undefined;
}

export function clearTaskWorkflows(): void {
  taskWorkflows.clear();
}

/** Keep the last observed member states, but do not present saved cleanup as live. */
export function asHistoricalSnapshot<T extends { workflow?: WorkflowSnapshot }>(snapshot: T): T {
  if (snapshot.workflow?.cleaningUpCount === undefined) return snapshot;

  const { cleaningUpCount: _liveCount, ...workflow } = snapshot.workflow;
  return { ...snapshot, workflow };
}

/** Keep runtime snapshots and live UI updates on the same projection. */
export function toTaskSnapshot(task: TaskRecord, modelSelection?: ModelSelection): TaskSnapshot {
  const usage = task.usage;
  const workflow = getTaskWorkflow(task.id);
  return {
    status: task.status === "completed" ? "success"
      : task.status === "failed" ? "error"
      : task.status === "aborted" ? "aborted" : "running",
    startedAt: task.startedAt ?? task.createdAt,
    lastActivityAt: task.lastActivityAt,
    activities: task.activities.filter((activity) => activity.kind !== "message"),
    ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
    ...(task.activitiesTruncated !== undefined ? { activitiesTruncated: task.activitiesTruncated } : {}),
    ...(task.toolActivitiesTruncated !== undefined
      ? { toolActivitiesTruncated: task.toolActivitiesTruncated }
      : task.activitiesTruncated ? { toolActivitiesTruncated: false } : {}),
    ...(task.result !== undefined ? { result: task.result } : {}),
    ...(task.error !== undefined ? { error: task.error } : {}),
    ...(modelSelection ? { modelSelection } : {}),
    ...(workflow ? { workflow } : {}),
    ...(usage ? { usage: {
      input: usage.input,
      output: usage.output,
      ...(usage.cacheRead !== undefined ? { cacheRead: usage.cacheRead } : {}),
      ...(usage.cacheWrite !== undefined ? { cacheWrite: usage.cacheWrite } : {}),
      ...(usage.cacheWrite1h !== undefined ? { cacheWrite1h: usage.cacheWrite1h } : {}),
      ...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
      ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
      ...(usage.estimated ? { estimated: true } : {}),
      ...(usage.cost ? { cost: {
        ...(usage.cost.input !== undefined ? { input: usage.cost.input } : {}),
        ...(usage.cost.output !== undefined ? { output: usage.cost.output } : {}),
        ...(usage.cost.cacheRead !== undefined ? { cacheRead: usage.cost.cacheRead } : {}),
        ...(usage.cost.cacheWrite !== undefined ? { cacheWrite: usage.cost.cacheWrite } : {}),
        ...(usage.cost.total !== undefined ? { total: usage.cost.total } : {}),
      } } : {}),
    } } : {}),
  };
}
