import type { NetworkRisk } from "../policy/network.ts";

export type SecurityEventSource = "callback" | "static-deny" | "violation" | "execution" | "filesystem";
export type SecurityEventDecision = "allow" | "deny" | "alert" | "info";

export interface SecurityEvent {
  readonly timestamp: string;
  readonly workspace: string;
  readonly destination?: string | undefined;
  readonly port?: number | undefined;
  readonly decision: SecurityEventDecision;
  readonly source: SecurityEventSource;
  readonly risk?: NetworkRisk | undefined;
  readonly reason?: string | undefined;
}

const MAX_RETAINED_EVENTS = 200;

export class SecurityObserver {
  private readonly events: SecurityEvent[] = [];
  private readonly alertedHosts = new Set<string>();
  private failureCount = 0;

  record(event: Omit<SecurityEvent, "timestamp">): void {
    try {
      if (this.events.length >= MAX_RETAINED_EVENTS) {
        this.events.shift();
      }
      this.events.push({
        ...event,
        timestamp: new Date().toISOString(),
      });
    } catch {
      this.failureCount += 1;
    }
  }

  shouldAlertHost(host: string): boolean {
    const key = host.toLowerCase();
    if (this.alertedHosts.has(key)) return false;
    if (this.alertedHosts.size >= MAX_RETAINED_EVENTS) this.alertedHosts.clear();
    this.alertedHosts.add(key);
    return true;
  }

  recent(limit = 50): readonly SecurityEvent[] {
    return this.events.slice(-Math.max(0, limit));
  }

  stats(): { readonly retained: number; readonly failures: number } {
    return { retained: this.events.length, failures: this.failureCount };
  }

  clear(): void {
    this.events.length = 0;
    this.alertedHosts.clear();
  }
}
