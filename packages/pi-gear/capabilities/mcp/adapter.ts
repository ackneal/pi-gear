import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";
import type { McpCapabilitySpec } from "./types.ts";

export function mcpServerConfigs(specs: readonly McpCapabilitySpec[]): Record<string, McpServerConfig> {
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
