import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_STALL_TIMEOUT_MS,
  fileScopesOverlap,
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
import type { TaskSnapshot } from "./types.ts";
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
  readonly cwd?: () => string;
  readonly maxConcurrency?: number;
  readonly stallTimeoutMs?: number;
  readonly defaultGoal?: string;
  readonly openMember: (
    member: string,
    role: TeammateRole,
    run: TeamRun,
    signal: AbortSignal,
    onEvent?: (event: AgentSessionEvent) => void,
  ) => Promise<RetainedMemberSession>;
}

interface HostNotification {
  readonly sequence?: number;
  readonly author: string;
  readonly summary: string;
  readonly detail?: string;
  readonly detailRef?: string;
  readonly refs: readonly string[];
}

const DEFAULT_SESSION_GOAL = "Session team collaboration";

export class SessionSwarm {
  private readonly pi: ExtensionAPI | undefined;
  private readonly cwd: () => string;
  private readonly maxConcurrency: number;
  private readonly stallTimeoutMs: number;
  private readonly openMember: SessionSwarmOptions["openMember"];
  private readonly listeners = new Set<(snapshot: SwarmStatusSnapshot) => void>();
  private readonly turnListeners = new Set<() => void>();
  private readonly piSubscriptions: Array<() => void> = [];
  private readonly pendingHostDeliveries: HostNotification[] = [];
  private sessions = new Map<string, Promise<RetainedMemberSession>>();
  private activeTurnByMember = new Map<string, MemberTurnTracker>();
  private turnTrackersById = new Map<string, MemberTurnTracker>();
  private settledTurnsById = new Map<string, MemberTurnSnapshot>();
  private turnIdByPostMember = new Map<string, string>();
  private runningPeerTurnIds = new Set<string>();
  private activeWorkerScopes = new Map<string, Map<number, readonly string[]>>();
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
    this.cwd = options.cwd ?? (() => process.cwd());
    this.maxConcurrency = options.maxConcurrency ?? 4;
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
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
    this.activeWorkerScopes = new Map();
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
    this.activeWorkerScopes.clear();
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
    const activeWorkerScopes = this.activeWorkerScopes;
    const runSignal = this.runController.signal;
    const run = new TeamRun(
      {
        goal,
        members: ["coordinator"],
        hostMember: "coordinator",
        resolveMember: isTeammateId,
        validatePost: ({ author, assign, targetFiles }) => {
          this.workflow?.validateHandoff(author, assign);
          if (targetFiles && targetFiles.length > 0) {
            this.validateWorkerWriteScope(activeWorkerScopes, assign, targetFiles);
          }
        },
      },
      {
        maxConcurrency: this.maxConcurrency,
        execute: async (member, deliveries, signal) => {
          await this.executeMemberTurn(run, sessions, activeWorkerScopes, runSignal, member, deliveries, signal);
        },
        notifyHost: (delivery) => {
          this.enqueueHostNotification(run, toHostNotification(delivery));
        },
        onRetire: (member) => {
          activeWorkerScopes.delete(member);
          const opening = sessions.get(member);
          if (!opening) return;
          sessions.delete(member);
          void opening.then((session) => session.close()).catch(() => {});
        },
      },
    );

    this.run = run;
    this.unsubscribeRun = run.subscribe((_snapshot, post) => {
      if (post?.targetFiles && post.targetFiles.length > 0) {
        this.recordWorkerWriteScope(activeWorkerScopes, post);
      }
      this.emit();
    });
  }

  private validateWorkerWriteScope(
    activeWorkerScopes: Map<string, Map<number, readonly string[]>>,
    assign: readonly string[],
    targetFiles: readonly string[],
  ): void {
    const assignedWorkers = assign.filter((member) => parseTeammateRole(member) === "worker");
    if (assignedWorkers.length === 0) return;
    if (assignedWorkers.length > 1) {
      throw new Error(`Cannot assign overlapping targetFiles to multiple workers in one post: ${assignedWorkers.join(", ")}`);
    }

    const targetWorker = assignedWorkers[0]!;
    const normalized = normalizeTargetFiles(targetFiles, this.cwd());
    for (const [otherWorker, scopesBySeq] of activeWorkerScopes) {
      if (otherWorker === targetWorker) continue;
      for (const otherFiles of scopesBySeq.values()) {
        if (fileScopesOverlap(normalized, otherFiles)) {
          throw new Error(`Target files overlap with active worker ${otherWorker}: ${otherFiles.join(", ")}`);
        }
      }
    }
  }

  private recordWorkerWriteScope(
    activeWorkerScopes: Map<string, Map<number, readonly string[]>>,
    post: BoardPost,
  ): void {
    if (!post.targetFiles || post.targetFiles.length === 0) return;
    const assignedWorkers = post.assign.filter((member) => parseTeammateRole(member) === "worker");
    if (assignedWorkers.length !== 1) return;

    const worker = assignedWorkers[0]!;
    const normalized = normalizeTargetFiles(post.targetFiles, this.cwd());
    let scopes = activeWorkerScopes.get(worker);
    if (!scopes) {
      scopes = new Map();
      activeWorkerScopes.set(worker, scopes);
    }
    scopes.set(post.sequence, normalized);
  }

  private async executeMemberTurn(
    run: TeamRun,
    sessions: Map<string, Promise<RetainedMemberSession>>,
    activeWorkerScopes: Map<string, Map<number, readonly string[]>>,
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
    const turnStartedAt = tracker.snapshot().run.startedAt;
    let settled: MemberTurnSnapshot | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;

    const clearStallTimer = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };

    const scheduleStallCheck = (delayMs: number) => {
      if (!Number.isFinite(this.stallTimeoutMs) || this.stallTimeoutMs <= 0) return;
      clearStallTimer();
      stallTimer = setTimeout(() => {
        stallTimer = undefined;
        if (
          this.disposed
          || this.run !== run
          || turnSignal.aborted
          || run.snapshot().status === "closed"
          || run.memberState(member) === "retired"
        ) {
          return;
        }

        const lastActivity = tracker.snapshot().run.lastActivityAt ?? turnStartedAt;
        const inactiveMs = Date.now() - lastActivity;
        if (inactiveMs < this.stallTimeoutMs) {
          scheduleStallCheck(this.stallTimeoutMs - inactiveMs);
          return;
        }

        const inactiveSeconds = Math.max(1, Math.round(inactiveMs / 1000));
        this.enqueueHostNotification(run, {
          author: member,
          summary: `${member} turn stalled (no activity for ${inactiveSeconds}s)`,
          detail: `Task: ${task}`,
          refs: [],
        });
      }, Math.max(1, delayMs));
      stallTimer.unref?.();
    };

    try {
      turnSignal.throwIfAborted();
      scheduleStallCheck(this.stallTimeoutMs);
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

      const turnPosts = collectMemberTurnPosts(run, member, startSeq);
      const replySummary = formatMemberTurnReply(run, turnPosts[0]);
      settled = tracker.complete(replySummary);
      const aborted = turnSignal.aborted || run.snapshot().status === "closed" || run.memberState(member) === "retired";
      const hasContinuation = turnPosts.some((post) => post.assign.length > 0);
      if (!aborted && !hasContinuation) {
        const summary = turnPosts.length > 0
          ? `${member} turn settled after a passive board update (no handoff)`
          : `${member} turn settled without a board handoff`;
        const detail = (settled.run.result || "The turn ended without assigning a next member or coordinator.").slice(0, 4_000);
        this.notifyCoordinatorWithFallback(run, member, summary, detail);
      }
    } catch (error) {
      const aborted = turnSignal.aborted || run.snapshot().status === "closed" || run.memberState(member) === "retired";
      settled = tracker.fail(aborted ? "Cancelled" : String(error), aborted);
      if (!aborted) {
        this.notifyCoordinatorWithFallback(run, member, `${member} turn failed`, String(error).slice(0, 4_000));
      }
    } finally {
      clearStallTimer();
      const scopes = activeWorkerScopes.get(member);
      if (scopes) {
        for (const delivery of deliveries) scopes.delete(delivery.post.sequence);
        if (scopes.size === 0) activeWorkerScopes.delete(member);
      }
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
      "Respond by calling team_board_post({ summary, detail, assign: [\"<next-member>\" | \"coordinator\"] }) when ready.",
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

  private notifyCoordinatorWithFallback(run: TeamRun, member: string, summary: string, detail?: string): void {
    if (
      this.disposed
      || this.run !== run
      || run.snapshot().status === "closed"
      || run.memberState(member) === "retired"
    ) {
      return;
    }

    try {
      run.post(member, {
        summary,
        ...(detail !== undefined ? { detail } : {}),
        assign: ["coordinator"],
      });
    } catch {
      if (
        this.disposed
        || this.run !== run
        || run.snapshot().status === "closed"
        || run.memberState(member) === "retired"
      ) {
        return;
      }
      this.enqueueHostNotification(run, {
        author: member,
        summary,
        ...(detail !== undefined ? { detail } : {}),
        refs: [],
      });
    }
  }

  private enqueueHostNotification(run: TeamRun, notification: HostNotification): void {
    if (this.disposed || this.run !== run) return;
    this.pendingHostDeliveries.push(notification);
    this.flushHostDeliveries();
  }

  private flushHostDeliveries(): void {
    if (this.disposed || !this.parentIdle || !this.pi || this.pendingHostDeliveries.length === 0) return;

    const batch = this.pendingHostDeliveries.splice(0, this.pendingHostDeliveries.length);
    const payload = {
      type: "team_notifications",
      deliveries: batch.map((item) => ({
        ...(item.sequence !== undefined ? { sequence: item.sequence } : {}),
        author: item.author,
        summary: item.summary,
        ...formatNotificationDetail(item.detail),
        ...(item.detailRef !== undefined ? { detailRef: item.detailRef } : {}),
        ...(item.refs.length > 0 ? { refs: item.refs } : {}),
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

function toHostNotification({ post, detail }: BoardDelivery): HostNotification {
  return {
    sequence: post.sequence,
    author: post.author,
    summary: post.summary,
    ...(detail !== undefined ? { detail } : {}),
    ...(post.detailRef !== undefined ? { detailRef: post.detailRef } : {}),
    refs: post.refs,
  };
}

function normalizeTargetFiles(targetFiles: readonly string[], cwd: string): readonly string[] {
  return targetFiles.map((file) => resolve(cwd, file));
}

function collectMemberTurnPosts(run: TeamRun, member: string, afterSequence: number): BoardPost[] {
  const matched: BoardPost[] = [];
  let before: number | undefined;
  while (true) {
    const page = run.listPosts(before === undefined ? { limit: 50 } : { before, limit: 50 });
    if (page.length === 0) break;
    for (const post of page) {
      if (post.sequence <= afterSequence) return matched;
      if (post.author === member) matched.push(post);
    }
    before = page[page.length - 1]!.sequence;
  }
  return matched;
}

function formatMemberTurnReply(run: TeamRun, latest: BoardPost | undefined): string | undefined {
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
