import type { AgentDefinition } from "pi-rostrix";
import { WORKER_SYSTEM_PROMPT } from "../subagents/agents/worker/prompt.ts";
import { mcpServerConfigs } from "../capabilities/mcp/adapter.ts";
import type { McpCapabilitySpec } from "../capabilities/mcp/types.ts";
import { researcherProfile } from "../subagents/agents/researcher/profile.ts";
import { capabilityToolNames } from "../subagents/runtime/process.ts";
import type { SubagentProfile } from "../subagents/runtime/types.ts";
import { REVIEWER_SYSTEM_PROMPT } from "../subagents/agents/reviewer/prompt.ts";

export const WORKER_DEFINITION: AgentDefinition = {
  id: "gear:worker",
  label: "Gear Worker",
  description: "Bounded worker subagent for parallel execution with targetFiles scopes.",
  prompt: {
    inheritSystemPrompt: "all",
    appendPrompt: WORKER_SYSTEM_PROMPT,
  },
  contextFiles: {
    inherit: "all",
  },
  skills: {
    inherit: "user",
  },
  tools: {
    allow: ["read", "find", "grep", "edit", "write", "bash", "fff_*"],
  },
  subagents: {
    maxDepth: 1,
    maxConcurrent: 4,
  },
  supervision: {
    wakeOn: ["completed", "failed", "stalled"],
  },
  extensions: {
    inherit: "user",
  },
};

function createResearcherDefinition(profile: SubagentProfile): AgentDefinition {
  const mcp = profile.capabilities.filter((capability): capability is McpCapabilitySpec => capability.kind === "mcp");

  return {
    id: "gear:researcher",
    label: "Gear Researcher",
    description: "Focused read-only researcher for workspace, GitHub and web search.",
    prompt: {
      systemPrompt: profile.systemPrompt,
    },
    contextFiles: {
      inherit: "user",
    },
    skills: {
      inherit: "user",
    },
    tools: {
      allow: [...capabilityToolNames(profile.capabilities), "fff_*", "github_*", "exa_*"],
    },
    mcpServers: mcpServerConfigs(mcp),
    subagents: {
      maxDepth: 1,
      maxConcurrent: 2,
    },
    supervision: {
      wakeOn: ["completed", "failed", "stalled"],
    },
    extensions: {
      inherit: "user",
    },
  };
}

export const REVIEWER_DEFINITION: AgentDefinition = {
  id: "gear:reviewer",
  label: "Gear Reviewer",
  description: "Focused read-only code reviewer.",
  prompt: {
    inheritSystemPrompt: "all",
    appendPrompt: REVIEWER_SYSTEM_PROMPT,
  },
  contextFiles: {
    inherit: "all",
  },
  skills: {
    inherit: "user",
  },
  tools: {
    allow: ["read", "find", "grep", "bash", "fff_*"],
    deny: ["edit", "write"],
  },
  subagents: {
    maxDepth: 1,
    maxConcurrent: 2,
  },
  supervision: {
    wakeOn: ["completed", "failed", "stalled"],
  },
  extensions: {
    inherit: "user",
  },
};

export function builtinAgentDefinitions(profile = researcherProfile): readonly AgentDefinition[] {
  return [WORKER_DEFINITION, createResearcherDefinition(profile), REVIEWER_DEFINITION];
}
