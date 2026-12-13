interface MemberTurnQueueOptions<Message> {
  readonly members: readonly string[];
  readonly maxConcurrency: number;
  readonly maxBatchSize?: number;
  /** Owns session identity and reports execution failures. Failed turns are not retried. */
  readonly execute: (member: string, messages: readonly Message[], signal: AbortSignal) => Promise<void>;
  readonly onStateChange?: (member: string, active: boolean) => void;
}

export class MemberTurnQueue<Message> {
  private readonly members: Set<string>;
  private readonly maxConcurrency: number;
  private readonly maxBatchSize: number;
  private readonly execute: MemberTurnQueueOptions<Message>["execute"];
  private readonly onStateChange?: MemberTurnQueueOptions<Message>["onStateChange"];
  private readonly pending = new Map<string, Message[]>();
  private readonly running = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly controller = new AbortController();

  constructor({ members, maxConcurrency, maxBatchSize = 8, execute, onStateChange }: MemberTurnQueueOptions<Message>) {
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new Error("Turn concurrency must be a positive integer");
    }
    if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1) {
      throw new Error("Turn batch size must be a positive integer");
    }

    this.members = new Set(members);
    this.maxConcurrency = maxConcurrency;
    this.maxBatchSize = maxBatchSize;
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
    this.members.delete(member);
    this.pending.delete(member);
    const active = this.activeControllers.get(member);
    if (active) active.abort();
  }

  enqueue(recipient: string | readonly string[], message: Message, commit?: () => void, notify?: () => void): void {
    if (this.controller.signal.aborted) throw new Error("The member turn queue is closed");
    const members = typeof recipient === "string" ? [recipient] : [...new Set(recipient)];
    for (const member of members) {
      if (!this.members.has(member)) throw new Error(`Unknown team member: ${member}`);
      if ((this.pending.get(member)?.length ?? 0) >= 32) throw new Error(`The member queue is full: ${member}`);
    }
    let pendingCount = 0;
    for (const messages of this.pending.values()) pendingCount += messages.length;
    if (pendingCount + members.length > 128) throw new Error("The team queue is full");

    commit?.();
    for (const member of members) {
      const messages = this.pending.get(member);
      if (messages) messages.push(message);
      else this.pending.set(member, [message]);
    }

    notify?.();
    if (notify) queueMicrotask(() => this.dispatch());
    else this.dispatch();
  }

  close(): void {
    this.pending.clear();
    this.controller.abort();
    for (const active of this.activeControllers.values()) active.abort();
  }

  private dispatch(): void {
    if (this.controller.signal.aborted) return;

    for (const [member, messages] of this.pending) {
      if (this.running.size >= this.maxConcurrency) break;
      if (this.running.has(member)) continue;

      const batch = messages.splice(0, this.maxBatchSize);
      if (messages.length === 0) this.pending.delete(member);
      this.running.add(member);

      void this.run(member, batch);
    }
  }

  private async run(member: string, messages: readonly Message[]): Promise<void> {
    const memberController = new AbortController();
    this.activeControllers.set(member, memberController);
    this.onStateChange?.(member, true);
    try {
      await this.execute(member, messages, memberController.signal);
    } catch {
      // The executor reports failures; a failed turn must still release its slot.
    } finally {
      this.activeControllers.delete(member);
      this.running.delete(member);
      this.onStateChange?.(member, false);
      this.dispatch();
    }
  }
}
