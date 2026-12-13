import { randomUUID } from "node:crypto";
import type { AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  TeamRun,
  type BoardDelivery,
  type BoardPost,
  type RetainedMemberSession,
  type TeamMemberStatus,
  type TeamSnapshot,
  type WorkflowAdvanceResult,
  type WorkflowEngine,
  type WorkflowGate,
  type WorkflowSnapshot,
} from "pi-rostrix";
import {
  MemberTurnTracker,
  mergeUsageSnapshots,
  type MemberTurnSnapshot,
} from "./member-turn-tracker.ts";
import type { TaskSnapshot } from "./runtime/types.ts";
import {
  createGearWorkflow,
  isTeammateId,
  parseTeammateRole,
  type TeammateRole,
} from "./workflows.ts";

export type { MemberTurnSnapshot };

export interface SwarmMemberInfo {
  readonly id: string;
  readonly role: TeammateRole | "coordinator";
  readonly status: TeamMemberStatus;
  readonly usage?: TaskSnapshot["usage"];
}

export interface SwarmStatusSnapshot {
  readonly runId: string;
  readonly goal: string;
  readonly members: readonly SwarmMemberInfo[];
  readonly workflow?: WorkflowSnapshot;
  readonly recentPosts: readonly BoardPost[];
}

export interface SessionSwarmOptions {
  readonly pi?: ExtensionAPI;
  readonly maxConcurrency?: number;
  readonly defaultGoal?: string;
  readonly openMember: (
    member: string,
    role: TeammateRole,
    run: TeamRun,
    signal: AbortSignal,
    onEvent?: (event: AgentSessionEvent) => void,
  ) => Promise<RetainedMemberSession>;
}

const DEFAULT_SESSION_GOAL = "Session team collaboration";

export class SessionSwarm {
  private readonly pi: ExtensionAPI | undefined;
  private readonly maxConcurrency: number;
  private readonly openMember: SessionSwarmOptions["openMember"];
  private readonly listeners = new Set<(snapshot: SwarmStatusSnapshot) => void>();
  private readonly turnListeners = new Set<() => void>();
  private readonly piSubscriptions: Array<() => void> = [];
  private readonly pendingHostDeliveries: BoardDelivery[] = [];
  private sessions = new Map<string, Promise<RetainedMemberSession>>();
  private activeTurnByMember = new Map<string, MemberTurnTracker>();
  private turnTrackersById = new Map<string, MemberTurnTracker>();
  private settledTurnsById = new Map<string, MemberTurnSnapshot>();
  private turnIdByPostMember = new Map<string, string>();
  private runningPeerTurnIds = new Set<string>();
  private memberUsage = new Map<string, NonNullable<TaskSnapshot["usage"]>>();
  private runController = new AbortController();
  private run!: TeamRun;
  private unsubscribeRun: (() => void) | undefined;
  private workflow: WorkflowEngine | undefined;
  private unsubscribeWorkflow: (() => void) | undefined;
  private parentIdle = true;
  private disposed = false;

  constructor(options: SessionSwarmOptions) {
    this.pi = options.pi;
    this.maxConcurrency = options.maxConcurrency ?? 4;
    this.openMember = options.openMember;

    if (this.pi) {
      this.piSubscriptions.push(this.pi.on("agent_start", () => {
        this.parentIdle = false;
      }));
      this.piSubscriptions.push(this.pi.on("agent_settled", () => {
        this.parentIdle = true;
        this.flushHostDeliveries();
      }));
    }

    this.createRun(options.defaultGoal ?? DEFAULT_SESSION_GOAL);
  }

  currentRun(): TeamRun {
    return this.run;
  }

  status(): SwarmStatusSnapshot {
    const team: TeamSnapshot = this.run.snapshot();
    const members: SwarmMemberInfo[] = team.members.map((id) => {
      const usage = this.memberUsage.get(id);
      return {
        id,
        role: parseTeammateRole(id) ?? "worker",
        status: team.memberStates[id] ?? "waiting",
        ...(usage ? { usage } : {}),
      };
    });

    return {
      runId: team.id,
      goal: team.goal,
      members,
      ...(this.workflow ? { workflow: this.workflow.snapshot() } : {}),
      recentPosts: this.run.listPosts({ limit: 8 }),
    };
  }

  activeTurns(): readonly MemberTurnSnapshot[] {
    return [...this.activeTurnByMember.values()].map((tracker) => tracker.snapshot());
  }

  getTurn(turnId: string): MemberTurnSnapshot | undefined {
    return this.turnTrackersById.get(turnId)?.snapshot() ?? this.settledTurnsById.get(turnId);
  }

  getTurnForPost(sequence: number, member: string): MemberTurnSnapshot | undefined {
    const turnId = this.turnIdByPostMember.get(`${sequence}:${member}`);
    return turnId ? this.getTurn(turnId) : undefined;
  }

  hasRunningPeerTurns(): boolean {
    return this.runningPeerTurnIds.size > 0;
  }

  subscribe(listener: (snapshot: SwarmStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  subscribeTurns(listener: () => void): () => void {
    this.turnListeners.add(listener);
    return () => { this.turnListeners.delete(listener); };
  }

  startWorkflow(
    workflowId: string,
    options: { readonly goal: string; readonly gate?: WorkflowGate },
  ): WorkflowSnapshot {
    this.requireActive();
    const next = createGearWorkflow(workflowId, options);
    this.unsubscribeWorkflow?.();
    this.workflow = next;
    this.unsubscribeWorkflow = next.subscribe(() => this.emit());
    const snapshot = next.snapshot();
    this.emit();
    return snapshot;
  }

  async advanceWorkflow(targetStage?: string): Promise<WorkflowAdvanceResult> {
    this.requireActive();
    if (!this.workflow) throw new Error("No active workflow. Start one first with team(action: \"start_workflow\").");
    return this.workflow.advance(targetStage);
  }

  clearWorkflow(): void {
    this.requireActive();
    this.detachWorkflow();
    this.emit();
  }

  retire(members: readonly string[]): readonly string[] {
    this.requireActive();
    const retired: string[] = [];
    for (const member of members) {
      this.run.retireMember(member);
      retired.push(member);
    }
    return retired;
  }

  async reset(goal?: string): Promise<SwarmStatusSnapshot> {
    this.requireActive();
    this.detachWorkflow();
    const oldRun = this.run;
    const oldSessions = this.sessions;
    const oldController = this.runController;
    this.unsubscribeRun?.();
    this.pendingHostDeliveries.length = 0;

    this.sessions = new Map();
    this.activeTurnByMember = new Map();
    this.turnTrackersById = new Map();
    this.settledTurnsById = new Map();
    this.turnIdByPostMember = new Map();
    this.runningPeerTurnIds = new Set();
    this.memberUsage = new Map();
    this.runController = new AbortController();
    this.createRun(goal?.trim() || DEFAULT_SESSION_GOAL);

    oldController.abort();
    oldRun.close();
    await closeSessions(oldSessions);
    const snapshot = this.status();
    this.emitTurns();
    this.emit();
    return snapshot;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeRun?.();
    this.detachWorkflow();
    for (const unsub of this.piSubscriptions) unsub();
    this.piSubscriptions.length = 0;
    this.pendingHostDeliveries.length = 0;
    this.activeTurnByMember.clear();
    this.turnTrackersById.clear();
    this.settledTurnsById.clear();
    this.turnIdByPostMember.clear();
    this.runningPeerTurnIds.clear();
    this.memberUsage.clear();
    this.listeners.clear();
    this.turnListeners.clear();

    this.runController.abort();
    this.run.close();
    const toClose = this.sessions;
    this.sessions = new Map();
    await closeSessions(toClose);
  }

  private requireActive(): void {
    if (this.disposed) throw new Error("Session swarm is disposed");
  }

  private detachWorkflow(): void {
    this.unsubscribeWorkflow?.();
    this.unsubscribeWorkflow = undefined;
    this.workflow = undefined;
  }

  private createRun(goal: string): void {
    const sessions = this.sessions;
    const runSignal = this.runController.signal;
    const run = new TeamRun(
      {
        goal,
        members: ["coordinator"],
        hostMember: "coordinator",
        resolveMember: isTeammateId,
        validatePost: ({ author, assign }) => {
          this.workflow?.validateHandoff(author, assign);
        },
      },
      {
        maxConcurrency: this.maxConcurrency,
        execute: async (member, deliveries, signal) => {
          await this.executeMemberTurn(run, sessions, runSignal, member, deliveries, signal);
        },
        notifyHost: (delivery) => {
          if (this.disposed || this.run !== run) return;
          this.pendingHostDeliveries.push(delivery);
          this.flushHostDeliveries();
        },
        onRetire: (member) => {
          const opening = sessions.get(member);
          if (!opening) return;
          sessions.delete(member);
          void opening.then((session) => session.close()).catch(() => {});
        },
      },
    );

    this.run = run;
    this.unsubscribeRun = run.subscribe(() => this.emit());
  }

  private async executeMemberTurn(
    run: TeamRun,
    sessions: Map<string, Promise<RetainedMemberSession>>,
    runSignal: AbortSignal,
    member: string,
    deliveries: readonly BoardDelivery[],
    turnSignal: AbortSignal,
  ): Promise<void> {
    const role = parseTeammateRole(member);
    if (!role || role === "coordinator") return;

    const activeTurns = this.activeTurnByMember;
    const turnTrackers = this.turnTrackersById;
    const settledTurns = this.settledTurnsById;
    const turnByPostMember = this.turnIdByPostMember;
    const runningPeerTurns = this.runningPeerTurnIds;
    const turnId = randomUUID();
    const isPeerHandoff = !deliveries.some((delivery) => delivery.post.author === "coordinator");
    const task = formatTurnTask(deliveries);
    const requestDetail = formatTurnDetail(deliveries);
    const tracker = new MemberTurnTracker({
      turnId,
      member,
      role,
      task,
      ...(requestDetail ? { requestDetail } : {}),
      onUpdate: () => {
        if (this.activeTurnByMember === activeTurns && activeTurns.get(member) === tracker) {
          this.emitTurns();
        }
      },
    });
    activeTurns.set(member, tracker);
    turnTrackers.set(turnId, tracker);
    for (const delivery of deliveries) {
      turnByPostMember.set(`${delivery.post.sequence}:${member}`, turnId);
    }
    if (isPeerHandoff) {
      runningPeerTurns.add(turnId);
      if (!this.disposed && this.run === run) {
        this.publishMemberTurnCard(tracker.snapshot());
      }
    }
    this.emitTurns();

    const startSeq = run.listPosts({ limit: 1 })[0]?.sequence ?? 0;
    let settled: MemberTurnSnapshot | undefined;

    try {
      turnSignal.throwIfAborted();
      let opening = sessions.get(member);
      if (!opening) {
        opening = Promise.resolve().then(() => {
          turnSignal.throwIfAborted();
          return this.openMember(member, role, run, runSignal, (event) => {
            activeTurns.get(member)?.handleEvent(event);
          });
        });
        sessions.set(member, opening);
        void opening.catch(() => {
          if (sessions.get(member) === opening) sessions.delete(member);
        });
      }

      const session = await opening;
      turnSignal.throwIfAborted();

      const onAbort = () => {
        void session.abort().catch(() => {});
      };
      turnSignal.addEventListener("abort", onAbort, { once: true });
      try {
        const prompt = this.buildMemberPrompt(member, role, deliveries);
        await session.prompt(prompt);
      } finally {
        turnSignal.removeEventListener("abort", onAbort);
      }

      const replySummary = findMemberTurnReply(run, member, startSeq);
      settled = tracker.complete(replySummary);
    } catch (error) {
      const aborted = turnSignal.aborted || run.snapshot().status === "closed" || run.memberState(member) === "retired";
      settled = tracker.fail(aborted ? "Cancelled" : String(error), aborted);
      if (!aborted) {
        try {
          run.post(member, {
            summary: `${member} turn failed`,
            detail: String(error).slice(0, 4_000),
            assign: ["coordinator"],
          });
        } catch {
          // Ignore if run closed or member retired concurrently.
        }
      }
    } finally {
      if (activeTurns.get(member) === tracker) activeTurns.delete(member);
      turnTrackers.delete(turnId);
      runningPeerTurns.delete(turnId);
      if (settled) settledTurns.set(turnId, settled);
      const turnUsage = settled?.run.usage;
      if (turnUsage && this.run === run) {
        const merged = mergeUsageSnapshots(this.memberUsage.get(member), turnUsage);
        if (merged) this.memberUsage.set(member, merged);
      }
      if (this.activeTurnByMember === activeTurns) this.emitTurns();
      if (settled && !this.disposed && this.run === run) {
        this.emit();
      }
    }
  }

  private buildMemberPrompt(member: string, role: TeammateRole, deliveries: readonly BoardDelivery[]): string {
    const lines = [
      `You are teammate "${member}" (role: ${role}) on the shared team board.`,
      "Respond by posting your findings, progress, or handoff with team_board_post (assign the next teammate or \"coordinator\" when ready).",
    ];

    const wf = this.workflow?.snapshot();
    if (wf && wf.status === "active" && wf.currentStage) {
      const stage = wf.stages.find((item) => item.id === wf.currentStage);
      const handoffs = stage?.allowedHandoffs ? ` Allowed handoff roles: ${stage.allowedHandoffs.join(", ")}.` : "";
      lines.push(`Active workflow "${wf.workflowId}" (goal: ${wf.goal}) — stage "${wf.currentStage}".${handoffs}`);
    }

    lines.push(`New board assignments for you:\n${JSON.stringify(deliveries)}`);
    return lines.join("\n\n");
  }

  private flushHostDeliveries(): void {
    if (this.disposed || !this.parentIdle || !this.pi || this.pendingHostDeliveries.length === 0) return;

    const batch = this.pendingHostDeliveries.splice(0, this.pendingHostDeliveries.length);
    const payload = {
      type: "team_notifications",
      deliveries: batch.map(({ post, detail }) => ({
        sequence: post.sequence,
        author: post.author,
        summary: post.summary,
        ...formatNotificationDetail(detail),
        ...(post.detailRef !== undefined ? { detailRef: post.detailRef } : {}),
        ...(post.refs.length > 0 ? { refs: post.refs } : {}),
      })),
    };

    try {
      this.pi.sendMessage(
        {
          customType: "gear:team_notifications",
          content: JSON.stringify(payload),
          display: false,
          details: payload,
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      this.pendingHostDeliveries.unshift(...batch);
    }
  }

  private publishMemberTurnCard(turn: MemberTurnSnapshot): void {
    if (!this.pi) return;
    try {
      this.pi.sendMessage(
        {
          customType: "gear:member_turn",
          content: "",
          display: true,
          details: turn,
        },
        { triggerTurn: false },
      );
    } catch {
      // Display notification must not break turn completion.
    }
  }

  private emitTurns(): void {
    if (this.turnListeners.size === 0) return;
    for (const listener of [...this.turnListeners]) {
      try {
        listener();
      } catch {
        // Observer failures must not break swarm updates.
      }
    }
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.status();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Observer failures must not break swarm updates.
      }
    }
  }
}

function formatTurnTask(deliveries: readonly BoardDelivery[]): string {
  const summaries = deliveries.map((d) => d.post.summary.trim()).filter(Boolean);
  if (summaries.length === 0) return "Board assignment";
  return summaries.length === 1 ? summaries[0]! : `${summaries[0]} (+${summaries.length - 1} more)`;
}

function formatTurnDetail(deliveries: readonly BoardDelivery[]): string | undefined {
  const parts = deliveries
    .map((d) => d.detail?.trim() || d.post.summary.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts.join("\n\n---\n\n") : undefined;
}

function findMemberTurnReply(run: TeamRun, member: string, afterSequence: number): string | undefined {
  const posts = run.listPosts({ limit: 10 });
  const latest = posts.find((post) => post.sequence > afterSequence && post.author === member);
  if (!latest) return undefined;
  const detail = latest.detailRef ? run.readDetail(latest.detailRef) : undefined;
  return detail ? `${latest.summary}\n\n${detail}` : latest.summary;
}

const MAX_NOTIFICATION_DETAIL_CHARS = 1_200;

function formatNotificationDetail(detail: string | undefined): { detail?: string; detailTruncated?: boolean } {
  if (detail === undefined) return {};
  if (detail.length <= MAX_NOTIFICATION_DETAIL_CHARS) return { detail };
  return {
    detail: `${detail.slice(0, MAX_NOTIFICATION_DETAIL_CHARS)}… [truncated; call team_board_read with ref for full detail]`,
    detailTruncated: true,
  };
}

async function closeSessions(sessions: Map<string, Promise<RetainedMemberSession>>): Promise<void> {
  const outcomes = await Promise.allSettled(sessions.values());
  await Promise.allSettled(
    outcomes.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value.close()] : [])),
  );
}
