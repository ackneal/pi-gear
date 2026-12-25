import type { SandboxStatus } from "../execution/sandbox/controller.ts";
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

export function formatDoctor(
  status: SandboxStatus,
  subagents: SubagentSummary[],
  activeTools: readonly string[],
  platform: NodeJS.Platform = process.platform,
  settingsError?: string,
  lspServers: readonly LspServerSummary[] = [],
  workspaceSearch?: WorkspaceSearchStatus,
): string {
  const sandboxState = !status.configured ? "disabled by configuration" : status.enabled ? "enabled" : "unavailable";
  const bashState = !status.configured ? "host (sandbox disabled)" : status.enabled ? "sandboxed" : "unavailable";
  const lines = [
    `Sandbox: ${sandboxState}`,
    "SRT: 0.0.84 (macOS Seatbelt; violation monitor enabled)",
    `Platform: ${platform}`,
    `Workspace: ${status.workspace}`,
    `Bash: ${bashState}`,
    "Filesystem: read/edit/write application-guarded; Bash OS-isolated when sandboxed",
  ];

  if (!status.configured) {
    lines.push("Network: not applied; Bash runs on the host");
  } else if (status.network !== undefined) {
    lines.push(`Network mode: ${status.network.strictAllowlist ? "strict" : "observe"} (callback logs proxied destinations; direct localhost bypasses proxy)`);
    lines.push(`Network allow: ${describeDomains(status.network.allowedDomains)}`);
    lines.push(`Network deny: ${describeDomains(status.network.deniedDomains)}`);
    lines.push(`Network other hosts: ${status.network.strictAllowlist ? "denied" : "observed and allowed"}`);
  } else {
    lines.push("Network: unavailable");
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
  for (const summary of subagents) {
    const availability = activeTools.includes(summary.id) ? "enabled" : "disabled";
    const modelSelection = formatModelSelection(summary.modelSelection) ?? "unresolved";
    const modelStatus = summary.available ? "" : " · model unavailable";
    lines.push(`- ${summary.id}: ${availability} · ${summary.source} ${summary.mode} · ${modelSelection}${modelStatus}`);
  }

  if (lspServers.length > 0) {
    lines.push("", "LSP:");
    for (const server of lspServers) {
      const status = server.running ? "running" : server.available ? "available" : "not found";
      lines.push(`- ${status} ${server.extensions.join(" ")} · ${server.executable}`);
    }
  }

  return lines.join("\n");
}
