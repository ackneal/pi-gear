export interface MemberTurnConcurrencyGroup {
  readonly id: string;
  readonly maxConcurrent: number;
}

interface MemberTurnQueueOptions<Message> {
  readonly members: readonly string[];
  readonly maxConcurrency: number;
  readonly maxBatchSize?: number;
  readonly concurrencyGroup?: (member: string) => MemberTurnConcurrencyGroup | undefined;
  /** Owns session identity and reports execution failures. Failed turns are not retried. */
  readonly execute: (member: string, messages: readonly Message[], signal: AbortSignal) => Promise<void>;
  readonly onStateChange?: (member: string, active: boolean) => void;
}

export class MemberTurnQueue<Message> {
  private readonly members: Set<string>;
  private readonly maxConcurrency: number;
  private readonly maxBatchSize: number;
  private readonly concurrencyGroup: MemberTurnQueueOptions<Message>["concurrencyGroup"];
  private readonly execute: MemberTurnQueueOptions<Message>["execute"];
  private readonly onStateChange?: MemberTurnQueueOptions<Message>["onStateChange"];
  private readonly pending = new Map<string, { messages: Message[]; group: MemberTurnConcurrencyGroup | undefined }>();
  private readonly running = new Map<string, { controller: AbortController; groupId: string | undefined }>();
  private readonly controller = new AbortController();

  constructor({ members, maxConcurrency, maxBatchSize = 8, concurrencyGroup, execute, onStateChange }: MemberTurnQueueOptions<Message>) {
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new Error("Turn concurrency must be a positive integer");
    }
    if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1) {
      throw new Error("Turn batch size must be a positive integer");
    }

    this.members = new Set(members);
    this.maxConcurrency = maxConcurrency;
    this.maxBatchSize = maxBatchSize;
    this.concurrencyGroup = concurrencyGroup;
    this.execute = execute;
    this.onStateChange = onStateChange;
  }

  addMember(member: string): void {
    if (this.controller.signal.aborted) throw new Error("The member turn queue is closed");
    if (!member.trim()) throw new Error("Member ID must not be empty");
    this.members.add(member);
  }

  removeMember(member: string): void {
    this.members.delete(member);
    this.pending.delete(member);
  }

  retireMember(member: string): void {
    this.removeMember(member);
    this.running.get(member)?.controller.abort();
  }

  enqueue(recipient: string | readonly string[], message: Message, commit?: () => void, notify?: () => void): void {
    if (this.controller.signal.aborted) throw new Error("The member turn queue is closed");
    const members = typeof recipient === "string" ? [recipient] : [...new Set(recipient)];
    for (const member of members) {
      if (!this.members.has(member)) throw new Error(`Unknown team member: ${member}`);
      if ((this.pending.get(member)?.messages.length ?? 0) >= 32) throw new Error(`The member queue is full: ${member}`);
    }
    let pendingCount = 0;
    for (const { messages } of this.pending.values()) pendingCount += messages.length;
    if (pendingCount + members.length > 128) throw new Error("The team queue is full");

    const entries = members.map((member) => {
      const pending = this.pending.get(member);
      if (pending) return [member, pending.group] as const;

      const group = this.concurrencyGroup?.(member);
      if (group && (!Number.isSafeInteger(group.maxConcurrent) || group.maxConcurrent < 1)) {
        throw new Error("Turn group concurrency must be a positive integer");
      }
      return [member, group] as const;
    });

    commit?.();
    for (const [member, group] of entries) {
      const pending = this.pending.get(member);
      if (pending) pending.messages.push(message);
      else this.pending.set(member, { messages: [message], group });
    }

    notify?.();
    if (notify) queueMicrotask(() => this.dispatch());
    else this.dispatch();
  }

  pendingCount(member: string): number {
    return this.pending.get(member)?.messages.length ?? 0;
  }

  close(): void {
    this.pending.clear();
    this.controller.abort();
    for (const { controller } of this.running.values()) controller.abort();
  }

  private dispatch(): void {
    if (this.controller.signal.aborted) return;

    for (const [member, { messages, group }] of this.pending) {
      if (this.running.size >= this.maxConcurrency) break;
      if (this.running.has(member) || (group && this.isGroupFull(group))) continue;

      const batch = messages.splice(0, this.maxBatchSize);
      if (messages.length === 0) this.pending.delete(member);

      void this.run(member, batch, group?.id);
    }
  }

  private isGroupFull({ id, maxConcurrent }: MemberTurnConcurrencyGroup): boolean {
    let count = 0;
    for (const { groupId } of this.running.values()) {
      if (groupId !== id) continue;
      count += 1;
      if (count >= maxConcurrent) return true;
    }
    return false;
  }

  private async run(member: string, messages: readonly Message[], groupId: string | undefined): Promise<void> {
    const controller = new AbortController();
    this.running.set(member, { controller, groupId });
    this.onStateChange?.(member, true);
    try {
      await this.execute(member, messages, controller.signal);
    } catch {
      // The executor reports failures; a failed turn must still release its slot.
    } finally {
      this.running.delete(member);
      this.onStateChange?.(member, false);
      this.dispatch();
    }
  }
}
