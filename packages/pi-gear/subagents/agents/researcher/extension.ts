import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setupMcpCapabilities } from "../../../capabilities/index.ts";
import type { McpCapabilitySpec } from "../../../capabilities/mcp/types.ts";
import { loadResearcherProfile } from "./profile.ts";
import { FIRECRAWL_RESEARCHER_SYSTEM_PROMPT, RESEARCHER_SYSTEM_PROMPT } from "./prompt.ts";

export default function researcherExtension(pi: ExtensionAPI): void {
  const profile = loadResearcherProfile();
  setupMcpCapabilities(pi, profile.capabilities.filter((capability): capability is McpCapabilitySpec => capability.kind === "mcp"));

  // The key can disappear after the parent builds the CLI arguments. Pi will not load the
  // unregistered tools; also downgrade the prompt in that case.
  if (profile.systemPrompt === RESEARCHER_SYSTEM_PROMPT && process.argv.includes(FIRECRAWL_RESEARCHER_SYSTEM_PROMPT)) {
    pi.on("before_agent_start", (event) => {
      if (event.systemPromptOptions.customPrompt === FIRECRAWL_RESEARCHER_SYSTEM_PROMPT) {
        event.systemPromptOptions.customPrompt = RESEARCHER_SYSTEM_PROMPT;
      }
      if (event.systemPromptOptions.forceSystemPrompt?.includes(FIRECRAWL_RESEARCHER_SYSTEM_PROMPT)) {
        return {
          systemPrompt: event.systemPromptOptions.forceSystemPrompt.replace(
            FIRECRAWL_RESEARCHER_SYSTEM_PROMPT,
            RESEARCHER_SYSTEM_PROMPT,
          ),
        };
      }
      return undefined;
    });
  }
}
