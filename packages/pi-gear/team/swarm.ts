import type { PlanFollowUp } from "../context/state/activity.ts";
import { randomUUID } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { normalizeToolPath } from "../execution/filesystem/paths.ts";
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
  type TeamWorkItem,
  type WorkflowAdvanceResult,
  type WorkflowEngine,
  type WorkflowGate,
  type WorkflowSnapshot,
} from "pi-rostrix";
import {
  DEFAULT_TEAM_DEFINITION,
  DEFAULT_TEAM_ID,
  HOST_MEMBER_ID,
  resolveAvailableRoles,
  resolveTeamMember,
  type ResolvedTeamMember,
  type TeamDefinition,
} from "./composition.ts";
import {
  MemberTurnTracker,
  mergeUsageSnapshots,
  type MemberTurnSnapshot,
} from "./member-turn-tracker.ts";
import type { TaskSnapshot } from "./types.ts";
import { createGearWorkflow } from "./workflows.ts";
import type { SessionMetricsCollector } from "../ui/monitor/metrics.ts";

export type { MemberTurnSnapshot };

export interface SwarmMemberInfo {
  readonly id: string;
  readonly role: string;
  readonly agentId?: string;
  readonly status: TeamMemberStatus;
  readonly usage?: TaskSnapshot["usage"];
  readonly queued?: number;
}

export interface SwarmRosterEntry {
  readonly alias: string;
  readonly role: string;
  readonly agentId: string;
}

export interface SwarmStatusSnapshot {
  readonly runId: string;
  readonly teamId: string;
  readonly availableTeams?: readonly string[];
  readonly roster?: readonly SwarmRosterEntry[];
  readonly goal: string;
  readonly members: readonly SwarmMemberInfo[];
  readonly work?: readonly TeamWorkItem[];
  readonly workflow?: WorkflowSnapshot;
  readonly recentPosts: readonly BoardPost[];
  readonly planFollowUps?: readonly PlanFollowUp[];
}

export interface SessionSwarmOptions {
  readonly pi?: ExtensionAPI;
  readonly cwd?: () => string;
  readonly maxConcurrency?: number;
  readonly stallTimeoutMs?: number;
  readonly defaultGoal?: string;
  readonly teams?: Readonly<Record<string, TeamDefinition>>;
  readonly defaultTeamId?: string;
  readonly validateTeam?: (team: TeamDefinition) => void;
  readonly metrics?: SessionMetricsCollector | undefined;
  readonly resolveTurnPolicy?: (role: string, agentId?: string) => {
    readonly id: string;
    readonly maxConcurrent: number;
    readonly maxDurationSeconds?: number;
  };
  readonly openMember: (
    member: string,
    role: string,
    run: TeamRun,
    signal: AbortSignal,
    onEvent?: (event: AgentSessionEvent) => void,
    agentId?: string,
  ) => Promise<RetainedMemberSession>;
}

interface HostNotification {
  readonly sequence?: number;
  readonly author: string;
  readonly summary: string;
  readonly detail?: string;
  readonly detailRef?: string;
  readonly workItemId?: string;
  readonly refs: readonly string[];
}

interface MemberWriteScope {
  readonly files: readonly string[];
  inFlight: boolean;
}

const DEFAULT_SESSION_GOAL = "Session team collaboration";
const DEFAULT_TURN_DURATION_SECONDS = 86_400;
const MAX_TURN_DURATION_SECONDS = Math.floor(2_147_483_647 / 1000);

export class SessionSwarm {
  private readonly pi: ExtensionAPI | undefined;
  private readonly cwd: () => string;
  private readonly maxConcurrency: number;
  private readonly stallTimeoutMs: number;
  private readonly teams: Readonly<Record<string, TeamDefinition>>;
  private readonly validateTeam: SessionSwarmOptions["validateTeam"];
  private readonly metrics: SessionMetricsCollector | undefined;
  private readonly resolveTurnPolicy: SessionSwarmOptions["resolveTurnPolicy"];
  private readonly openMember: SessionSwarmOptions["openMember"];
  private readonly listeners = new Set<(snapshot: SwarmStatusSnapshot) => void>();
  private readonly turnListeners = new Set<() => void>();
  private readonly settledListeners = new Set<(turn: MemberTurnSnapshot, runId: string, posts: readonly BoardPost[]) => void>();
  private readonly piSubscriptions: Array<() => void> = [];
  private readonly pendingHostDeliveries: HostNotification[] = [];
  private sessions = new Map<string, Promise<RetainedMemberSession>>();
  private closingSessions = new Set<Promise<void>>();
  private activeTurnByMember = new Map<string, MemberTurnTracker>();
  private turnTrackersById = new Map<string, MemberTurnTracker>();
  private settledTurnsById = new Map<string, MemberTurnSnapshot>();
  private turnIdByPostMember = new Map<string, string>();
  private peerTurnIds = new Set<string>();
  private runningPeerTurnIds = new Set<string>();
  private cohortTurnIds = new Set<string>();
  private activeMemberScopes = new Map<string, Map<number, MemberWriteScope>>();
  private memberUsage = new Map<string, NonNullable<TaskSnapshot["usage"]>>();
  private runController = new AbortController();
  private activeTeam: TeamDefinition;
  private run!: TeamRun;
  private resetting: Promise<SwarmStatusSnapshot> | undefined;
  private pendingResetGoal: string | undefined;
  private pendingResetTeam: TeamDefinition | undefined;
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
    this.teams = options.teams && Object.keys(options.teams).length > 0
      ? options.teams
      : Object.freeze({ [DEFAULT_TEAM_ID]: DEFAULT_TEAM_DEFINITION });
    this.validateTeam = options.validateTeam;
    this.metrics = options.metrics;
    this.resolveTurnPolicy = options.resolveTurnPolicy;
    this.openMember = options.openMember;

    const initialTeamId = options.defaultTeamId ?? DEFAULT_TEAM_ID;
    const initialTeam = this.lookupTeam(initialTeamId);
    const overridesDefault = options.teams !== undefined
      && Object.hasOwn(options.teams, DEFAULT_TEAM_ID)
      && options.teams[DEFAULT_TEAM_ID] !== DEFAULT_TEAM_DEFINITION;
    if (options.defaultTeamId !== undefined || overridesDefault) {
      this.validateTeam?.(initialTeam);
    }
    this.activeTeam = initialTeam;

    if (this.pi) {
      this.piSubscriptions.push(this.pi.on("agent_start", () => {
        this.parentIdle = false;
      }));
      this.piSubscriptions.push(this.pi.on("agent_settled", () => {
        this.parentIdle = true;
        this.flushHostDeliveries();
      }));
    }

    this.createRun(options.defaultGoal ?? DEFAULT_SESSION_GOAL, this.activeTeam);
  }

  currentRun(): TeamRun {
    return this.run;
  }

  currentTeam(): TeamDefinition {
    return this.activeTeam;
  }

  availableTeams(): readonly string[] {
    return Object.freeze(Object.keys(this.teams));
  }

  resolveMember(memberId: string, team: TeamDefinition = this.activeTeam): ResolvedTeamMember | undefined {
    return resolveTeamMember(team, memberId);
  }

  status(): SwarmStatusSnapshot {
    const team: TeamSnapshot = this.run.snapshot();
    const members: SwarmMemberInfo[] = team.members.map((id) => {
      const usage = this.memberUsage.get(id);
      const queued = this.run.pendingCount(id);
      if (id === HOST_MEMBER_ID) {
        return {
          id,
          role: HOST_MEMBER_ID,
          status: team.memberStates[id] ?? "waiting",
          ...(usage ? { usage } : {}),
        };
      }
      const resolved = resolveTeamMember(this.activeTeam, id);
      return {
        id,
        role: resolved?.role ?? "worker",
        ...(resolved?.agentId ? { agentId: resolved.agentId } : {}),
        status: team.memberStates[id] ?? "waiting",
        ...(usage ? { usage } : {}),
        ...(queued ? { queued } : {}),
      };
    });

    const availableTeams = Object.keys(this.teams);
    const roster: SwarmRosterEntry[] = Object.entries(this.activeTeam.members).map(([alias, spec]) => ({
      alias,
      role: spec.role,
      agentId: spec.agent,
    }));
    return {
      runId: team.id,
      teamId: this.activeTeam.id,
      ...(availableTeams.length > 1 || availableTeams[0] !== DEFAULT_TEAM_ID ? { availableTeams } : {}),
      roster,
      goal: team.goal,
      members,
      ...(team.work.length > 0 ? { work: team.work } : {}),
      ...(this.workflow ? { workflow: this.workflow.snapshot() } : {}),
      recentPosts: this.run.listPosts({ limit: 8 }),
    };
  }

  activeTurns(): readonly MemberTurnSnapshot[] {
    return [...this.activeTurnByMember.values()].map((tracker) => tracker.snapshot());
  }

  hasActiveTurns(): boolean {
    return this.activeTurnByMember.size > 0;
  }

  cohortTurns(): readonly MemberTurnSnapshot[] {
    const result: MemberTurnSnapshot[] = [];
    for (const turnId of this.cohortTurnIds) {
      const snap = this.getTurn(turnId);
      if (snap) result.push(snap);
    }
    return result;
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

  isPeerTurn(turnId: string): boolean {
    return this.peerTurnIds.has(turnId);
  }

  subscribe(listener: (snapshot: SwarmStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  subscribeTurns(listener: () => void): () => void {
    this.turnListeners.add(listener);
    return () => { this.turnListeners.delete(listener); };
  }

  subscribeSettled(listener: (turn: MemberTurnSnapshot, runId: string, posts: readonly BoardPost[]) => void): () => void {
    this.settledListeners.add(listener);
    return () => { this.settledListeners.delete(listener); };
  }

  startWorkflow(
    workflowId: string,
    options: { readonly goal: string; readonly gate?: WorkflowGate },
  ): WorkflowSnapshot {
    this.requireActive();
    if (this.resetting) throw new Error("Session swarm is resetting");
    const team = this.activeTeam;
    const next = createGearWorkflow(workflowId, {
      ...options,
      resolveRole: (member) => member === HOST_MEMBER_ID ? HOST_MEMBER_ID : (resolveTeamMember(team, member)?.role ?? member),
      availableRoles: resolveAvailableRoles(team),
    });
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
    this.run.retireMembers(members);
    return [...new Set(members)];
  }

  async reset(goal?: string, teamId?: string): Promise<SwarmStatusSnapshot> {
    this.requireActive();
    // Validate the requested team before closing or discarding the active run.
    let nextTeam: TeamDefinition | undefined;
    if (teamId !== undefined) {
      const candidate = this.lookupTeam(teamId);
      this.validateTeam?.(candidate);
      nextTeam = candidate;
    }
    this.pendingResetGoal = goal?.trim() || DEFAULT_SESSION_GOAL;
    this.pendingResetTeam = nextTeam ?? this.pendingResetTeam ?? this.activeTeam;
    if (this.resetting) return this.resetting;

    this.detachWorkflow();
    const oldRun = this.run;
    const oldSessions = this.sessions;
    const oldClosingSessions = this.closingSessions;
    const oldController = this.runController;
    this.unsubscribeRun?.();
    this.pendingHostDeliveries.length = 0;

    this.sessions = new Map();
    this.closingSessions = new Set();
    this.activeTurnByMember = new Map();
    this.turnTrackersById = new Map();
    this.settledTurnsById = new Map();
    this.turnIdByPostMember = new Map();
    this.peerTurnIds = new Set();
    this.runningPeerTurnIds = new Set();
    this.cohortTurnIds = new Set();
    this.activeMemberScopes = new Map();
    this.memberUsage = new Map();
    this.runController = new AbortController();
    const resetting = (async () => {
      try {
        await Promise.all([closeSessions(oldSessions), Promise.allSettled(oldClosingSessions)]);
      } finally {
        this.resetting = undefined;
      }

      const nextGoal = this.pendingResetGoal ?? DEFAULT_SESSION_GOAL;
      const targetTeam = this.pendingResetTeam ?? this.activeTeam;
      this.pendingResetGoal = undefined;
      this.pendingResetTeam = undefined;
      this.requireActive();
      this.detachWorkflow();
      this.activeTeam = targetTeam;
      this.createRun(nextGoal, targetTeam);
      this.emit();
      return this.status();
    })();
    this.resetting = resetting;

    oldRun.close();
    oldController.abort();
    this.emitTurns();
    this.emit();
    return resetting;
  }

  private lookupTeam(teamId: string): TeamDefinition {
    const team = Object.hasOwn(this.teams, teamId) ? this.teams[teamId] : undefined;
    if (!team) {
      throw new Error(`Unknown team "${teamId}". Available teams: ${Object.keys(this.teams).join(", ")}`);
    }
    return team;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingResetGoal = undefined;
    this.pendingResetTeam = undefined;
    this.unsubscribeRun?.();
    this.detachWorkflow();
    for (const unsub of this.piSubscriptions) unsub();
    this.piSubscriptions.length = 0;
    this.pendingHostDeliveries.length = 0;
    this.activeTurnByMember.clear();
    this.turnTrackersById.clear();
    this.settledTurnsById.clear();
    this.turnIdByPostMember.clear();
    this.peerTurnIds.clear();
    this.runningPeerTurnIds.clear();
    this.cohortTurnIds.clear();
    this.activeMemberScopes.clear();
    this.memberUsage.clear();
    this.listeners.clear();
    this.settledListeners.clear();

    this.runController.abort();
    this.run.close();
    this.emitTurns();
    this.turnListeners.clear();
    const toClose = this.sessions;
    const retiring = this.closingSessions;
    const resetting = this.resetting;
    this.sessions = new Map();
    this.closingSessions = new Set();
    await Promise.all([closeSessions(toClose), Promise.allSettled([...retiring, resetting])]);
  }

  private requireActive(): void {
    if (this.disposed) throw new Error("Session swarm is disposed");
  }

  private detachWorkflow(): void {
    this.unsubscribeWorkflow?.();
    this.unsubscribeWorkflow = undefined;
    this.workflow = undefined;
  }

  private createRun(goal: string, team: TeamDefinition): void {
    const sessions = this.sessions;
    const closingSessions = this.closingSessions;
    const activeMemberScopes = this.activeMemberScopes;
    const runSignal = this.runController.signal;
    // TeamRun freezes the validated target array into the committed post.
    // Keep its exact reservation keys across validation and publication.
    const reservations = new WeakMap<readonly string[], readonly string[]>();
    const run = new TeamRun(
      {
        goal,
        members: [HOST_MEMBER_ID],
        hostMember: HOST_MEMBER_ID,
        resolveMember: (member) => resolveTeamMember(team, member) !== undefined,
        validatePost: ({ author, assign, targetFiles }) => {
          this.workflow?.validateHandoff(author, assign);
          if (targetFiles && targetFiles.length > 0) {
            const keys = this.validateMemberWriteScope(activeMemberScopes, assign, targetFiles);
            if (keys) reservations.set(targetFiles, keys);
          }
        },
      },
      {
        maxConcurrency: this.maxConcurrency,
        ...(this.resolveTurnPolicy ? {
          concurrencyGroup: (member: string) => {
            const resolved = resolveTeamMember(team, member);
            return resolved ? this.resolveTurnPolicy?.(resolved.role, resolved.agentId) : undefined;
          },
        } : {}),
        execute: async (member, deliveries, signal) => {
          await this.executeMemberTurn(run, team, sessions, activeMemberScopes, runSignal, member, deliveries, signal);
        },
        notifyHost: (delivery) => {
          this.enqueueHostNotification(run, toHostNotification(delivery));
        },
        onRetire: (member) => {
          this.releaseQueuedMemberScopes(activeMemberScopes, member);

          const opening = sessions.get(member);
          if (opening) {
            sessions.delete(member);
            const closing = opening
              .then((session) => session.close())
              .catch(() => {})
              .finally(() => { closingSessions.delete(closing); });
            closingSessions.add(closing);
          }
          this.emitTurns();
        },
      },
    );

    this.run = run;
    this.metrics?.main({ runId: run.snapshot().id });
    this.unsubscribeRun = run.subscribe((_snapshot, post) => {
      if (post?.targetFiles) {
        const keys = reservations.get(post.targetFiles);
        if (keys) this.recordMemberWriteScope(run, activeMemberScopes, post, keys);
      }
      this.emit();
    });
  }

  private validateMemberWriteScope(
    activeMemberScopes: Map<string, Map<number, MemberWriteScope>>,
    assign: readonly string[],
    targetFiles: readonly string[],
  ): readonly string[] | undefined {
    const managedAssign = assign.filter((member) => member !== HOST_MEMBER_ID);
    if (managedAssign.length === 0) return;
    if (managedAssign.length > 1) {
      throw new Error(`Cannot assign targetFiles to multiple members in one post: ${managedAssign.join(", ")}. Split multi-writer assignments into separate posts.`);
    }

    const targetMember = managedAssign[0]!;
    const normalized = normalizeTargetFiles(targetFiles, this.cwd());
    for (const [otherMember, scopesBySeq] of activeMemberScopes) {
      if (otherMember === targetMember) continue;
      for (const scope of scopesBySeq.values()) {
        if (fileScopesOverlap(normalized, scope.files)) {
          throw new Error(`Target files overlap with active member ${otherMember}`);
        }
      }
    }
    return normalized;
  }

  private recordMemberWriteScope(
    run: TeamRun,
    activeMemberScopes: Map<string, Map<number, MemberWriteScope>>,
    post: BoardPost,
    normalized: readonly string[],
  ): void {
    if (!post.targetFiles || post.targetFiles.length === 0) return;
    const managedAssign = post.assign.filter((member) => member !== HOST_MEMBER_ID);
    if (managedAssign.length !== 1) return;

    const member = managedAssign[0]!;
    if (run.memberState(member) === "retired") return;

    let scopes = activeMemberScopes.get(member);
    if (!scopes) {
      scopes = new Map();
      activeMemberScopes.set(member, scopes);
    }
    scopes.set(post.sequence, { files: normalized, inFlight: false });
  }

  private releaseQueuedMemberScopes(
    activeMemberScopes: Map<string, Map<number, MemberWriteScope>>,
    member: string,
  ): void {
    const scopes = activeMemberScopes.get(member);
    if (!scopes) return;
    for (const [sequence, scope] of scopes) {
      if (!scope.inFlight) scopes.delete(sequence);
    }
    if (scopes.size === 0) activeMemberScopes.delete(member);
  }

  private async executeMemberTurn(
    run: TeamRun,
    team: TeamDefinition,
    sessions: Map<string, Promise<RetainedMemberSession>>,
    activeMemberScopes: Map<string, Map<number, MemberWriteScope>>,
    runSignal: AbortSignal,
    member: string,
    deliveries: readonly BoardDelivery[],
    queueSignal: AbortSignal,
  ): Promise<void> {
    const resolved = resolveTeamMember(team, member);
    if (!resolved) return;
    const { role, agentId } = resolved;

    const configuredDuration = this.resolveTurnPolicy?.(role, agentId).maxDurationSeconds;
    const duration = Math.min(MAX_TURN_DURATION_SECONDS,
      configuredDuration !== undefined && Number.isFinite(configuredDuration) && configuredDuration > 0
        ? configuredDuration : DEFAULT_TURN_DURATION_SECONDS);
    const deadline = new AbortController();
    const turnSignal = AbortSignal.any([queueSignal, deadline.signal]);
    const durationTimer = setTimeout(() => deadline.abort(new Error(`Turn timed out after ${duration}s`)), duration * 1000);
    durationTimer.unref();

    const activeTurns = this.activeTurnByMember;
    const turnTrackers = this.turnTrackersById;
    const settledTurns = this.settledTurnsById;
    const turnByPostMember = this.turnIdByPostMember;
    const peerTurns = this.peerTurnIds;
    const runningPeerTurns = this.runningPeerTurnIds;
    const turnId = randomUUID();
    const isPeerHandoff = !deliveries.some((delivery) => delivery.post.author === HOST_MEMBER_ID);
    const task = formatTurnTask(deliveries);
    const requestDetail = formatTurnDetail(deliveries);
    const ownedWorkIds = [...new Set(
      deliveries
        .map((delivery) => delivery.post.workItemId)
        .filter((id): id is string => id !== undefined && run.getWork(id)?.assignee === member),
    )];
    const notificationWorkItemId = ownedWorkIds[0]
      ?? deliveries.find((delivery) => delivery.post.workItemId !== undefined)?.post.workItemId;
    for (const id of ownedWorkIds) {
      const status = run.getWork(id)?.status;
      if ((status !== "pending" && status !== "blocked") || run.snapshot().status !== "open") continue;
      let latestDeliverySeq = -1;
      for (const delivery of deliveries) {
        if (delivery.post.workItemId === id && delivery.post.sequence > latestDeliverySeq) {
          latestDeliverySeq = delivery.post.sequence;
        }
      }
      if (hasBlockedReportAtOrAfter(run, id, latestDeliverySeq)) continue;
      try { run.updateWork(id, { status: "active" }); } catch {}
    }
    const tracker = new MemberTurnTracker({
      turnId,
      member,
      role,
      task,
      cwd: this.cwd(),
      ...(requestDetail ? { requestDetail } : {}),
      onUpdate: () => {
        if (this.activeTurnByMember === activeTurns && activeTurns.get(member) === tracker) {
          this.emitTurns();
        }
      },
    });
    activeTurns.set(member, tracker);
    turnTrackers.set(turnId, tracker);
    if (this.activeTurnByMember === activeTurns) {
      this.cohortTurnIds.add(turnId);
    }
    for (const delivery of deliveries) {
      turnByPostMember.set(`${delivery.post.sequence}:${member}`, turnId);
    }
    if (isPeerHandoff) {
      peerTurns.add(turnId);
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
        if (turnSignal.aborted || !this.canNotifyForMember(run, member)) {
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
          ...(notificationWorkItemId !== undefined ? { workItemId: notificationWorkItemId } : {}),
          refs: [],
        });
      }, Math.max(1, delayMs));
      stallTimer.unref?.();
    };

    turnSignal.addEventListener("abort", clearStallTimer, { once: true });
    try {
      const scopes = activeMemberScopes.get(member);
      if (scopes) {
        for (const delivery of deliveries) {
          const scope = scopes.get(delivery.post.sequence);
          if (scope) scope.inFlight = true;
        }
      }
      turnSignal.throwIfAborted();
      const childMetrics = this.metrics?.forChild({
        runId: run.snapshot().id,
        memberId: member,
        role,
        workId: notificationWorkItemId,
      });
      scheduleStallCheck(this.stallTimeoutMs);
      let opening = sessions.get(member);
      if (!opening) {
        opening = openForTurn(turnSignal, runSignal, (signal) =>
          this.openMember(
            member,
            role,
            run,
            signal,
            (event) => {
              activeTurns.get(member)?.handleEvent(event);
              childMetrics?.observeEvent(event);
            },
            agentId,
          ),
        );
        sessions.set(member, opening);
        void opening.catch(() => {
          if (sessions.get(member) === opening) sessions.delete(member);
        });
      }

      const session = await opening;
      turnSignal.throwIfAborted();

      await promptForTurn(session, this.buildMemberPrompt(member, role, deliveries, ownedWorkIds), turnSignal);
      turnSignal.throwIfAborted();

      const turnPosts = collectMemberTurnPosts(run, member, startSeq);
      const handoff = turnPosts.find((post) => post.assign.length > 0);
      const passiveUpdate = formatMemberTurnReply(run, turnPosts[0]);
      settled = tracker.complete(formatMemberTurnReply(run, handoff), passiveUpdate);
      if (!handoff && !turnSignal.aborted) {
        const summary = turnPosts.length > 0
          ? `${member} turn settled after a passive board update (no handoff)`
          : `${member} turn settled without a board handoff`;
        const detail = formatNoHandoffDetail(settled.run.result, turnPosts[0], passiveUpdate);
        this.notifyCoordinatorWithFallback(run, member, summary, detail, notificationWorkItemId);
      }
    } catch (error) {
      const aborted = queueSignal.aborted || run.snapshot().status === "closed" || run.memberState(member) === "retired";
      const detail = aborted ? "Cancelled" : String(deadline.signal.aborted ? deadline.signal.reason : error);
      settled = tracker.fail(detail, aborted);
      if (!aborted) {
        // Never overwrite an already submitted completed/blocked outcome.
        for (const id of ownedWorkIds) {
          const item = run.getWork(id);
          if (item && (item.status === "pending" || item.status === "active") && run.snapshot().status === "open") {
            try { run.updateWork(id, { status: "blocked", reason: detail.slice(0, 500) }); } catch {}
          }
        }
        this.notifyCoordinatorWithFallback(run, member, `${member} turn failed`, detail.slice(0, 4_000), notificationWorkItemId);
      }
    } finally {
      clearTimeout(durationTimer);
      clearStallTimer();
      turnSignal.removeEventListener("abort", clearStallTimer);
      const scopes = activeMemberScopes.get(member);
      if (scopes) {
        for (const delivery of deliveries) scopes.delete(delivery.post.sequence);
        if (scopes.size === 0) activeMemberScopes.delete(member);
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
      if (this.activeTurnByMember === activeTurns) {
        if (activeTurns.size === 0) this.cohortTurnIds.clear();
        this.emitTurns();
      }
      if (settled && !this.disposed && this.run === run) {
        const runId = run.snapshot().id;
        const posts = deliveries.map((delivery) => delivery.post);
        for (const listener of [...this.settledListeners]) {
          try { listener(settled, runId, posts); } catch {}
        }
        this.emit();
      }
    }
  }

  private buildMemberPrompt(
    member: string,
    role: string,
    deliveries: readonly BoardDelivery[],
    ownedWorkIds: readonly string[],
  ): string {
    const lines = [
      `You are teammate "${member}" (role: ${role}) on the shared team board.`,
      ownedWorkIds.length > 0
        ? `Respond by calling team_board_post({ summary, detail, workItemId, report: "completed" | "blocked", assign: ["<next-member>" | "coordinator"] }) when ready for owned work item(s): ${ownedWorkIds.join(", ")}. A completed report requires non-blank detail.`
        : "Respond by calling team_board_post({ summary, detail, assign: [\"<next-member>\" | \"coordinator\"] }) when ready.",
    ];

    if (deliveries.some(({ post }) => post.contextRef !== undefined)) {
      lines.push("For each assignment with a contextRef, post its report or handoff separately and set replyTo to that assignment's sequence so it stays linked to the plan step.");
    }

    const wf = this.workflow?.snapshot();
    if (wf && wf.status === "active" && wf.currentStage) {
      const stage = wf.stages.find((item) => item.id === wf.currentStage);
      const handoffs = stage?.allowedHandoffs ? ` Allowed handoff roles: ${stage.allowedHandoffs.join(", ")}.` : "";
      lines.push(`Active workflow "${wf.workflowId}" (goal: ${wf.goal}) — stage "${wf.currentStage}".${handoffs}`);
    }

    lines.push(`New board assignments for you:\n${JSON.stringify(deliveries)}`);
    return lines.join("\n\n");
  }

  private canNotifyForMember(run: TeamRun, member: string): boolean {
    return !this.disposed
      && this.run === run
      && run.snapshot().status !== "closed"
      && run.memberState(member) !== "retired";
  }

  private notifyCoordinatorWithFallback(run: TeamRun, member: string, summary: string, detail?: string, workItemId?: string): void {
    if (!this.canNotifyForMember(run, member)) return;

    try {
      run.post(member, {
        summary,
        ...(detail !== undefined ? { detail } : {}),
        ...(workItemId !== undefined ? { workItemId } : {}),
        assign: [HOST_MEMBER_ID],
      });
    } catch {
      if (!this.canNotifyForMember(run, member)) return;
      this.enqueueHostNotification(run, {
        author: member,
        summary,
        ...(detail !== undefined ? { detail } : {}),
        ...(workItemId !== undefined ? { workItemId } : {}),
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
        ...formatNotificationDetail(item.detail, item.detailRef),
        ...(item.detailRef !== undefined ? { detailRef: item.detailRef } : {}),
        ...(item.workItemId !== undefined ? { workItemId: item.workItemId } : {}),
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
    // When appendEntry is available, team/index.ts persists UI-only gear:member-turn entries
    // for peer handoffs instead of injecting model-context custom messages.
    if (typeof this.pi.appendEntry === "function") return;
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

function hasBlockedReportAtOrAfter(run: TeamRun, workItemId: string, minSequence: number): boolean {
  let before: number | undefined;
  while (true) {
    const page = run.listPosts({ workItemId, ...(before !== undefined ? { before } : {}), limit: 50 });
    if (page.length === 0) return false;
    for (const post of page) {
      if (post.sequence < minSequence) return false;
      if (post.report === "blocked") return true;
    }
    const oldest = page[page.length - 1]!.sequence;
    if (oldest <= minSequence || oldest <= 1) return false;
    before = oldest;
  }
}

function toHostNotification({ post, detail }: BoardDelivery): HostNotification {
  return {
    sequence: post.sequence,
    author: post.author,
    summary: post.summary,
    ...(detail !== undefined ? { detail } : {}),
    ...(post.detailRef !== undefined ? { detailRef: post.detailRef } : {}),
    ...(post.workItemId !== undefined ? { workItemId: post.workItemId } : {}),
    refs: post.refs,
  };
}

function normalizeTargetFiles(targetFiles: readonly string[], cwd: string): readonly string[] {
  const keys = new Set<string>();
  for (const file of targetFiles) {
    const lexical = normalizeToolPath(file, cwd);
    keys.add(lexical);
    let path = lexical;
    const missing: string[] = [];
    for (;;) {
      // Follow live links through the OS, preserving the order of symlinks and "..".
      // Only ENOENT counts as missing. ENOTDIR, ELOOP and access errors reject the post.
      const stat = statSync(path, { throwIfNoEntry: false, bigint: true });
      if (!stat) {
        const parent = dirname(path);
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
          const target = readlinkSync(path);
          path = isAbsolute(target) ? target : parent + sep + target;
          continue;
        }
        const name = basename(path);
        if (parent === path || name === "..") throw new Error(`Cannot resolve target file: ${file}`);
        missing.unshift(name);
        path = parent;
        continue;
      }

      // Resolve the existing ancestor before appending a not-yet-created suffix.
      const ancestor = realpathSync.native(path);
      const canonical = resolve(ancestor, ...missing);
      keys.add(isCaseInsensitive(ancestor) ? canonical.normalize("NFC").toLowerCase() : canonical);
      if (!missing.length && stat.isFile()) keys.add(`inode:${stat.dev}:${stat.ino}`);
      break;
    }
  }
  return [...keys];
}

// Probe an existing name without creating files, including on case-sensitive APFS.
function isCaseInsensitive(path: string): boolean {
  for (let current = path; current !== dirname(current); current = dirname(current)) {
    const name = basename(current);
    const alternate = name.replace(/[a-zA-Z]/, (c) => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
    if (alternate === name) continue;
    const other = lstatSync(resolve(dirname(current), alternate), { throwIfNoEntry: false, bigint: true });
    if (!other) return false;
    const original = lstatSync(current, { bigint: true });
    return original.dev === other.dev && original.ino === other.ino;
  }
  return process.platform === "darwin" || process.platform === "win32";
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

function formatNoHandoffDetail(
  finalResult: string | undefined,
  latestPost: BoardPost | undefined,
  passiveUpdate: string | undefined,
): string {
  if (!finalResult) return "The turn ended without assigning a next member or coordinator.";
  if (!latestPost || !passiveUpdate || finalResult === passiveUpdate.trim()) {
    return finalResult.slice(0, 4_000);
  }
  const ref = latestPost.detailRef ? `, ref ${latestPost.detailRef}` : "";
  return `${finalResult}\n\nLatest passive board post (#${latestPost.sequence}${ref}):\n${passiveUpdate}`.slice(0, 4_000);
}

const MAX_NOTIFICATION_DETAIL_CHARS = 1_200;

function formatNotificationDetail(
  detail: string | undefined,
  detailRef: string | undefined,
): { detail?: string; detailTruncated?: boolean } {
  if (detail === undefined) return {};
  if (detailRef === undefined || detail.length <= MAX_NOTIFICATION_DETAIL_CHARS) return { detail };
  return {
    detail: `${detail.slice(0, MAX_NOTIFICATION_DETAIL_CHARS)}… [truncated; call team_board_read with ref for full detail]`,
    detailTruncated: true,
  };
}

async function openForTurn(
  turnSignal: AbortSignal,
  runSignal: AbortSignal,
  open: (signal: AbortSignal) => Promise<RetainedMemberSession>,
): Promise<RetainedMemberSession> {
  const startup = new AbortController();
  const cancelStartup = () => startup.abort(turnSignal.reason);
  turnSignal.addEventListener("abort", cancelStartup, { once: true });

  try {
    // A finished startup must not bind the retained session to this turn's deadline.
    await Promise.resolve();
    turnSignal.throwIfAborted();
    const session = await open(AbortSignal.any([runSignal, startup.signal]));
    if (turnSignal.aborted) {
      await session.close();
      turnSignal.throwIfAborted();
    }
    return session;
  } finally {
    turnSignal.removeEventListener("abort", cancelStartup);
  }
}

async function promptForTurn(session: RetainedMemberSession, prompt: string, signal: AbortSignal): Promise<void> {
  let aborting: Promise<void> | undefined;
  const abort = () => { aborting = Promise.resolve().then(() => session.abort()).catch(() => {}); };
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });

  try {
    await session.prompt(prompt);
  } finally {
    signal.removeEventListener("abort", abort);
    await aborting;
  }
}

async function closeSessions(sessions: Map<string, Promise<RetainedMemberSession>>): Promise<void> {
  const outcomes = await Promise.allSettled(sessions.values());
  await Promise.allSettled(
    outcomes.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value.close()] : [])),
  );
}
