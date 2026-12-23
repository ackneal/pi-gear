import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";
import type { McpCapabilitySpec } from "./types.ts";

export interface GearMcpServerConfig {
  url: string;
  headers?: Record<string, string>;
  exposure: "hidden";
  toolExposure: Record<string, "direct">;
}

export function mcpServerConfigs(specs: readonly McpCapabilitySpec[]): Record<string, GearMcpServerConfig> {
  return Object.fromEntries(specs.map((spec) => [spec.id, {
    url: spec.endpoint,
    ...(spec.headers ? { headers: spec.headers } : {}),
    exposure: "hidden",
    toolExposure: Object.fromEntries(spec.tools.map((tool) => [tool.name, "direct" as const])),
  }]));
}

export function setupMcpCapabilities(pi: ExtensionAPI, specs: readonly McpCapabilitySpec[]): void {
  for (const [id, config] of Object.entries(mcpServerConfigs(specs))) {
    pi.registerMcpServer(id, config);
  }
}
