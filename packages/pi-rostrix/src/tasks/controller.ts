import type { TaskFilter, TaskRecord, TaskStatus, TaskUsage } from "./types.ts";
import type { ResolvedAgentDefinition } from "../agents/resolver.ts";
import { InProcessSubagentRunner, type SubagentSessionOptions, type SubagentUsage } from "./session-runner.ts";
import type { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { TaskActivityRecorder } from "./activity-recorder.ts";

function toTaskUsage(usage: SubagentUsage): TaskUsage {
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens,
    cacheWrite: usage.cacheWriteTokens,
    totalTokens: usage.totalTokens,
    ...(usage.estimated ? { estimated: true } : {}),
    cost: { total: usage.cost },
  };
}

type CreateRunner = (options: SubagentSessionOptions) => Pick<InProcessSubagentRunner, "run">;

export interface TaskControllerOptions {
  readonly maxGlobalConcurrent?: number | undefined;
  /** Maximum settled records retained after runner cleanup. Defaults to 100. */
  readonly maxRetainedTasks?: number | undefined;
  readonly createRunner?: CreateRunner;
}

export interface SpawnTaskOptions {
  readonly agent: ResolvedAgentDefinition;
  readonly task: string;
  readonly targetFiles?: readonly string[] | undefined;
  readonly parentTaskId?: string | undefined;
  readonly depth?: number | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly cwd?: string | undefined;
  readonly model?: string | undefined;
  readonly thinkingLevel?: import("../agents/schema.ts").ThinkingLevel | undefined;
  readonly modelRegistry?: ModelRegistry | undefined;
  readonly modelRuntime?: ModelRuntime | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly extensionFactories?: SubagentSessionOptions["extensionFactories"];
  readonly additionalExtensionPaths?: SubagentSessionOptions["additionalExtensionPaths"];
  readonly excludeExtensionPaths?: SubagentSessionOptions["excludeExtensionPaths"];
  /** Wrap execution while retaining this task's lifecycle, monitoring and limits. */
  readonly wrapRunner?: (options: SubagentSessionOptions, createRunner: CreateRunner) => ReturnType<CreateRunner>;
}

type TaskListener = (task: TaskRecord) => void;

export function fileScopesOverlap(left: readonly string[], right: readonly string[]): boolean {
  const contains = (parent: string, child: string) => child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
  return left.some((a) => right.some((b) => a === b || contains(a, b) || contains(b, a)));
}

export class TaskController {
  private readonly _tasks: Map<string, TaskRecord> = new Map();
  private readonly _runners: Map<string, Pick<InProcessSubagentRunner, "run">> = new Map();
  private readonly _runnerPromises: Map<string, Promise<void>> = new Map();
  private readonly _abortControllers: Map<string, AbortController> = new Map();
  private readonly _listeners: Map<string, Set<TaskListener>> = new Map();
  private readonly _revisionTimes = new WeakMap<TaskRecord, number>();
  private readonly _maxGlobalConcurrent: number;
  private readonly _maxRetainedTasks: number;
  private _nextId = 1;
  private _shutdownPromise?: Promise<void>;

  private readonly options: TaskControllerOptions | undefined;

  public constructor(options?: TaskControllerOptions) {
    this.options = options;
    this._maxGlobalConcurrent = options?.maxGlobalConcurrent ?? 4;
    this._maxRetainedTasks = options?.maxRetainedTasks ?? 100;
    if (!Number.isSafeInteger(this._maxRetainedTasks) || this._maxRetainedTasks < 1) {
      throw new Error("maxRetainedTasks must be a positive safe integer");
    }
  }

  public getTask(id: string): TaskRecord | undefined {
    return this._tasks.get(id);
  }

  public listTasks(filter?: TaskFilter): TaskRecord[] {
    const all = Array.from(this._tasks.values());
    if (!filter) return all;

    const filterAgentId = filter.agentId;

    return all.filter((t) => {
      if (filterAgentId && t.agentId !== filterAgentId) return false;
      if (filter.parentTaskId !== undefined && t.parentTaskId !== filter.parentTaskId) return false;
      if (filter.status) {
        if (Array.isArray(filter.status)) {
          if (!filter.status.includes(t.status)) return false;
        } else if (t.status !== filter.status) {
          return false;
        }
      }
      return true;
    });
  }

  public getRunningCount(agentId?: string): number {
    let count = 0;
    for (const t of this._tasks.values()) {
      if (t.status === "running") {
        if (!agentId || t.agentId === agentId) {
          count++;
        }
      }
    }
    return count;
  }

  public spawn(options: SpawnTaskOptions): TaskRecord {
    if (this._shutdownPromise) {
      throw new Error("Task controller is shut down");
    }

    const agent = options.agent;
    if (!agent) {
      throw new Error("spawn requires an agent option");
    }
    const depth = options.depth ?? 0;

    // Check depth restriction
    const maxDepth = agent.subagents?.maxDepth ?? 2;
    if (depth >= maxDepth) {
      throw new Error(`Exceeded maximum delegation depth of ${maxDepth} for agent ${agent.id}`);
    }

    // Check concurrency limits
    const currentGlobalRunning = this.getRunningCount();
    if (currentGlobalRunning >= this._maxGlobalConcurrent) {
      throw new Error(`Global concurrent task limit of ${this._maxGlobalConcurrent} reached`);
    }

    const maxConcurrentForAgent = agent.subagents?.maxConcurrent ?? 2;
    const currentAgentRunning = this.getRunningCount(agent.id);
    if (currentAgentRunning >= maxConcurrentForAgent) {
      throw new Error(`Agent ${agent.id} concurrent limit of ${maxConcurrentForAgent} reached`);
    }

    // Check targetFiles write scope collision with running tasks
    if (options.targetFiles && options.targetFiles.length > 0) {
      const activeTasksWithScopes = this.listTasks({ status: "running" }).filter(
        (t) => t.targetFiles && t.targetFiles.length > 0,
      );
      for (const runningTask of activeTasksWithScopes) {
        if (fileScopesOverlap(options.targetFiles, runningTask.targetFiles)) {
          throw new Error(
            `Target files overlap with running task ${runningTask.id}: ${runningTask.targetFiles.join(", ")}`,
          );
        }
      }
    }

    const DEFAULT_TASK_TIMEOUT_SECONDS = 86_400;
    const MAX_NODE_TIMEOUT_SECONDS = Math.floor(2_147_483_647 / 1000);
    const taskId = `task-${this._nextId++}-${Date.now().toString(36)}`;
    const now = Date.now();
    const normalizePositiveTimeout = (seconds: unknown): number | undefined =>
      typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
    const normalizedCallTimeout = normalizePositiveTimeout(options.timeoutSeconds);
    const normalizedMaxDuration = normalizePositiveTimeout(agent.supervision?.maxDurationSeconds);
    const rawTimeoutSeconds =
      normalizedCallTimeout !== undefined && normalizedMaxDuration !== undefined
        ? Math.min(normalizedCallTimeout, normalizedMaxDuration)
        : (normalizedCallTimeout ?? normalizedMaxDuration ?? DEFAULT_TASK_TIMEOUT_SECONDS);
    const effectiveTimeoutSeconds = Math.min(rawTimeoutSeconds, MAX_NODE_TIMEOUT_SECONDS);

    const taskRecord: TaskRecord = {
      id: taskId,
      agentId: agent.id,
      task: options.task,
      parentTaskId: options.parentTaskId,
      depth,
      targetFiles: Object.freeze(options.targetFiles ? [...options.targetFiles] : []),
      wakeOn: Object.freeze([...agent.supervision.wakeOn]),
      status: "running",
      revision: 1,
      createdAt: now,
      startedAt: now,
      lastActivityAt: now,
      activities: [],
      timeoutSeconds: effectiveTimeoutSeconds,
    };

    this._tasks.set(taskId, taskRecord);

    const controller = new AbortController();
    this._abortControllers.set(taskId, controller);

    if (options.signal) {
      if (options.signal.aborted) {
        taskRecord.cancellationCause = "abort";
        controller.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", () => {
          this.cancel(taskId, "Cancelled by caller signal");
        }, { once: true });
      }
    }

    let timeoutTimer: NodeJS.Timeout | undefined;
    if (effectiveTimeoutSeconds && effectiveTimeoutSeconds > 0) {
      timeoutTimer = setTimeout(() => {
        this.cancel(taskId, `Task timed out after ${effectiveTimeoutSeconds}s`);
      }, effectiveTimeoutSeconds * 1000);
      timeoutTimer.unref();
    }

    const recorder = new TaskActivityRecorder(taskRecord);
    const createRunner = this.options?.createRunner ?? ((options) => new InProcessSubagentRunner(options));
    const sessionOptions: SubagentSessionOptions = {
      agent,
      cwd: options.cwd,
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      modelRuntime: options.modelRuntime ?? (options.modelRegistry ? (options.modelRegistry as any).runtime : undefined),
      extensionFactories: options.extensionFactories,
      additionalExtensionPaths: options.additionalExtensionPaths,
      excludeExtensionPaths: options.excludeExtensionPaths,
      signal: controller.signal,
      onEvent: (event) => {
        recorder.record(event);
        this._updateTask(taskId, {});
      },
      onNotice: (notice) => {
        recorder.recordNotice(notice.level, notice.text);
        this._updateTask(taskId, {});
      },
      onUsage: (usage) => {
        this._updateTask(taskId, { usage: toTaskUsage(usage) });
      },
    };
    let run: () => ReturnType<InProcessSubagentRunner["run"]>;
    try {
      const runner = options.wrapRunner ? options.wrapRunner(sessionOptions, createRunner) : createRunner(sessionOptions);
      this._runners.set(taskId, runner);
      run = () => runner.run(options.task);
    } catch (error) {
      run = () => { throw error; };
    }

    // Keep factory setup synchronous, but settle either kind of failure through the registered promise.
    const runPromise = Promise.resolve().then(async () => {
      try {
        const result = await run();
        if (timeoutTimer) clearTimeout(timeoutTimer);

        let finalStatus: TaskStatus = "completed";
        if (result.status === "failed") finalStatus = "failed";
        else if (result.status === "aborted") finalStatus = "aborted";
        if (controller.signal.aborted) finalStatus = "aborted";

        this._updateTask(taskId, {
          status: finalStatus,
          finishedAt: Date.now(),
          result: result.result,
          error: result.error,
          usage: toTaskUsage(result.usage),
        });
      } catch (err) {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        const isAborted = controller.signal.aborted;
        this._updateTask(taskId, {
          status: isAborted ? "aborted" : "failed",
          finishedAt: Date.now(),
          error: isAborted ? (controller.signal.reason instanceof Error ? controller.signal.reason.message : String(controller.signal.reason ?? "Aborted")) : (err instanceof Error ? err.message : String(err)),
        });
      } finally {
        this._runners.delete(taskId);
        this._abortControllers.delete(taskId);
        this._runnerPromises.delete(taskId);
        this._pruneTasks();
      }
    });
    this._runnerPromises.set(taskId, runPromise);

    return taskRecord;
  }

  public shutdown(): Promise<void> {
    if (!this._shutdownPromise) {
      // Defer cancellation so admission closes before abort listeners run.
      this._shutdownPromise = Promise.resolve().then(async () => {
        await Promise.all(
          Array.from(this._abortControllers.keys(), (id) => this.cancel(id, "Session shut down")),
        );
      });
    }
    return this._shutdownPromise;
  }

  public async cancel(
    taskId: string,
    reason = "Cancelled by user or supervisor",
    cause: "abort" | "stalled" = "abort",
  ): Promise<boolean> {
    const task = this._tasks.get(taskId);
    if (!task) return false;
    if (task.status === "completed" || task.status === "failed" || task.status === "aborted") {
      return false;
    }

    const controller = this._abortControllers.get(taskId);
    if (controller?.signal.aborted) {
      await this._runnerPromises.get(taskId);
      return false;
    }

    task.cancellationCause = cause;
    if (controller) {
      controller.abort(new Error(reason));
    }

    const runnerPromise = this._runnerPromises.get(taskId);
    if (runnerPromise) {
      await runnerPromise;
    }

    // Ensure status is aborted and error is recorded if not already set
    const currentStatus = task.status as TaskStatus;
    if (currentStatus !== "aborted") {
      this._updateTask(taskId, {
        status: "aborted",
        finishedAt: task.finishedAt ?? Date.now(),
        error: task.error ?? reason,
      });
    } else if (!task.error) {
      this._updateTask(taskId, {
        error: reason,
      });
    }

    return true;
  }

  public async wait(
    taskId: string,
    options?: { afterRevision?: number; timeoutSeconds?: number; settleMs?: number },
  ): Promise<TaskRecord> {
    const task = this._tasks.get(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }

    const isDone = (t: TaskRecord): boolean =>
      t.status === "completed" || t.status === "failed" || t.status === "aborted";

    if (isDone(task)) {
      return task;
    }

    const targetRev = options?.afterRevision ?? 0;
    const timeoutMs = (options?.timeoutSeconds ?? 30) * 1000;
    const settleMs = options?.settleMs ?? 1500;

    const now = Date.now();
    const lastRevisionAt = this._revisionTimes.get(task) ?? task.createdAt;
    if (task.revision > targetRev && now - lastRevisionAt >= settleMs) {
      return task;
    }

    return new Promise<TaskRecord>((resolve) => {
      let timeoutTimer: NodeJS.Timeout | undefined;
      let settleTimer: NodeJS.Timeout | undefined;

      const cleanup = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (settleTimer) clearTimeout(settleTimer);
        const set = this._listeners.get(taskId);
        if (set) {
          set.delete(listener);
          if (set.size === 0) this._listeners.delete(taskId);
        }
      };

      const finish = (record: TaskRecord) => {
        cleanup();
        resolve(record);
      };

      const listener: TaskListener = (updated) => {
        if (isDone(updated)) {
          finish(updated);
          return;
        }

        if (updated.revision > targetRev) {
          if (settleTimer) clearTimeout(settleTimer);
          settleTimer = setTimeout(() => {
            finish(this._tasks.get(taskId) ?? updated);
          }, settleMs);
          settleTimer.unref();
        }
      };

      if (!this._listeners.has(taskId)) {
        this._listeners.set(taskId, new Set());
      }
      this._listeners.get(taskId)!.add(listener);

      if (task.revision > targetRev) {
        const remainingSettle = Math.max(0, settleMs - (now - lastRevisionAt));
        settleTimer = setTimeout(() => {
          finish(this._tasks.get(taskId) ?? task);
        }, remainingSettle);
        settleTimer.unref();
      }

      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          finish(this._tasks.get(taskId) ?? task);
        }, timeoutMs);
        timeoutTimer.unref();
      }
    });
  }

  public subscribe(taskId: string, listener: TaskListener): () => void {
    if (!this._listeners.has(taskId)) {
      this._listeners.set(taskId, new Set());
    }
    const set = this._listeners.get(taskId)!;
    set.add(listener);

    return () => {
      set.delete(listener);
      if (set.size === 0) this._listeners.delete(taskId);
    };
  }

  private _pruneTasks(): void {
    const settled = this.listTasks({ status: ["completed", "failed", "aborted"] })
      .filter((task) => !this._runnerPromises.has(task.id))
      .sort((left, right) => (left.finishedAt ?? left.createdAt) - (right.finishedAt ?? right.createdAt));

    for (const task of settled.slice(0, Math.max(0, settled.length - this._maxRetainedTasks))) {
      this._tasks.delete(task.id);
      this._listeners.delete(task.id);
    }
  }

  /** Notify observers of progress that does not count as runner activity. */
  public notifyRevision(taskId: string): boolean {
    const task = this._tasks.get(taskId);
    if (!task || task.status !== "running") return false;

    this._publishRevision(task);
    return true;
  }

  private _updateTask(taskId: string, patch: Partial<TaskRecord>): void {
    const task = this._tasks.get(taskId);
    if (!task) return;

    Object.assign(task, patch);
    task.lastActivityAt = Date.now();
    this._publishRevision(task, task.lastActivityAt);
  }

  private _publishRevision(task: TaskRecord, now = Date.now()): void {
    task.revision++;
    this._revisionTimes.set(task, now);

    const listeners = this._listeners.get(task.id);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(task);
        } catch {
          // ignore listener errors
        }
      }
    }

    const wildcardListeners = this._listeners.get("*");
    if (wildcardListeners) {
      for (const listener of [...wildcardListeners]) {
        try {
          listener(task);
        } catch {
          // ignore listener errors
        }
      }
    }
  }
}
