import { WorkflowEngine, type WorkflowGate, type WorkflowSpec } from "pi-rostrix";

export const TEAMMATE_ROLES = ["researcher", "worker", "reviewer"] as const;
export type TeammateRole = (typeof TEAMMATE_ROLES)[number];
export type SwarmRole = TeammateRole | "coordinator";

const TEAMMATE_ID_PATTERN = /^(researcher|worker|reviewer)(?:-[a-z0-9][a-z0-9-]*)?$/;

export function parseTeammateRole(memberId: string): SwarmRole | undefined {
  if (memberId === "coordinator") return "coordinator";
  const match = TEAMMATE_ID_PATTERN.exec(memberId);
  return match ? (match[1] as TeammateRole) : undefined;
}

export function isTeammateId(memberId: string): boolean {
  return TEAMMATE_ID_PATTERN.test(memberId);
}

export const BUILTIN_WORKFLOWS: Readonly<Record<string, WorkflowSpec>> = Object.freeze({
  "implement-review": {
    id: "implement-review",
    label: "Implement and review",
    description: "Implement changes with worker(s), review with reviewer, loop back for fixes if needed, then verify.",
    stages: [
      { id: "implement", label: "Implement", owners: ["worker"], allowedHandoffs: ["worker", "reviewer", "researcher", "coordinator"] },
      { id: "review", label: "Review", owners: ["reviewer"], allowedHandoffs: ["worker", "reviewer", "coordinator"] },
      { id: "verify", label: "Verify", owners: ["coordinator", "worker"], allowedHandoffs: ["worker", "reviewer", "coordinator"] },
    ],
  },
  "fix-verify": {
    id: "fix-verify",
    label: "Fix and verify",
    description: "Fix a scoped bug or review finding with worker, then verify with reviewer or coordinator.",
    stages: [
      { id: "fix", label: "Fix", owners: ["worker"], allowedHandoffs: ["worker", "reviewer", "coordinator"] },
      { id: "verify", label: "Verify", owners: ["reviewer", "coordinator"], allowedHandoffs: ["worker", "reviewer", "coordinator"] },
    ],
  },
  "research-synthesis": {
    id: "research-synthesis",
    label: "Research and synthesis",
    description: "Run parallel read-only investigations with researcher(s), then synthesize findings in coordinator.",
    stages: [
      { id: "investigate", label: "Investigate", owners: ["researcher"], allowedHandoffs: ["researcher", "coordinator"] },
      { id: "synthesize", label: "Synthesize", owners: ["coordinator"], allowedHandoffs: ["researcher", "coordinator"] },
    ],
  },
});

export const BUILTIN_WORKFLOW_IDS = Object.freeze(Object.keys(BUILTIN_WORKFLOWS));

export interface CreateWorkflowOptions {
  readonly goal: string;
  readonly gate?: WorkflowGate;
  readonly resolveRole?: (member: string) => string;
  readonly availableRoles?: readonly string[];
}

export function createGearWorkflow(workflowId: string, options: CreateWorkflowOptions): WorkflowEngine {
  const base = BUILTIN_WORKFLOWS[workflowId];
  if (!base) {
    throw new Error(`Unknown workflow "${workflowId}". Available workflows: ${BUILTIN_WORKFLOW_IDS.join(", ")}`);
  }

  if (options.availableRoles) {
    const allowed = new Set([...options.availableRoles, "coordinator"]);
    for (const stage of base.stages) {
      if (stage.owners.length > 0 && !stage.owners.some((owner) => allowed.has(owner))) {
        throw new Error(
          `Workflow "${workflowId}" stage "${stage.id}" requires one of [${stage.owners.join(", ")}], ` +
          `but the active team only provides [${options.availableRoles.join(", ")}].`,
        );
      }
    }
  }

  let spec: WorkflowSpec = base;
  if (options.gate) {
    const gate = options.gate;
    const stages = base.stages.map((stage, index) => (
      index === base.stages.length - 1 ? { ...stage, gate } : stage
    ));
    spec = { ...base, stages };
  }

  return new WorkflowEngine(spec, {
    goal: options.goal,
    resolveRole: options.resolveRole ?? ((member) => parseTeammateRole(member) ?? member),
  });
}
