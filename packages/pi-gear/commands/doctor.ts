import type { ExtensionConfig } from "../config/index.ts";
import { effectiveNetworkMode } from "../execution/policy/network.ts";
import type { SandboxStatus } from "../execution/sandbox/controller.ts";
import type { NotificationStatus } from "../notifications/index.ts";
import { formatModelSelection } from "../team/model-selection.ts";
import type { SubagentSummary } from "../team/settings.ts";
import type { WorkspaceSearchStatus } from "../workspace/service.ts";

const describeDomains = (domains: readonly string[]): string => domains.length > 0 ? domains.join(", ") : "(none)";

export interface LspServerSummary {
  extensions: readonly string[];
  executable: string;
  available: boolean;
  running: boolean;
}

const describeSrtRuntime = (status: SandboxStatus, platform: NodeJS.Platform): string => {
  if (!status.configured) return "SRT: 0.0.84 (inactive; sandbox disabled)";
  if (platform !== "darwin") return `SRT: 0.0.84 (unsupported on ${platform})`;
  if (!status.enabled) return "SRT: 0.0.84 (macOS Seatbelt; inactive)";
  return "SRT: 0.0.84 (macOS Seatbelt; violation monitor active)";
};

export function formatDoctor(
  status: SandboxStatus,
  subagents: SubagentSummary[],
  activeTools: readonly string[],
  platform: NodeJS.Platform = process.platform,
  settingsError?: string,
  lspServers: readonly LspServerSummary[] = [],
  workspaceSearch?: WorkspaceSearchStatus,
  startupConfig?: ExtensionConfig,
  configuredConfig?: ExtensionConfig,
  notifications?: NotificationStatus,
): string {
  const sandboxState = !status.configured ? "disabled by configuration" : status.enabled ? "enabled" : "unavailable";
  const bashState = !status.configured ? "host (sandbox disabled)" : status.enabled ? "sandboxed" : "unavailable";
  const lines = [
    `Sandbox: ${sandboxState}`,
    describeSrtRuntime(status, platform),
    `Platform: ${platform}`,
    `Workspace: ${status.workspace}`,
    `Bash: ${bashState}`,
    "Filesystem: read/edit/write application-guarded; Bash OS-isolated when sandboxed",
  ];

  if (startupConfig !== undefined) {
    const effRead = startupConfig.filesystem.externalRead ?? "ask";
    const effWrite = startupConfig.filesystem.externalWrite ?? "ask";
    lines.push(`External access: read=${effRead}, write=${effWrite}`);
    if (configuredConfig !== undefined) {
      const pending =
        configuredConfig.sandbox.enabled !== startupConfig.sandbox.enabled ||
        effectiveNetworkMode(configuredConfig) !== effectiveNetworkMode(startupConfig) ||
        (configuredConfig.filesystem.externalRead ?? "ask") !== effRead ||
        (configuredConfig.filesystem.externalWrite ?? "ask") !== effWrite;
      if (pending) {
        lines.push("Pending restart: configured sandbox/external modes differ from active startup modes");
      }
    }
  }

  if (!status.configured) {
    lines.push("Network: not applied; Bash runs on the host");
  } else if (status.network !== undefined) {
    lines.push(
      status.network.strictAllowlist
        ? "Network mode: strict (allowlist enforced; direct localhost bypasses proxy)"
        : "Network mode: observe (callback logs proxied destinations; direct localhost bypasses proxy)",
    );
    lines.push(`Network allow: ${describeDomains(status.network.allowedDomains)}`);
    lines.push(`Network deny: ${describeDomains(status.network.deniedDomains)}`);
    lines.push(`Network other hosts: ${status.network.strictAllowlist ? "denied" : "observed and allowed"}`);
    if (status.sockets && status.sockets.length > 0) {
      lines.push(`Unix sockets: ${status.sockets.join(", ")}`);
    }
    if (status.localPorts && status.localPorts.length > 0) {
      lines.push(`Localhost ports: ${status.localPorts.join(", ")}`);
    }
    if (status.localBinding) {
      lines.push("Localhost binding: enabled (wildcard local bind/inbound on macOS)");
    }
  } else {
    lines.push("Network: unavailable");
  }
  if (status.observer && status.observer.retained > 0) {
    lines.push(`Security observer: ${status.observer.retained} events (${status.observer.allowed} allowed, ${status.observer.denied} denied, ${status.observer.knownRisk} known-risk)`);
    if (status.observer.hosts) {
      if (status.observer.hosts.knownRisk.length > 0) {
        lines.push(`Observed known-risk hosts: ${status.observer.hosts.knownRisk.join(", ")}`);
      }
      if (status.observer.hosts.unknown.length > 0) {
        lines.push(`Observed unknown hosts: ${status.observer.hosts.unknown.join(", ")}`);
      }
      if (status.observer.hosts.denied.length > 0) {
        lines.push(`Observed denied hosts: ${status.observer.hosts.denied.join(", ")}`);
      }
    }
  }
  if (status.configured && !status.enabled && status.reason !== undefined) {
    lines.splice(1, 0, `Reason: ${status.reason}`);
  }

  if (workspaceSearch) {
    lines.push("", "Workspace search:");
    lines.push(`- backend FFF ${workspaceSearch.version}`);
    lines.push(`- ${workspaceSearch.state}${workspaceSearch.error ? ` · ${workspaceSearch.error}` : ""}`);
    lines.push(`- ${workspaceSearch.indexedFiles} indexed files · watcher ${workspaceSearch.watcherReady ? "ready" : "starting"}`);
    lines.push(`- content index ${workspaceSearch.contentIndex ? "enabled" : "disabled"} · shared sidecar ${workspaceSearch.sharedSidecar ? "connected" : "unavailable"}`);
    lines.push("- frecency/history session-only");
  }

  lines.push("", "Subagents:");
  if (settingsError) lines.push(`Runtime config: invalid · ${settingsError}`);
  const teamActive = activeTools.includes("team");
  for (const summary of subagents) {
    const availability = activeTools.includes(summary.id)
      ? "enabled"
      : !teamActive
        ? "disabled"
        : summary.teamStatus === "active" || summary.teamStatus === undefined
          ? "enabled"
          : summary.teamStatus === "inactive"
            ? "inactive"
            : "disabled";
    const modelSelection = formatModelSelection(summary.modelSelection) ?? "unresolved";
    const agentStatus = summary.agentExists === false ? " · missing agent" : "";
    const modelStatus = summary.available ? "" : " · model unavailable";
    lines.push(`- ${summary.id}: ${availability} · ${summary.source} ${summary.mode} · ${modelSelection}${agentStatus}${modelStatus}`);
  }

  if (lspServers.length > 0) {
    lines.push("", "LSP:");
    for (const server of lspServers) {
      const status = server.running ? "running" : server.available ? "available" : "not found";
      lines.push(`- ${status} ${server.extensions.join(" ")} · ${server.executable}`);
    }
  }

  if (notifications) {
    lines.push("", "Notifications:");
    if (notifications.platform !== "darwin") {
      lines.push(`- macOS desktop notifications unsupported on ${notifications.platform}`);
    } else if (!notifications.enabled) {
      lines.push("- disabled by configuration");
    } else if (notifications.sshSession) {
      lines.push("- skipped in SSH session");
    } else if (!notifications.binaryPath) {
      lines.push("- terminal-notifier not found (install: brew install terminal-notifier)");
    } else {
      lines.push(`- terminal-notifier available · ${notifications.binaryPath}`);
      lines.push(`- host app: ${notifications.hostBundleId ?? "unknown (focus detection and click-to-focus unavailable)"}`);
      const settledMode = !notifications.onAgentSettled
        ? "disabled"
        : notifications.hostBundleId
          ? "when unfocused"
          : "always (host app unknown)";
      lines.push(`- agent settled alerts: ${settledMode}`);
      lines.push("- diagnostics: check System Settings → Notifications → terminal-notifier (or `terminal-notifier -diagnose` on v3+)");
    }
  }

  return lines.join("\n");
}
