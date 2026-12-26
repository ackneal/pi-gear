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
const MAX_REPORTED_HOSTS = 20;

export interface ObservedHostSummary {
  readonly knownRisk: readonly string[];
  readonly unknown: readonly string[];
  readonly denied: readonly string[];
}

export interface SecurityObserverStats {
  readonly retained: number;
  readonly allowed: number;
  readonly denied: number;
  readonly knownRisk: number;
  readonly hosts?: ObservedHostSummary | undefined;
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
    const knownRiskHosts = new Set<string>();
    const unknownHosts = new Set<string>();
    const deniedHosts = new Set<string>();
    for (const event of this.events) {
      if (event.decision === "allow") allowed += 1;
      else denied += 1;
      if (event.risk === "known-risk") knownRisk += 1;
      if (event.destination) {
        if (event.decision === "deny") deniedHosts.add(event.destination);
        else if (event.risk === "known-risk") knownRiskHosts.add(event.destination);
        else unknownHosts.add(event.destination);
      }
    }
    return {
      retained: this.events.length,
      allowed,
      denied,
      knownRisk,
      hosts: {
        knownRisk: [...knownRiskHosts].slice(-MAX_REPORTED_HOSTS),
        unknown: [...unknownHosts].slice(-MAX_REPORTED_HOSTS),
        denied: [...deniedHosts].slice(-MAX_REPORTED_HOSTS),
      },
    };
  }

  clear(): void {
    this.events.length = 0;
    this.alertedHosts.clear();
  }
}
