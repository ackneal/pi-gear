import type { PlanActivity } from "../context/state/activity.ts";
import { parseArgs, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { init, type ResolvedAgentDefinition, type Runtime } from "pi-rostrix";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ExtensionConfig, FrozenSandboxModes } from "../config/types.ts";
import type { WorkspaceServices } from "../workspace/setup.ts";
import { setupExtension } from "../index.ts";
import type { SandboxController } from "../execution/sandbox/controller.ts";
import { setupSubagentSettings, type SubagentSettings } from "./settings.ts";
import { openTeamMemberSession } from "./member-session.ts";
import { createTeamBoardTools } from "./board-tools.ts";
import { SessionSwarm, type MemberTurnSnapshot, type SwarmStatusSnapshot } from "./swarm.ts";
import {
  buildTeamDefinitions,
  listConfiguredAgentIds,
  validateTeamDefinition,
} from "./composition.ts";
import { BUILTIN_WORKFLOW_IDS } from "./workflows.ts";
import { formatSwarmBoardReport } from "../ui/team/report.ts";
import {
  emptyRenderCall,
  PeerTurnRedrawDriver,
  renderBoardListResult,
  renderBoardPostResult,
  renderBoardReadResult,
  renderMemberTurnMessage,
  renderTeamReportMessage,
  renderTeamResult,
} from "../ui/team/renderer.ts";
import {
  boardPostKey,
  GEAR_MEMBER_TURN_ENTRY_TYPE,
  projectTurnForHistory,
  TeamHistoryIndex,
  type ProjectedMemberTurnEntry,
} from "../ui/team/history.ts";
import { sharedBranchExpansion } from "../ui/team/tree.ts";
import { TeamActivityWidget } from "../ui/team/widget.ts";
import type { SessionMetricsCollector } from "../ui/monitor/metrics.ts";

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

export interface TeamWidgetController {
  readonly swarm: SessionSwarm;
  isExpanded(): boolean;
  toggle(): void;
}

export interface SubagentServices {
  settings: SubagentSettings;
  swarm: SessionSwarm;
  teamWidget: TeamWidgetController;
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
  team: Type.Optional(Type.String({ description: "Optional named team definition ID to activate when action is reset." })),
  stage: Type.Optional(Type.String({ description: "Optional target stage ID for advance (supports jumping forward or looping back)." })),
  members: Type.Optional(Type.Array(Type.String(), { description: "Teammate IDs to retire when action is retire." })),
}, { additionalProperties: false });

const isReadOnlyAgent = (agent: ResolvedAgentDefinition): boolean => {
  const deniedBoth = agent.deniedTools.includes("edit") && agent.deniedTools.includes("write");
  if (deniedBoth) return true;
  if (agent.allowedTools === undefined) return false;
  return !agent.allowedTools.includes("edit") && !agent.allowedTools.includes("write");
};

export function setupSubagents(
  pi: ExtensionAPI,
  workspace?: WorkspaceServices,
  providedRuntime?: Runtime,
  config?: ExtensionConfig,
  sharedSandboxController?: SandboxController,
  frozenModes?: FrozenSandboxModes,
  metrics?: SessionMetricsCollector,
  plan?: PlanActivity,
): SubagentServices {
  const runtime = providedRuntime ?? init(pi, { autoRegisterTaskTools: false });
  const teams = buildTeamDefinitions(config?.teams);
  const configuredAgentIds = new Set(listConfiguredAgentIds(teams));
  let swarmRef: SessionSwarm | undefined;
  const settings = setupSubagentSettings(pi, undefined, {
    getAgentIds: () => [...configuredAgentIds],
    getAllAgentIds: () => runtime.getAllAgents().map((agent) => agent.id),
    describeAgent: (agentId) => {
      const activeTeam = swarmRef?.currentTeam();
      const inActive = activeTeam
        ? Object.values(activeTeam.members).some((spec) => spec.agent === agentId)
        : false;
      const teamStatus = inActive
        ? "active"
        : configuredAgentIds.has(agentId)
          ? "inactive"
          : "unassigned";
      let exists = false;
      try {
        runtime.resolveAgent(agentId);
        exists = true;
      } catch {
        exists = false;
      }
      return { teamStatus, exists };
    },
    getPreferredModel: (agentId) => {
      try {
        return runtime.resolveAgent(agentId).model?.preferred;
      } catch {
        return undefined;
      }
    },
  });

  let sessionContext: ExtensionContext | undefined;

  const stallTimeoutMs = config?.subagents?.stallTimeoutSeconds !== undefined
    ? config.subagents.stallTimeoutSeconds * 1000
    : undefined;

  const swarm = new SessionSwarm({
    pi,
    cwd: () => sessionContext?.cwd ?? process.cwd(),
    teams,
    validateTeam: (team) => validateTeamDefinition(team, (id) => runtime.resolveAgent(id)),
    ...(metrics ? { metrics } : {}),
    ...(stallTimeoutMs !== undefined ? { stallTimeoutMs } : {}),
    resolveTurnPolicy(role, agentId) {
      const agent = runtime.resolveAgent(agentId ?? `gear:${role}`);
      const { maxDurationSeconds } = agent.supervision;
      return {
        id: agent.id,
        maxConcurrent: agent.subagents.maxConcurrent,
        ...(maxDurationSeconds !== undefined ? { maxDurationSeconds } : {}),
      };
    },
    openMember(member, role, run, signal, onEvent, agentId) {
      const ctx = sessionContext;
      const cwd = ctx?.cwd ?? process.cwd();
      const resolved = runtime.resolveAgent(agentId ?? `gear:${role}`);
      const resolvedModel = ctx ? settings.resolveWithSource(resolved.id, ctx, resolved.model?.preferred) : undefined;
      if (resolvedModel && resolvedModel.source === "runtime" && resolvedModel.mode === "inherit" && !resolvedModel.selection.model) {
        return Promise.reject(new Error(`Cannot inherit main model for "${resolved.id}": no active main model is selected.`));
      }
      const modelSelection = resolvedModel?.selection;
      // Pi 1.0.2 exposes the registry, but types its runtime field as private.
      const modelRuntime = ctx?.modelRegistry?.["runtime"];

      const readOnly = isReadOnlyAgent(resolved);
      const childMetrics = metrics?.forChild({
        runId: run.snapshot().id,
        memberId: member,
        role,
      });
      const childDetaches: Array<() => void> = [];
      const trackedChildMetrics = childMetrics
        ? {
            get observer() {
              return childMetrics.observer;
            },
            attachExtension(childPi: ExtensionAPI) {
              const detach = childMetrics.attachExtension(childPi);
              childDetaches.push(detach);
              return detach;
            },
            observeEvent: childMetrics.observeEvent,
          }
        : undefined;
      return openTeamMemberSession(member, run, {
        ...resolveSubagentExtensionOptions(resolved, config),
        extensionFactories: [(childPi) => setupExtension(childPi, {
          child: true,
          readOnly,
          sharedController: sharedSandboxController,
          frozenModes,
          fffEndpoint: workspace?.endpoint,
          ...(trackedChildMetrics ? { childMetrics: trackedChildMetrics } : {}),
        })],
        cwd,
        ...(modelSelection?.model ? { model: modelSelection.model } : {}),
        ...(modelSelection?.thinkingLevel ? { thinkingLevel: modelSelection.thinkingLevel } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(onEvent ? { onEvent } : {}),
        signal,
      }, undefined, plan).catch((error) => {
        for (const detach of childDetaches.splice(0, childDetaches.length)) detach();
        throw error;
      });
    },
  });
  swarmRef = swarm;

  plan?.setRun(() => swarm.currentRun(), (sequence, member) => swarm.getTurnForPost(sequence, member)?.run.status);

  const statusWithPlan = async (ctx: ExtensionContext): Promise<SwarmStatusSnapshot> => {
    const followUps = await plan?.followUps(ctx);
    return { ...swarm.status(), ...(followUps?.length ? { planFollowUps: followUps } : {}) };
  };

  const historyIndex = new TeamHistoryIndex();
  const anchoredTurnIds = new Set<string>();
  let widgetExpanded = false;
  let widgetMode: "none" | "driver" | "expanded" = "none";
  let disposed = false;

  const syncTeamWidget = (ctx = sessionContext) => {
    if (disposed) return;
    if (!swarm.hasActiveTurns()) {
      widgetExpanded = false;
    }
    const ui = ctx?.ui;
    if (!ui?.setWidget) return;
    const nextMode: "none" | "driver" | "expanded" = widgetExpanded && swarm.hasActiveTurns()
      ? "expanded"
      : swarm.hasRunningPeerTurns()
        ? "driver"
        : "none";
    if (nextMode === widgetMode) return;
    widgetMode = nextMode;
    if (nextMode === "expanded") {
      ui.setWidget("gear:team", (tui, theme) => new TeamActivityWidget(swarm, tui, theme));
    } else if (nextMode === "driver") {
      ui.setWidget("gear:team", (tui) => new PeerTurnRedrawDriver(swarm, tui));
    } else {
      ui.setWidget("gear:team", undefined);
    }
  };

  const teamWidget: TeamWidgetController = {
    swarm,
    isExpanded: () => widgetExpanded && swarm.hasActiveTurns(),
    toggle: () => {
      if (disposed || !swarm.hasActiveTurns()) {
        widgetExpanded = false;
        syncTeamWidget();
        return;
      }
      widgetExpanded = !widgetExpanded;
      syncTeamWidget();
    },
  };

  const rehydrateHistory = (ctx: ExtensionContext | undefined) => {
    const entries = ctx?.sessionManager?.getBranch?.() ?? [];
    historyIndex.rehydrate(entries);
  };

  const unsubscribeTurns = swarm.subscribeTurns(() => {
    if (disposed) return;
    if (typeof pi.appendEntry === "function" && sessionContext) {
      const runId = swarm.currentRun().snapshot().id;
      for (const turn of swarm.activeTurns()) {
        if (anchoredTurnIds.has(turn.turnId)) continue;
        anchoredTurnIds.add(turn.turnId);
        if (!swarm.isPeerTurn(turn.turnId)) {
          // Coordinator-assigned turns are anchored by their team_board_post tool result;
          // track the anchor in memory so settlement persists without emitting a duplicate card.
          historyIndex.recordBoardAnchor(turn.turnId);
          continue;
        }
        const anchorEntry = projectTurnForHistory(turn, runId, "anchor", turn.turnId);
        historyIndex.recordAnchor(anchorEntry);
        pi.appendEntry(GEAR_MEMBER_TURN_ENTRY_TYPE, anchorEntry);
      }
    }
    syncTeamWidget(sessionContext);
  });

  const unsubscribeSettled = swarm.subscribeSettled((settled, runId, posts) => {
    anchoredTurnIds.delete(settled.turnId);
    if (disposed || typeof pi.appendEntry !== "function") return;
    const postKeys = posts.map(boardPostKey);
    const settledEntry = projectTurnForHistory(settled, runId, "settled", settled.turnId, postKeys);
    if (historyIndex.recordSettled(settledEntry)) {
      pi.appendEntry(GEAR_MEMBER_TURN_ENTRY_TYPE, settledEntry);
    }
  });

  const turnSource = {
    getTurn: (turnId: string) => swarm.getTurn(turnId),
    getHistoricalTurn: (turnId: string) => historyIndex.getTurn(turnId),
  };

  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer(GEAR_MEMBER_TURN_ENTRY_TYPE, (entry, options, theme) => {
      const data = entry.data as ProjectedMemberTurnEntry | undefined;
      if (!data || data.kind === "settled" || !data.turn) {
        return undefined;
      }
      const turn = historyIndex.getTurn(data.turn.turnId) ?? data.turn;
      return renderMemberTurnMessage(
        { details: turn },
        { expanded: options.expanded, outputPad: 0, keyText: () => "", keyHint: () => "" },
        theme,
        turnSource,
      );
    });
  }

  if (typeof pi.registerMessageRenderer === "function") {
    pi.registerMessageRenderer<MemberTurnSnapshot>("gear:member_turn", (message, options, theme) =>
      renderMemberTurnMessage(message, options, theme, turnSource));
    pi.registerMessageRenderer<SwarmStatusSnapshot>("gear:team", renderTeamReportMessage);
  }

  let hasSessionStarted = false;
  pi.on("session_start", async (_event, ctx) => {
    if (hasSessionStarted) {
      widgetExpanded = false;
      widgetMode = "none";
      sharedBranchExpansion.clear();
      anchoredTurnIds.clear();
      await swarm.reset();
    }
    hasSessionStarted = true;
    sessionContext = ctx;
    rehydrateHistory(ctx);
    syncTeamWidget(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    sessionContext = ctx;
    rehydrateHistory(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    sessionContext = ctx;
    rehydrateHistory(ctx);
  });
  pi.on("session_shutdown", async () => {
    disposed = true;
    unsubscribeTurns();
    unsubscribeSettled();
    if (widgetMode !== "none") {
      widgetExpanded = false;
      widgetMode = "none";
      sessionContext?.ui?.setWidget?.("gear:team", undefined);
    }
    sharedBranchExpansion.clear();
    historyIndex.clear();
    anchoredTurnIds.clear();
    sessionContext = undefined;
    await swarm.dispose();
  });

  pi.registerTool({
    name: "team",
    label: "Manage session team",
    exposure: "model-only",
    executionMode: "sequential",
    description: (() => {
      const teamSummaries = Object.values(teams).map((team) => {
        const members = Object.entries(team.members)
          .map(([alias, spec]) => spec.role === alias ? `${alias} (${spec.agent})` : `${alias} (${spec.role}, ${spec.agent})`)
          .join(", ");
        return `${team.id}: ${members}`;
      }).join("; ");
      return `Manage the session team and optional workflow. Teammates are ready without starting a team: assign them via team_board_post({ summary, detail?, assign: ["<alias>" | "<alias>-<slug>"], track? }). ` +
        `Configured teams — ${teamSummaries}. ` +
        `Actions: status; start_workflow (workflow: ${BUILTIN_WORKFLOW_IDS.join(" | ")}, goal); advance (stage?); clear_workflow; retire (members: string[]); reset (goal?, team?).`;
    })(),
    parameters: teamParameters,
    renderShell: "self",
    renderCall: emptyRenderCall,
    renderResult: renderTeamResult,
    async execute(_toolCallId, input, _signal, _onUpdate, ctx) {
      sessionContext = ctx;
      switch (input.action) {
        case "status": {
          const snapshot = await statusWithPlan(ctx);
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
          const snapshot = await swarm.reset(input.goal, input.team);
          return { content: [{ type: "text", text: JSON.stringify(snapshot) }], details: snapshot };
        }
        default:
          throw new Error(`Unknown team action "${input.action}". Valid actions: ${TEAM_ACTIONS.join(", ")}`);
      }
    },
  });

  const boardTools = createTeamBoardTools(() => swarm.currentRun(), "coordinator", plan);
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
    renderResult: (result, options, theme, context) => renderBoardPostResult(result, options, theme, context, swarm, historyIndex),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      sessionContext = ctx;
      return boardTools.post.execute(toolCallId, params);
    },
  });

  if (process.env.PI_GEAR_CHILD !== "1") {
    pi.registerCommand("gear:team", {
      description: "Show the current session team status and recent board posts",
      handler: async (_args, ctx) => {
        const snapshot = await statusWithPlan(ctx);
        pi.sendMessage({
          customType: "gear:team",
          content: formatSwarmBoardReport(snapshot),
          details: snapshot,
          display: true,
        }, { triggerTurn: false });
      },
    });
  }

  return { settings, swarm, teamWidget };
}
