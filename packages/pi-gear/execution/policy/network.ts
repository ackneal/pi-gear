import { isIP } from "node:net";
import type { AccessPolicy, NetworkMode } from "../../config/index.ts";

export type NetworkDecision = "allow" | "ask" | "deny";
export type NetworkRisk = "known-risk" | "unknown";

export const normalizeNetworkHost = (host: string): string => {
  const trimmed = host.trim().toLowerCase().replace(/\.+$/, "");
  const unbracketed = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (isIP(unbracketed) === 6) {
    try {
      return new URL(`http://[${unbracketed}]/`).hostname.slice(1, -1);
    } catch {
      return unbracketed;
    }
  }
  return unbracketed;
};

export const effectiveNetworkMode = (policy: AccessPolicy): NetworkMode =>
  policy.sandbox.network.mode ?? (policy.sandbox.network.strictAllowlist ? "strict" : "observe");

const matchesHost = (selector: string, host: string, port: number | undefined): boolean => {
  const normalizedSelector = selector.trim().toLowerCase();
  let selectorHost = normalizedSelector;
  let selectorPort: number | undefined;
  if (normalizedSelector.startsWith("[")) {
    const close = normalizedSelector.indexOf("]");
    if (close !== -1) {
      selectorHost = normalizedSelector.slice(1, close);
      if (normalizedSelector[close + 1] === ":") {
        selectorPort = Number(normalizedSelector.slice(close + 2));
      }
    }
  } else {
    const firstColon = normalizedSelector.indexOf(":");
    const lastColon = normalizedSelector.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      selectorHost = normalizedSelector.slice(0, lastColon);
      selectorPort = Number(normalizedSelector.slice(lastColon + 1));
    }
  }
  selectorHost = normalizeNetworkHost(selectorHost);
  if (selectorPort !== undefined && selectorPort !== port) return false;
  return selectorHost.startsWith("*.")
    ? host.endsWith(selectorHost.slice(1)) && host !== selectorHost.slice(2)
    : host === selectorHost;
};

export const classifyNetworkRisk = (policy: AccessPolicy, host: string, port?: number): NetworkRisk => {
  const normalized = normalizeNetworkHost(host);
  const riskDomains = policy.sandbox.network.riskDomains ?? [];
  return riskDomains.some((pattern) => matchesHost(pattern, normalized, port))
    ? "known-risk"
    : "unknown";
};

export const evaluateNetwork = (policy: AccessPolicy, host: string, port?: number): NetworkDecision => {
  const normalized = normalizeNetworkHost(host);
  const matches = policy.sandbox.network.rules.filter((rule) => matchesHost(rule.host, normalized, port));
  if (matches.some((rule) => rule.access === "deny")) return "deny";
  if (matches.some((rule) => rule.access === "allow")) return "allow";
  return effectiveNetworkMode(policy) === "strict" ? "deny" : "allow";
};
