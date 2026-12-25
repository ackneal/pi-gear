import type { MemberTurnSnapshot } from "../../team/swarm.ts";
import type { SubagentActivity, TaskSnapshot } from "../../team/types.ts";

export const GEAR_MEMBER_TURN_ENTRY_TYPE = "gear:member-turn";
export const PROJECTED_ENTRY_VERSION = 1;
export const MAX_PROJECTED_ACTIVITIES = 100;
export const MAX_PROJECTED_ENTRY_BYTES = 64 * 1024;

export interface ProjectedMemberTurnEntry {
  readonly version: typeof PROJECTED_ENTRY_VERSION;
  readonly kind: "anchor" | "settled";
  readonly runId: string;
  readonly anchorId: string;
  readonly postKeys?: readonly string[];
  readonly turn: MemberTurnSnapshot;
}

export function boardPostKey(post: {
  readonly sequence: number;
  readonly createdAt?: number;
  readonly detailRef?: string;
}): string {
  if (post.detailRef) return `ref:${post.detailRef}`;
  return `seq:${post.sequence}:${post.createdAt ?? 0}`;
}

function safeExcerpt(text: string | undefined, maxChars: number): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1).trimEnd()}…` : trimmed;
}

function sanitizeActivityForHistory(activity: SubagentActivity): SubagentActivity | undefined {
  if (activity.kind === "tool") {
    return {
      kind: "tool",
      ...(activity.id ? { id: activity.id } : {}),
      name: activity.name,
      status: activity.status,
      ...(activity.startedAt !== undefined ? { startedAt: activity.startedAt } : {}),
      ...(activity.finishedAt !== undefined ? { finishedAt: activity.finishedAt } : {}),
      ...(activity.display ? { display: activity.display } : {}),
    };
  }
  if (activity.kind === "notice") {
    return {
      kind: "notice",
      level: activity.level,
      text: safeExcerpt(activity.text, 512) ?? "",
    };
  }
  // Never persist raw thinking text in historical projections.
  return undefined;
}

export function projectTurnForHistory(
  snapshot: MemberTurnSnapshot,
  runId: string,
  kind: "anchor" | "settled",
  anchorId = snapshot.turnId,
  postKeys?: readonly string[],
): ProjectedMemberTurnEntry {
  const safeActivities = snapshot.run.activities
    .map(sanitizeActivityForHistory)
    .filter((item): item is SubagentActivity => item !== undefined);

  let activitiesTruncated = Boolean(snapshot.run.activitiesTruncated);
  let toolActivitiesTruncated = Boolean(snapshot.run.toolActivitiesTruncated);
  let boundedActivities = safeActivities;
  if (boundedActivities.length > MAX_PROJECTED_ACTIVITIES) {
    boundedActivities = boundedActivities.slice(-MAX_PROJECTED_ACTIVITIES);
    activitiesTruncated = true;
    toolActivitiesTruncated = true;
  }

  let resultExcerpt = safeExcerpt(snapshot.run.result, 2048);
  let errorExcerpt = safeExcerpt(snapshot.run.error, 2048);

  const build = (): ProjectedMemberTurnEntry => {
    const run: TaskSnapshot = {
      status: snapshot.run.status,
      startedAt: snapshot.run.startedAt,
      ...(snapshot.run.finishedAt !== undefined ? { finishedAt: snapshot.run.finishedAt } : {}),
      ...(snapshot.run.lastActivityAt !== undefined ? { lastActivityAt: snapshot.run.lastActivityAt } : {}),
      activities: boundedActivities,
      ...(activitiesTruncated ? { activitiesTruncated: true } : {}),
      ...(toolActivitiesTruncated ? { toolActivitiesTruncated: true } : {}),
      ...(resultExcerpt !== undefined ? { result: resultExcerpt } : {}),
      ...(errorExcerpt !== undefined ? { error: errorExcerpt } : {}),
      ...(snapshot.run.retry ? { retry: snapshot.run.retry } : {}),
      ...(snapshot.run.usage ? { usage: snapshot.run.usage } : {}),
    };

    return {
      version: PROJECTED_ENTRY_VERSION,
      kind,
      runId,
      anchorId,
      ...(postKeys && postKeys.length > 0 ? { postKeys: [...postKeys] } : {}),
      turn: {
        turnId: snapshot.turnId,
        member: snapshot.member,
        role: snapshot.role,
        task: safeExcerpt(snapshot.task, 512) ?? "",
        run,
      },
    };
  };

  let entry = build();
  while (Buffer.byteLength(JSON.stringify(entry), "utf8") > MAX_PROJECTED_ENTRY_BYTES && boundedActivities.length > 0) {
    const dropCount = Math.max(1, Math.ceil(boundedActivities.length / 4));
    boundedActivities = boundedActivities.slice(dropCount);
    activitiesTruncated = true;
    toolActivitiesTruncated = true;
    entry = build();
  }

  if (Buffer.byteLength(JSON.stringify(entry), "utf8") > MAX_PROJECTED_ENTRY_BYTES) {
    resultExcerpt = safeExcerpt(resultExcerpt, 512);
    errorExcerpt = safeExcerpt(errorExcerpt, 512);
    entry = build();
  }

  return entry;
}

export interface SessionBranchEntryLike {
  readonly type?: string;
  readonly customType?: string;
  readonly data?: unknown;
}

function isProjectedEntry(data: unknown): data is ProjectedMemberTurnEntry {
  return Boolean(
    data
    && typeof data === "object"
    && (data as ProjectedMemberTurnEntry).version === PROJECTED_ENTRY_VERSION
    && typeof (data as ProjectedMemberTurnEntry).turn?.turnId === "string"
    && typeof (data as ProjectedMemberTurnEntry).anchorId === "string",
  );
}

export class TeamHistoryIndex {
  private readonly turnsById = new Map<string, MemberTurnSnapshot>();
  private readonly turnsByPostMember = new Map<string, MemberTurnSnapshot>();
  private readonly anchorsOnBranch = new Set<string>();

  rehydrate(branchEntries: readonly SessionBranchEntryLike[]): void {
    this.turnsById.clear();
    this.turnsByPostMember.clear();
    this.anchorsOnBranch.clear();

    for (const entry of branchEntries) {
      if (entry.type !== "custom" || entry.customType !== GEAR_MEMBER_TURN_ENTRY_TYPE) continue;
      if (!isProjectedEntry(entry.data)) continue;

      if (entry.data.kind === "anchor") {
        this.anchorsOnBranch.add(entry.data.anchorId);
      }
      this.turnsById.set(entry.data.turn.turnId, entry.data.turn);
      this.indexPostKeys(entry.data);
    }
  }

  recordAnchor(entry: ProjectedMemberTurnEntry): void {
    this.anchorsOnBranch.add(entry.anchorId);
    this.turnsById.set(entry.turn.turnId, entry.turn);
    this.indexPostKeys(entry);
  }

  recordBoardAnchor(anchorId: string): void {
    this.anchorsOnBranch.add(anchorId);
  }

  recordSettled(entry: ProjectedMemberTurnEntry): boolean {
    if (!this.anchorsOnBranch.has(entry.anchorId)) {
      return false;
    }
    this.turnsById.set(entry.turn.turnId, entry.turn);
    this.indexPostKeys(entry);
    return true;
  }

  hasAnchorOnBranch(anchorId: string): boolean {
    return this.anchorsOnBranch.has(anchorId);
  }

  getTurn(turnId: string): MemberTurnSnapshot | undefined {
    return this.turnsById.get(turnId);
  }

  getTurnForPost(
    post: { readonly sequence: number; readonly createdAt?: number; readonly detailRef?: string },
    member: string,
  ): MemberTurnSnapshot | undefined {
    return this.turnsByPostMember.get(`${boardPostKey(post)}:${member}`);
  }

  clear(): void {
    this.turnsById.clear();
    this.turnsByPostMember.clear();
    this.anchorsOnBranch.clear();
  }

  private indexPostKeys(entry: ProjectedMemberTurnEntry): void {
    if (!Array.isArray(entry.postKeys)) return;
    for (const key of entry.postKeys) {
      if (typeof key === "string" && key.length > 0) {
        this.turnsByPostMember.set(`${key}:${entry.turn.member}`, entry.turn);
      }
    }
  }
}
