import { RESEARCH_MCP_CAPABILITIES, type CapabilitySpec } from "../../../capabilities/index.ts";
import type { McpCapabilitySpec } from "../../../capabilities/mcp/types.ts";
import type { SubagentProfile } from "../../runtime/types.ts";
import { loadFirecrawlApiKey } from "./firecrawl.ts";
import { FIRECRAWL_RESEARCHER_SYSTEM_PROMPT, RESEARCHER_SYSTEM_PROMPT } from "./prompt.ts";

const workspaceCapabilities = [
  { kind: "builtin", name: "read" },
  { kind: "builtin", name: "find" },
  { kind: "builtin", name: "grep" },
] as const satisfies readonly CapabilitySpec[];
export const researcherProfile: SubagentProfile = { id: "researcher", label: "researcher", description: "Delegate focused, independent read-only research.", systemPrompt: RESEARCHER_SYSTEM_PROMPT, capabilities: [...workspaceCapabilities, ...RESEARCH_MCP_CAPABILITIES], presentation: { activity: { starting: "Researching", complete: "Research complete", drafting: "Drafting research", failed: "Research failed", aborted: "Research aborted" } } };

export function loadResearcherProfile(options?: Parameters<typeof loadFirecrawlApiKey>[0]): SubagentProfile {
  const key = loadFirecrawlApiKey(options);
  if (!key) return researcherProfile;

  const firecrawl: McpCapabilitySpec = {
    kind: "mcp",
    id: "firecrawl",
    endpoint: "https://mcp.firecrawl.dev/v2/mcp",
    headers: { Authorization: `Bearer ${key}` },
    tools: [{ name: "firecrawl_search" }, { name: "firecrawl_scrape" }],
  };
  return {
    ...researcherProfile,
    systemPrompt: FIRECRAWL_RESEARCHER_SYSTEM_PROMPT,
    capabilities: [...workspaceCapabilities, firecrawl, ...RESEARCH_MCP_CAPABILITIES],
  };
}
