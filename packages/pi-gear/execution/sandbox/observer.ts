import type { NetworkRisk } from "../policy/network.ts";

export type SecurityEventSource = "callback" | "execution";
export type SecurityEventDecision = "allow" | "deny";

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
  readonly allowed: number;
  readonly denied: number;
  readonly knownRisk: number;
}

export class SecurityObserver {
  private readonly events: SecurityEvent[] = [];
  private readonly alertedHosts = new Set<string>();

  record(event: Omit<SecurityEvent, "timestamp">): void {
    if (this.events.length >= MAX_RETAINED_EVENTS) {
      this.events.shift();
    }
    this.events.push({
      ...event,
      timestamp: new Date().toISOString(),
    });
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
      else denied += 1;
      if (event.risk === "known-risk") knownRisk += 1;
    }
    return {
      retained: this.events.length,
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
