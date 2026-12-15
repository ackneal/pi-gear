export type WorkflowGateResult =
  | { readonly passed: true }
  | { readonly passed: false; readonly reason: string };

export interface WorkflowGateContext {
  readonly workflowId: string;
  readonly fromStage: string;
  readonly toStage: string | null;
  readonly goal: string;
}

export type WorkflowGate = (context: WorkflowGateContext) => WorkflowGateResult | Promise<WorkflowGateResult>;

export interface WorkflowStageSpec {
  readonly id: string;
  readonly label: string;
  readonly owners: readonly string[];
  readonly allowedHandoffs?: readonly string[];
  readonly gate?: WorkflowGate;
}

export interface WorkflowSpec {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly stages: readonly WorkflowStageSpec[];
}

export interface WorkflowTransition {
  readonly fromStage: string;
  readonly toStage: string | null;
  readonly timestamp: number;
}

export interface WorkflowStageSnapshot {
  readonly id: string;
  readonly label: string;
  readonly status: "pending" | "active" | "completed" | "skipped";
  readonly owners: readonly string[];
  readonly allowedHandoffs?: readonly string[];
}

export interface WorkflowSnapshot {
  readonly workflowId: string;
  readonly label: string;
  readonly goal: string;
  readonly status: "active" | "completed";
  readonly currentStage: string | null;
  readonly stages: readonly WorkflowStageSnapshot[];
  readonly history: readonly WorkflowTransition[];
}

export type WorkflowAdvanceResult =
  | { readonly advanced: true; readonly snapshot: WorkflowSnapshot }
  | { readonly advanced: false; readonly reason: string; readonly snapshot: WorkflowSnapshot };

export interface WorkflowEngineOptions {
  readonly goal: string;
  readonly resolveRole?: (member: string) => string;
}

type WorkflowListener = (snapshot: WorkflowSnapshot) => void;

export class WorkflowEngine {
  private readonly spec: WorkflowSpec;
  private readonly goal: string;
  private readonly resolveRole: (member: string) => string;
  private readonly listeners = new Set<WorkflowListener>();
  private readonly history: WorkflowTransition[] = [];
  private readonly completedStages = new Set<string>();
  private readonly skippedStages = new Set<string>();
  private currentIndex = 0;
  private status: "active" | "completed" = "active";
  private advancing = false;

  constructor(spec: WorkflowSpec, options: WorkflowEngineOptions) {
    if (!spec.id.trim()) throw new Error("A workflow requires an id");
    if (!options.goal.trim()) throw new Error("A workflow run requires a goal");
    if (spec.stages.length === 0) throw new Error("A workflow requires at least one stage");
    const ids = new Set<string>();
    for (const stage of spec.stages) {
      if (!stage.id.trim() || ids.has(stage.id)) throw new Error(`Duplicate or empty workflow stage: ${stage.id}`);
      ids.add(stage.id);
    }

    this.spec = spec;
    this.goal = options.goal;
    this.resolveRole = options.resolveRole ?? ((member) => member);
  }

  snapshot(): WorkflowSnapshot {
    const currentStage = this.status === "active" ? this.spec.stages[this.currentIndex]!.id : null;
    const stages = Object.freeze(this.spec.stages.map((stage, index) => {
      const stageStatus: WorkflowStageSnapshot["status"] =
        this.status === "active" && index === this.currentIndex
          ? "active"
          : this.completedStages.has(stage.id)
            ? "completed"
            : this.skippedStages.has(stage.id)
              ? "skipped"
              : "pending";
      return Object.freeze({
        id: stage.id,
        label: stage.label,
        status: stageStatus,
        owners: Object.freeze([...stage.owners]),
        ...(stage.allowedHandoffs ? { allowedHandoffs: Object.freeze([...stage.allowedHandoffs]) } : {}),
      });
    }));

    return Object.freeze({
      workflowId: this.spec.id,
      label: this.spec.label,
      goal: this.goal,
      status: this.status,
      currentStage,
      stages,
      history: Object.freeze([...this.history]),
    });
  }

  subscribe(listener: WorkflowListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  validateHandoff(_author: string, assign: readonly string[]): void {
    if (this.status !== "active" || assign.length === 0) return;
    const stage = this.spec.stages[this.currentIndex]!;
    if (!stage.allowedHandoffs) return;

    const allowed = new Set(stage.allowedHandoffs);
    for (const member of assign) {
      const role = this.resolveRole(member);
      if (!allowed.has(role)) {
        throw new Error(
          `Stage "${stage.id}" does not allow handoff to "${member}" (role "${role}"). Allowed roles: ${stage.allowedHandoffs.join(", ")}`,
        );
      }
    }
  }

  async advance(targetStage?: string): Promise<WorkflowAdvanceResult> {
    if (this.status === "completed") throw new Error("Workflow is already completed");
    if (this.advancing) throw new Error("A workflow transition is already in progress");

    const fromStage = this.spec.stages[this.currentIndex]!;
    let nextIndex: number | null;
    if (targetStage === undefined) {
      nextIndex = this.currentIndex + 1 < this.spec.stages.length ? this.currentIndex + 1 : null;
    } else {
      const found = this.spec.stages.findIndex((stage) => stage.id === targetStage);
      if (found === -1) throw new Error(`Unknown workflow stage: ${targetStage}`);
      if (found === this.currentIndex) throw new Error(`Workflow is already in stage: ${targetStage}`);
      nextIndex = found;
    }

    const toStage = nextIndex === null ? null : this.spec.stages[nextIndex]!.id;
    const isForward = nextIndex === null || nextIndex > this.currentIndex;

    this.advancing = true;
    try {
      if (isForward && fromStage.gate) {
        const result = await fromStage.gate({
          workflowId: this.spec.id,
          fromStage: fromStage.id,
          toStage,
          goal: this.goal,
        });
        if (!result.passed) {
          return { advanced: false, reason: result.reason, snapshot: this.snapshot() };
        }
      }

      if (isForward) {
        this.skippedStages.delete(fromStage.id);
        this.completedStages.add(fromStage.id);
        const endSkipped = nextIndex ?? this.spec.stages.length;
        for (let i = this.currentIndex + 1; i < endSkipped; i++) {
          const skippedId = this.spec.stages[i]!.id;
          this.completedStages.delete(skippedId);
          this.skippedStages.add(skippedId);
        }
      } else if (nextIndex !== null) {
        for (let i = nextIndex; i < this.spec.stages.length; i++) {
          const resetId = this.spec.stages[i]!.id;
          this.completedStages.delete(resetId);
          this.skippedStages.delete(resetId);
        }
      }

      this.history.push(Object.freeze({ fromStage: fromStage.id, toStage, timestamp: Date.now() }));
      if (nextIndex === null) {
        this.status = "completed";
      } else {
        this.currentIndex = nextIndex;
      }
    } finally {
      this.advancing = false;
    }

    const snapshot = this.snapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Observer failures must not break workflow transitions.
      }
    }
    return { advanced: true, snapshot };
  }
}
