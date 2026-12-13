import { parseArgs, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { init, type ResolvedAgentDefinition, type Runtime } from "pi-rostrix";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ExtensionConfig } from "../config/types.ts";
import type { WorkspaceServices } from "../workspace/setup.ts";
import { setupExtension } from "../index.ts";
import { setupSubagentSettings, type SubagentSettings } from "./settings.ts";
import { openTeamMemberSession } from "./team-run.ts";
import { createTeamBoardTools } from "./team-board-tools.ts";
import { SessionSwarm } from "./swarm.ts";
import { BUILTIN_WORKFLOW_IDS, TEAMMATE_ROLES } from "./workflows.ts";
import { formatSwarmBoardReport, formatSwarmStatusLine } from "../ui/subagent/swarm-status.ts";

export const PI_GEAR_ENTRY_PATH = fileURLToPath(new URL("../index.ts", import.meta.url));
export const TEAM_TOOLS = ["team", "team_board_post", "team_board_list", "team_board_read"] as const;

export function resolveSubagentExtensionOptions(
  agent: ResolvedAgentDefinition,
  config?: Pick<ExtensionConfig, "subagents">,
  argv: readonly string[] = process.argv.slice(2),
) {
  const inheritOverride = config?.subagents?.inheritExtensions;
  const effectiveAgent: ResolvedAgentDefinition = inheritOverride === undefined
    ? agent
    : {
        ...agent,
        extensions: Object.freeze({
          paths: agent.extensions?.paths ?? Object.freeze([]),
          exclude: agent.extensions?.exclude ?? Object.freeze([]),
          inherit: inheritOverride,
        }),
      };

  const inherit = effectiveAgent.extensions?.inherit ?? "none";
  const cliExtensions = inherit === "none" ? [] : (parseArgs([...argv]).extensions ?? []);
  const additionalExtensionPaths = [
    ...cliExtensions,
    ...(config?.subagents?.extensionPaths ?? []),
  ];
  const excludeExtensionPaths = [
    PI_GEAR_ENTRY_PATH,
    ...(config?.subagents?.excludeExtensions ?? []),
  ];

  return {
    agent: effectiveAgent,
    ...(additionalExtensionPaths.length > 0 ? { additionalExtensionPaths } : {}),
    excludeExtensionPaths,
  };
}

export interface SubagentServices {
  settings: SubagentSettings;
  swarm: SessionSwarm;
}

const teamParameters = Type.Object({
  action: Type.Union([
    Type.Literal("status"),
    Type.Literal("start_workflow"),
    Type.Literal("advance"),
    Type.Literal("clear_workflow"),
    Type.Literal("retire"),
    Type.Literal("reset"),
  ], { description: "Team management action." }),
  workflow: Type.Optional(Type.String({
    description: `Workflow ID for start_workflow. Available: ${BUILTIN_WORKFLOW_IDS.join(", ")}.`,
  })),
  goal: Type.Optional(Type.String({ description: "Goal for start_workflow or reset." })),
  stage: Type.Optional(Type.String({ description: "Optional target stage ID for advance (supports jumping forward or looping back)." })),
  members: Type.Optional(Type.Array(Type.String(), { description: "Teammate IDs to retire when action is retire." })),
}, { additionalProperties: false });

export function setupSubagents(
  pi: ExtensionAPI,
  workspace?: WorkspaceServices,
  providedRuntime?: Runtime,
  config?: ExtensionConfig,
): SubagentServices {
  const runtime = providedRuntime ?? init(pi, { autoRegisterTaskTools: false });
  const settings = setupSubagentSettings(pi);
  runtime.addDelegationToolNames(TEAM_TOOLS);

  let sessionContext: ExtensionContext | undefined;

  const swarm = new SessionSwarm({
    pi,
    openMember(member, role, run, signal) {
      const ctx = sessionContext;
      const cwd = ctx?.cwd ?? process.cwd();
      const modelSelection = ctx ? settings.resolve(role, ctx) : undefined;
      const resolved = runtime.resolveAgent(`gear:${role}`);

      return openTeamMemberSession(member, run, {
        ...resolveSubagentExtensionOptions(resolved, config),
        extensionFactories: [(childPi) => setupExtension(childPi, { child: true, fffEndpoint: workspace?.endpoint })],
        cwd,
        ...(modelSelection?.model ? { model: modelSelection.model } : {}),
        ...(modelSelection?.thinkingLevel ? { thinkingLevel: modelSelection.thinkingLevel } : {}),
        ...(ctx ? { modelRegistry: ctx.modelRegistry } : {}),
        signal,
      });
    },
  });

  const syncStatus = (ctx = sessionContext) => {
    ctx?.ui?.setStatus?.("gear:team", formatSwarmStatusLine(swarm.status()));
  };
  const unsubscribeStatus = swarm.subscribe((snapshot) => {
    sessionContext?.ui?.setStatus?.("gear:team", formatSwarmStatusLine(snapshot));
  });

  let hasSessionStarted = false;
  pi.on("session_start", async (_event, ctx) => {
    if (hasSessionStarted) {
      await swarm.reset();
    }
    hasSessionStarted = true;
    sessionContext = ctx;
    syncStatus(ctx);
  });
  pi.on("session_shutdown", async () => {
    unsubscribeStatus();
    sessionContext?.ui?.setStatus?.("gear:team", undefined);
    sessionContext = undefined;
    await swarm.dispose();
  });

  pi.registerTool({
    name: "team",
    label: "Manage session team",
    description:
      `Manage the session's shared team and optional workflow. Teammates are already available without starting a team: assign them directly via team_board_post using <role> or <role>-<slug> (${TEAMMATE_ROLES.join(", ")}). ` +
      `Use this tool to inspect status, attach/advance/clear a workflow (${BUILTIN_WORKFLOW_IDS.join(", ")}), retire finished teammates, or reset between unrelated tasks.`,
    parameters: teamParameters,
    async execute(_toolCallId, input, _signal, _onUpdate, ctx) {
      sessionContext = ctx;
      switch (input.action) {
        case "status": {
          const snapshot = swarm.status();
          return { content: [{ type: "text", text: JSON.stringify(snapshot) }], details: snapshot };
        }
        case "start_workflow": {
          if (!input.workflow) throw new Error(`start_workflow requires workflow (${BUILTIN_WORKFLOW_IDS.join(", ")})`);
          if (!input.goal?.trim()) throw new Error("start_workflow requires a non-empty goal");
          const snapshot = swarm.startWorkflow(input.workflow, {
            goal: input.goal,
          });
          return { content: [{ type: "text", text: JSON.stringify(snapshot) }], details: snapshot };
        }
        case "advance": {
          const result = await swarm.advanceWorkflow(input.stage);
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        }
        case "clear_workflow": {
          swarm.clearWorkflow();
          const snapshot = swarm.status();
          return { content: [{ type: "text", text: JSON.stringify(snapshot) }], details: snapshot };
        }
        case "retire": {
          if (!input.members || input.members.length === 0) throw new Error("retire requires at least one member ID");
          const retired = swarm.retire(input.members);
          const snapshot = swarm.status();
          return { content: [{ type: "text", text: JSON.stringify({ retired, status: snapshot }) }], details: { retired, status: snapshot } };
        }
        case "reset": {
          const snapshot = await swarm.reset(input.goal);
          return { content: [{ type: "text", text: JSON.stringify(snapshot) }], details: snapshot };
        }
      }
    },
  });

  const boardTools = createTeamBoardTools(() => swarm.currentRun(), "coordinator");
  pi.registerTool({
    ...boardTools.list,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      sessionContext = ctx;
      return boardTools.list.execute(toolCallId, params);
    },
  });
  pi.registerTool({
    ...boardTools.read,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      sessionContext = ctx;
      return boardTools.read.execute(toolCallId, params);
    },
  });
  pi.registerTool({
    ...boardTools.post,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      sessionContext = ctx;
      return boardTools.post.execute(toolCallId, params);
    },
  });

  if (process.env.PI_GEAR_CHILD !== "1") {
    pi.registerCommand("gear:team", {
      description: "Show the current session team status and recent board posts",
      handler: async () => {
        pi.sendMessage({
          customType: "gear:team",
          content: formatSwarmBoardReport(swarm.status()),
          display: true,
        }, { triggerTurn: false });
      },
    });
  }

  return { settings, swarm };
}
