import { randomUUID } from "node:crypto";
import { MemberTurnQueue, type MemberTurnConcurrencyGroup } from "./member-turn-queue.ts";

export const MAX_BOARD_DETAIL_CHARS = 16_000;

export type TeamWorkState = Readonly<
  | { status: "pending" | "active"; reason?: never; resultRef?: never }
  | { status: "blocked"; reason: string; resultRef?: never }
  | { status: "completed"; resultRef: string; reason?: never }
>;

export interface TeamWorkBrief {
  readonly title: string;
  readonly assignee?: string;
}

export type TeamWorkItem = Readonly<TeamWorkBrief & { id: string }> & TeamWorkState;

export type TeamMemberStatus = "active" | "waiting" | "retired";

export interface TeamRunOptions {
  readonly goal: string;
  readonly members: readonly string[];
  readonly hostMember?: string;
  readonly resolveMember?: (member: string) => boolean;
  readonly validatePost?: (input: {
    readonly author: string;
    readonly assign: readonly string[];
    readonly targetFiles?: readonly string[];
  }) => void;
}

export interface TeamSnapshot {
  readonly id: string;
  readonly goal: string;
  readonly members: readonly string[];
  readonly hostMember?: string;
  readonly memberStates: Readonly<Record<string, TeamMemberStatus>>;
  readonly status: "open" | "closed";
  readonly work: readonly TeamWorkItem[];
}

export type TeamWorkReportStatus = "active" | "blocked" | "completed";

export interface BoardPostInput {
  readonly summary: string;
  readonly detail?: string;
  readonly assign?: readonly string[];
  readonly targetFiles?: readonly string[];
  readonly workItemId?: string;
  readonly track?: boolean;
  readonly report?: TeamWorkReportStatus;
  readonly replyTo?: number;
  readonly contextRef?: string;
  readonly refs?: readonly string[];
}

export interface BoardPost extends Omit<BoardPostInput, "detail" | "assign" | "refs" | "targetFiles" | "track" | "report"> {
  readonly sequence: number;
  readonly author: string;
  readonly createdAt: number;
  readonly assign: readonly string[];
  readonly targetFiles?: readonly string[];
  readonly refs: readonly string[];
  readonly detailRef?: string;
  readonly report?: TeamWorkReportStatus;
}

export interface BoardQuery {
  readonly before?: number;
  readonly limit?: number;
  readonly workItemId?: string;
}

export interface BoardDelivery {
  readonly post: BoardPost;
  readonly detail?: string;
}

export interface TeamExecutionOptions {
  readonly maxConcurrency?: number;
  /** Each group ID must have one consistent positive limit. Return undefined for ungrouped members. */
  readonly concurrencyGroup?: (member: string) => MemberTurnConcurrencyGroup | undefined;
  readonly execute: (member: string, deliveries: readonly BoardDelivery[], signal: AbortSignal) => Promise<void>;
  readonly notifyHost?: (delivery: BoardDelivery) => void;
  readonly onRetire?: (member: string) => void | Promise<void>;
}

type BoardListener = (snapshot: TeamSnapshot, post?: BoardPost) => void;

/** An in-memory board for one run. Only explicit assignments schedule agent turns. */
export class TeamRun {
  readonly id = randomUUID();
  private readonly goal: string;
  private readonly hostMember: string | undefined;
  private readonly resolveMember: TeamRunOptions["resolveMember"] | undefined;
  private readonly validatePost: TeamRunOptions["validatePost"] | undefined;
  private readonly notifyHost: TeamExecutionOptions["notifyHost"] | undefined;
  private readonly onRetire: TeamExecutionOptions["onRetire"] | undefined;
  private readonly memberOrder: string[] = [];
  private readonly memberStates = new Map<string, TeamMemberStatus>();
  private readonly work = new Map<string, TeamWorkItem>();
  private readonly listeners = new Set<BoardListener>();
  private readonly posts: BoardPost[] = [];
  private readonly details = new Map<string, string>();
  private readonly turns?: MemberTurnQueue<BoardDelivery>;
  private status: TeamSnapshot["status"] = "open";
  private deliveries?: (() => void)[];

  constructor({ goal, members, hostMember, resolveMember, validatePost }: TeamRunOptions, execution?: TeamExecutionOptions) {
    if (!goal.trim()) throw new Error("A team run requires a goal");
    if (members.length === 0 || members.some((member) => !member.trim()) || new Set(members).size !== members.length) {
      throw new Error("A team run requires unique, non-empty member IDs");
    }
    if (hostMember !== undefined && !members.includes(hostMember)) {
      throw new Error(`Host member must be in team members: ${hostMember}`);
    }

    this.goal = goal;
    this.hostMember = hostMember;
    this.resolveMember = resolveMember;
    this.validatePost = validatePost;
    this.notifyHost = execution?.notifyHost;
    this.onRetire = execution?.onRetire;
    for (const member of members) {
      this.memberOrder.push(member);
      this.memberStates.set(member, "waiting");
    }
    if (execution) {
      const managedMembers = hostMember === undefined ? members : members.filter((member) => member !== hostMember);
      this.turns = new MemberTurnQueue({
        members: managedMembers,
        maxConcurrency: execution.maxConcurrency ?? 4,
        ...(execution.concurrencyGroup === undefined ? {} : { concurrencyGroup: execution.concurrencyGroup }),
        execute: execution.execute,
        onStateChange: (member, active) => {
          if (this.status === "closed" || this.memberStates.get(member) === "retired") return;
          this.memberStates.set(member, active ? "active" : "waiting");
          this.publish();
        },
      });
    }
  }

  snapshot(): TeamSnapshot {
    const memberStates = Object.freeze(Object.fromEntries(this.memberStates));
    return Object.freeze({
      id: this.id,
      goal: this.goal,
      members: Object.freeze([...this.memberOrder]),
      ...(this.hostMember !== undefined ? { hostMember: this.hostMember } : {}),
      memberStates,
      status: this.status,
      work: Object.freeze([...this.work.values()]),
    });
  }

  pendingCount(member: string): number {
    return this.turns?.pendingCount(member) ?? 0;
  }

  getPost(sequence: number): BoardPost | undefined {
    return this.posts[sequence - 1];
  }

  memberState(member: string): TeamMemberStatus | undefined {
    return this.memberStates.get(member);
  }

  addMember(member: string): void {
    this.requireOpen();
    if (!member.trim()) throw new Error("Member ID must not be empty");
    const existing = this.memberStates.get(member);
    if (existing === "retired") throw new Error(`Team member is retired: ${member}`);
    if (existing !== undefined) throw new Error(`Team member already exists: ${member}`);

    this.registerMember(member);
    this.publish();
  }

  retireMember(member: string): void {
    this.retireMembers([member]);
  }

  retireMembers(members: readonly string[]): void {
    this.requireOpen();
    const pending = new Set<string>();
    for (const member of members) {
      if (member === this.hostMember) throw new Error(`Cannot retire host member: ${member}`);
      const existing = this.memberStates.get(member);
      if (existing === undefined) throw new Error(`Unknown team member: ${member}`);
      if (existing !== "retired") pending.add(member);
    }
    if (pending.size === 0) return;

    // Abort callbacks must see the entire batch as retired.
    for (const member of pending) this.memberStates.set(member, "retired");
    for (const member of pending) {
      for (const item of this.work.values()) {
        if (item.assignee === member && (item.status === "pending" || item.status === "active")) {
          this.work.set(item.id, Object.freeze({
            id: item.id,
            title: item.title,
            assignee: item.assignee,
            status: "blocked" as const,
            reason: `Owner retired: ${member}`,
          }));
        }
      }
      this.turns?.retireMember(member);
      try {
        const result = this.onRetire?.(member);
        if (result !== undefined) void Promise.resolve(result).catch(() => {});
      } catch {
        // Retire cleanup failure must not prevent state transition.
      }
    }
    this.publish();
  }

  /** Subscribe to future board changes. Read snapshot() for the current board. */
  subscribe(listener: BoardListener): () => void {
    if (this.status === "closed") return () => {};
    const subscription: BoardListener = (snapshot, post) => listener(snapshot, post);
    this.listeners.add(subscription);
    return () => { this.listeners.delete(subscription); };
  }

  addWork({ title, assignee }: TeamWorkBrief): TeamWorkItem {
    this.requireOpen();
    if (!title.trim()) throw new Error("A work item requires a title");
    if (assignee !== undefined) {
      const state = this.memberStates.get(assignee);
      if (state === "retired") throw new Error(`Team member is retired: ${assignee}`);
      if (state === undefined) {
        if (!this.resolveMember?.(assignee)) throw new Error(`Unknown team member: ${assignee}`);
        this.registerMember(assignee);
      }
    }

    return this.saveWork({ id: randomUUID(), title, ...(assignee !== undefined ? { assignee } : {}), status: "pending" });
  }

  getWork(id: string): TeamWorkItem | undefined {
    return this.work.get(id);
  }

  listWork(): readonly TeamWorkItem[] {
    return Object.freeze([...this.work.values()]);
  }

  updateWork(id: string, state: TeamWorkState): TeamWorkItem {
    this.requireOpen();
    const item = this.work.get(id);
    if (!item) throw new Error(`Unknown work item: ${id}`);
    const { title, assignee } = item;
    const identity = { id, title, ...(assignee !== undefined ? { assignee } : {}) };
    switch (state.status) {
      case "blocked":
        if (!state.reason.trim()) throw new Error("Blocked work requires a reason");
        return this.saveWork({ ...identity, status: state.status, reason: state.reason });
      case "completed":
        if (!state.resultRef.trim()) throw new Error("Completed work requires a result reference");
        return this.saveWork({ ...identity, status: state.status, resultRef: state.resultRef });
      case "pending":
      case "active":
        return this.saveWork({ ...identity, status: state.status });
      default:
        throw new Error("Unknown work status");
    }
  }

  /** The host binds author to the calling member; author is not tool input. */
  post(author: string, input: BoardPostInput): BoardPost {
    this.requireOpen();
    const authorState = this.memberStates.get(author);
    if (authorState === undefined) throw new Error(`Unknown team member: ${author}`);
    if (authorState === "retired") throw new Error(`Team member is retired: ${author}`);

    const { summary, detail, workItemId, track, report, replyTo, contextRef } = input;
    if (contextRef !== undefined && (typeof contextRef !== "string" || !contextRef.trim() || contextRef.length > 128)) {
      throw new Error("Invalid board context reference");
    }
    if (typeof summary !== "string" || !summary.trim() || summary.length > 500) throw new Error("A board summary must contain 1–500 characters");
    // JSON Schema maxLength counts Unicode code points, not UTF-16 code units.
    if (detail !== undefined && (typeof detail !== "string" || detail.length > MAX_BOARD_DETAIL_CHARS * 2 ||
        (detail.length > MAX_BOARD_DETAIL_CHARS && [...detail].length > MAX_BOARD_DETAIL_CHARS))) {
      throw new Error(`Board detail must be text of at most ${MAX_BOARD_DETAIL_CHARS} characters`);
    }
    if (input.assign !== undefined && !Array.isArray(input.assign)) throw new Error("Board assign must be an array");
    if (input.targetFiles !== undefined && !Array.isArray(input.targetFiles)) throw new Error("Board targetFiles must be an array");
    if (input.refs !== undefined && !Array.isArray(input.refs)) throw new Error("Board refs must be an array");
    if (track !== undefined && typeof track !== "boolean") throw new Error("Board track must be a boolean");
    if (report !== undefined && report !== "active" && report !== "blocked" && report !== "completed") {
      throw new Error('Board report must be "active", "blocked", or "completed"');
    }

    const assign = [...new Set(input.assign ?? [])];
    const managedAssign = this.hostMember === undefined ? assign : assign.filter((member) => member !== this.hostMember);
    const shouldNotifyHost = this.hostMember !== undefined && assign.includes(this.hostMember);

    if (track) {
      if (workItemId !== undefined) throw new Error("Cannot combine track: true with an existing workItemId");
      if (report !== undefined) throw new Error("Cannot combine track: true with report");
      if (managedAssign.length !== 1) {
        throw new Error("A tracked assignment requires exactly one managed member in assign");
      }
    }

    const existingWork = workItemId !== undefined ? this.work.get(workItemId) : undefined;
    if (workItemId !== undefined && !existingWork) throw new Error(`Unknown work item: ${workItemId}`);
    if (report !== undefined) {
      if (!existingWork) throw new Error("Reporting a work outcome requires workItemId");
      const isOwner = existingWork.assignee !== undefined && author === existingWork.assignee;
      const isHost = this.hostMember !== undefined && author === this.hostMember;
      if (!isOwner && !isHost) {
        const hostSuffix = this.hostMember !== undefined ? ` or ${this.hostMember}` : "";
        throw new Error(`Only the work owner (${existingWork.assignee ?? "unassigned"})${hostSuffix} may report outcome for work item ${existingWork.id}`);
      }
      if (report === "completed" && (detail === undefined || !detail.trim())) {
        throw new Error("Completed work report requires a non-blank detail");
      }
    }

    const rawTargetFiles = input.targetFiles === undefined
      ? undefined
      : [...new Set(input.targetFiles.map((file) => (typeof file === "string" ? file.trim() : file)))];
    if (rawTargetFiles?.some((file) => typeof file !== "string" || !file || file.length > 500)) {
      throw new Error("Invalid targetFiles");
    }
    const targetFiles = rawTargetFiles && rawTargetFiles.length > 0 ? rawTargetFiles : undefined;
    const refs = [...(input.refs ?? [])];
    if (refs.length > 8 || refs.some((ref) => typeof ref !== "string" || !ref.trim() || ref.length > 250)) throw new Error("Invalid evidence references");

    const resolvedNew: string[] = [];
    for (const member of assign) {
      const state = this.memberStates.get(member);
      if (state === "retired") throw new Error(`Team member is retired: ${member}`);
      if (state === undefined) {
        if (!member.trim() || !this.resolveMember?.(member)) throw new Error(`Unknown team member: ${member}`);
        resolvedNew.push(member);
      }
    }
    if (replyTo !== undefined && (!Number.isSafeInteger(replyTo) || replyTo < 1 || replyTo > this.posts.length)) {
      throw new Error(`Unknown reply sequence: ${replyTo}`);
    }
    if (this.posts.length === 500) throw new Error("The team board is full");

    this.validatePost?.({ author, assign, ...(targetFiles !== undefined ? { targetFiles } : {}) });

    for (const member of resolvedNew) this.registerMember(member);

    const detailRef = detail === undefined ? undefined : randomUUID();
    const effectiveWorkItemId = track ? randomUUID() : workItemId;
    const post: BoardPost = Object.freeze({
      sequence: this.posts.length + 1, author, createdAt: Date.now(), summary,
      assign: Object.freeze(assign), refs: Object.freeze(refs),
      ...(targetFiles !== undefined ? { targetFiles: Object.freeze(targetFiles) } : {}),
      ...(effectiveWorkItemId !== undefined ? { workItemId: effectiveWorkItemId } : {}),
      ...(report !== undefined ? { report } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(contextRef !== undefined ? { contextRef } : {}),
      ...(detailRef !== undefined ? { detailRef } : {}),
    });
    const append = () => {
      if (detailRef !== undefined && detail !== undefined) this.details.set(detailRef, detail);
      if (track && effectiveWorkItemId !== undefined) {
        this.work.set(effectiveWorkItemId, Object.freeze({
          id: effectiveWorkItemId,
          title: summary,
          assignee: managedAssign[0]!,
          status: "pending" as const,
        }));
      } else if (report !== undefined && existingWork) {
        const identity = {
          id: existingWork.id,
          title: existingWork.title,
          ...(existingWork.assignee !== undefined ? { assignee: existingWork.assignee } : {}),
        };
        if (report === "completed") {
          this.work.set(existingWork.id, Object.freeze({ ...identity, status: "completed" as const, resultRef: detailRef! }));
        } else if (report === "blocked") {
          this.work.set(existingWork.id, Object.freeze({ ...identity, status: "blocked" as const, reason: detail?.trim() || summary.trim() }));
        } else {
          this.work.set(existingWork.id, Object.freeze({ ...identity, status: "active" as const }));
        }
      }
      this.posts.push(post);
    };
    const delivery = Object.freeze({ post, ...(detail !== undefined ? { detail } : {}) });

    if (this.turns && managedAssign.length > 0) {
      try {
        this.turns.enqueue(managedAssign, delivery, append, () => this.publish(post));
      } catch (error) {
        this.rollbackMembers(resolvedNew);
        throw error;
      }
    } else {
      append();
      this.publish(post);
    }

    if (shouldNotifyHost && this.notifyHost) {
      try {
        this.notifyHost(delivery);
      } catch {
        // Host notification failure must not prevent returning the committed post.
      }
    }
    return post;
  }

  /** Read newest first. Reuse the last sequence as the next page's exclusive cursor. */
  listPosts({ before, limit = 20, workItemId }: BoardQuery = {}): readonly BoardPost[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Board page size must be between 1 and 50");
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new Error("Invalid board cursor");

    const page: BoardPost[] = [];
    for (let index = Math.min(this.posts.length, before === undefined ? this.posts.length : before - 1) - 1; index >= 0; index--) {
      const post = this.posts[index]!;
      if (workItemId === undefined || post.workItemId === workItemId) page.push(post);
      if (page.length === limit) break;
    }
    return page;
  }

  readDetail(ref: string): string | undefined {
    return this.details.get(ref);
  }

  close(): void {
    if (this.status === "closed") return;

    this.status = "closed";
    this.turns?.close();
    this.publish();
    this.listeners.clear();
  }

  private registerMember(member: string): void {
    this.memberOrder.push(member);
    this.memberStates.set(member, "waiting");
    if (member !== this.hostMember) this.turns?.addMember(member);
  }

  private rollbackMembers(members: readonly string[]): void {
    if (members.length === 0) return;
    const toRemove = new Set(members);
    for (let i = this.memberOrder.length - 1; i >= 0; i--) {
      if (toRemove.has(this.memberOrder[i]!)) this.memberOrder.splice(i, 1);
    }
    for (const member of members) {
      this.memberStates.delete(member);
      if (member !== this.hostMember) this.turns?.removeMember(member);
    }
  }

  private requireOpen(): void {
    if (this.status === "closed") throw new Error("The team run is closed");
  }

  private saveWork(item: TeamWorkItem): TeamWorkItem {
    Object.freeze(item);
    this.work.set(item.id, item);
    this.publish();
    return item;
  }

  private publish(post?: BoardPost): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.snapshot();
    const listeners = [...this.listeners];
    const deliver = () => {
      for (const listener of listeners) {
        try {
          const result = listener(snapshot, post);
          if (result !== undefined) void Promise.resolve(result).catch(() => {});
        } catch {
          // A failing observer must not prevent other observers from seeing the change.
        }
      }
    };

    if (this.deliveries) {
      this.deliveries.push(deliver);
      return;
    }

    // Finish notifying all subscribers before delivering a nested mutation.
    const deliveries = [deliver];
    this.deliveries = deliveries;
    try {
      for (const pending of deliveries) pending();
    } finally {
      delete this.deliveries;
    }
  }
}
