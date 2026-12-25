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

export interface SecurityObserverStats {
  readonly retained: number;
  readonly failures: number;
  readonly allowed: number;
  readonly denied: number;
  readonly knownRisk: number;
}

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

  stats(): SecurityObserverStats {
    let allowed = 0;
    let denied = 0;
    let knownRisk = 0;
    for (const event of this.events) {
      if (event.decision === "allow") allowed += 1;
      else if (event.decision === "deny") denied += 1;
      if (event.risk === "known-risk") knownRisk += 1;
    }
    return {
      retained: this.events.length,
      failures: this.failureCount,
      allowed,
      denied,
      knownRisk,
    };
  }

  clear(): void {
    this.events.length = 0;
    this.alertedHosts.clear();
  }
}
