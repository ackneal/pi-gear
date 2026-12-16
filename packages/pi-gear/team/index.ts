import { parseArgs, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { init, type ResolvedAgentDefinition, type Runtime } from "pi-rostrix";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ExtensionConfig } from "../config/types.ts";
import type { WorkspaceServices } from "../workspace/setup.ts";
import { setupExtension } from "../index.ts";
import { setupSubagentSettings, type SubagentSettings } from "./settings.ts";
import { openTeamMemberSession } from "./member-session.ts";
import { createTeamBoardTools } from "./board-tools.ts";
import { SessionSwarm, type MemberTurnSnapshot, type SwarmStatusSnapshot } from "./swarm.ts";
import { BUILTIN_WORKFLOW_IDS, TEAMMATE_ROLES } from "./workflows.ts";
import { formatSwarmBoardReport } from "../ui/team/report.ts";
import {
  PeerTurnRedrawDriver,
  emptyRenderCall,
  renderBoardListResult,
  renderBoardPostResult,
  renderBoardReadResult,
  renderMemberTurnMessage,
  renderTeamReportMessage,
  renderTeamResult,
} from "../ui/team/renderer.ts";

export const PI_GEAR_ENTRY_PATH = fileURLToPath(new URL("../index.ts", import.meta.url));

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

const TEAM_ACTIONS = [
  "status",
  "start_workflow",
  "advance",
  "clear_workflow",
  "retire",
  "reset",
] as const;

const teamParameters = Type.Object({
  action: Type.String({
    enum: TEAM_ACTIONS,
    description: `Action: ${TEAM_ACTIONS.join(" | ")}.`,
  }),
  workflow: Type.Optional(Type.String({
    enum: BUILTIN_WORKFLOW_IDS,
    description: `Workflow ID for start_workflow: ${BUILTIN_WORKFLOW_IDS.join(" | ")}.`,
  })),
  goal: Type.Optional(Type.String({ description: "Goal for start_workflow (required) or reset (optional)." })),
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

  let sessionContext: ExtensionContext | undefined;

  const stallTimeoutMs = config?.subagents?.stallTimeoutSeconds !== undefined
    ? config.subagents.stallTimeoutSeconds * 1000
    : undefined;

  const swarm = new SessionSwarm({
    pi,
    cwd: () => sessionContext?.cwd ?? process.cwd(),
    ...(stallTimeoutMs !== undefined ? { stallTimeoutMs } : {}),
    resolveTurnPolicy(role) {
      const agent = runtime.resolveAgent(`gear:${role}`);
      const { maxDurationSeconds } = agent.supervision;
      return {
        id: agent.id,
        maxConcurrent: agent.subagents.maxConcurrent,
        ...(maxDurationSeconds !== undefined ? { maxDurationSeconds } : {}),
      };
    },
    openMember(member, role, run, signal, onEvent) {
      const ctx = sessionContext;
      const cwd = ctx?.cwd ?? process.cwd();
      const modelSelection = ctx ? settings.resolve(role, ctx) : undefined;
      const resolved = runtime.resolveAgent(`gear:${role}`);
      // Pi 1.0.2 exposes the registry, but types its runtime field as private.
      const modelRuntime = ctx?.modelRegistry?.["runtime"];

      return openTeamMemberSession(member, run, {
        ...resolveSubagentExtensionOptions(resolved, config),
        extensionFactories: [(childPi) => setupExtension(childPi, { child: true, fffEndpoint: workspace?.endpoint })],
        cwd,
        ...(modelSelection?.model ? { model: modelSelection.model } : {}),
        ...(modelSelection?.thinkingLevel ? { thinkingLevel: modelSelection.thinkingLevel } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(onEvent ? { onEvent } : {}),
        signal,
      });
    },
  });

  let redrawDriverMounted = false;
  const syncRedrawDriver = (ctx = sessionContext) => {
    const ui = ctx?.ui;
    if (!ui?.setWidget) return;
    const needed = swarm.hasRunningPeerTurns();
    if (needed) {
      if (!redrawDriverMounted) {
        redrawDriverMounted = true;
        ui.setWidget("gear:team", (tui) => new PeerTurnRedrawDriver(swarm, tui));
      }
    } else if (redrawDriverMounted) {
      redrawDriverMounted = false;
      ui.setWidget("gear:team", undefined);
    }
  };

  const unsubscribeTurns = swarm.subscribeTurns(() => {
    syncRedrawDriver(sessionContext);
  });

  if (typeof pi.registerMessageRenderer === "function") {
    pi.registerMessageRenderer<MemberTurnSnapshot>("gear:member_turn", (message, options, theme) =>
      renderMemberTurnMessage(message, options, theme, swarm));
    pi.registerMessageRenderer<SwarmStatusSnapshot>("gear:team", renderTeamReportMessage);
  }

  let hasSessionStarted = false;
  pi.on("session_start", async (_event, ctx) => {
    if (hasSessionStarted) {
      redrawDriverMounted = false;
      await swarm.reset();
    }
    hasSessionStarted = true;
    sessionContext = ctx;
    syncRedrawDriver(ctx);
  });
  pi.on("session_shutdown", async () => {
    unsubscribeTurns();
    if (redrawDriverMounted) {
      redrawDriverMounted = false;
      sessionContext?.ui?.setWidget?.("gear:team", undefined);
    }
    sessionContext = undefined;
    await swarm.dispose();
  });

  pi.registerTool({
    name: "team",
    label: "Manage session team",
    executionMode: "sequential",
    description:
      `Manage the session team and optional workflow. Teammates are ready without starting a team: assign them via team_board_post({ summary, detail?, assign: ["<role>" | "<role>-<slug>"] }) for roles ${TEAMMATE_ROLES.join(", ")}. ` +
      `Actions: status; start_workflow (workflow: ${BUILTIN_WORKFLOW_IDS.join(" | ")}, goal); advance (stage?); clear_workflow; retire (members: string[]); reset (goal?).`,
    parameters: teamParameters,
    renderShell: "self",
    renderCall: emptyRenderCall,
    renderResult: renderTeamResult,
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
        default:
          throw new Error(`Unknown team action "${input.action}". Valid actions: ${TEAM_ACTIONS.join(", ")}`);
      }
    },
  });

  const boardTools = createTeamBoardTools(() => swarm.currentRun(), "coordinator");
  pi.registerTool({
    ...boardTools.list,
    renderShell: "self",
    renderCall: emptyRenderCall,
    renderResult: renderBoardListResult,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      sessionContext = ctx;
      return boardTools.list.execute(toolCallId, params);
    },
  });
  pi.registerTool({
    ...boardTools.read,
    renderShell: "self",
    renderCall: emptyRenderCall,
    renderResult: renderBoardReadResult,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      sessionContext = ctx;
      return boardTools.read.execute(toolCallId, params);
    },
  });
  pi.registerTool({
    ...boardTools.post,
    renderShell: "self",
    renderCall: emptyRenderCall,
    renderResult: (result, options, theme, context) => renderBoardPostResult(result, options, theme, context, swarm),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      sessionContext = ctx;
      return boardTools.post.execute(toolCallId, params);
    },
  });

  if (process.env.PI_GEAR_CHILD !== "1") {
    pi.registerCommand("gear:team", {
      description: "Show the current session team status and recent board posts",
      handler: async () => {
        const snapshot = swarm.status();
        pi.sendMessage({
          customType: "gear:team",
          content: formatSwarmBoardReport(snapshot),
          details: snapshot,
          display: true,
        }, { triggerTurn: false });
      },
    });
  }

  return { settings, swarm };
}
