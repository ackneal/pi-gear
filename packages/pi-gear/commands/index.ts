import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "pi-rostrix";
import { registerAgentControls } from "pi-rostrix";
import { loadExtensionConfig, type ExtensionConfig } from "../config/index.ts";
import type { ExecutionServices } from "../execution/index.ts";
import type { LspServices } from "../lsp/index.ts";
import type { NotificationService } from "../notifications/index.ts";
import type { SubagentServices } from "../team/index.ts";
import { formatDoctor } from "./doctor.ts";
import { handleSandboxCommand } from "./sandbox.ts";
import type { WorkspaceServices } from "../workspace/setup.ts";

export const COMMANDS = {
  doctor: "gear:doctor",
  sandbox: "gear:sandbox",
  agentModel: "gear:agent-model",
  agents: "gear:agents",
} as const;

export interface CommandServices {
  execution: ExecutionServices;
  subagents: SubagentServices;
  lsp: LspServices;
  workspace?: WorkspaceServices;
  runtime?: Runtime;
  startupConfig?: ExtensionConfig;
  notifications?: NotificationService | undefined;
}

export function setupCommands(pi: ExtensionAPI, services: CommandServices): void {
  pi.registerCommand(COMMANDS.sandbox, {
    description: "Configure pi-gear sandbox and external access modes",
    handler: (args, ctx) => handleSandboxCommand(args, ctx, services.execution, {
      ...(services.startupConfig === undefined ? {} : { startupConfig: services.startupConfig }),
    }),
  });

  pi.registerCommand(COMMANDS.agentModel, {
    description: "Set the persistent model and thinking default for an agent definition",
    handler: (args, ctx) => services.subagents.settings.configure(args, ctx),
  });

  pi.registerCommand(COMMANDS.doctor, {
    description: "Show pi-gear runtime diagnostics",
    handler: async (_args, ctx) => {
      const [lspServers, configured] = await Promise.all([
        services.lsp.statuses(ctx.cwd),
        loadExtensionConfig().catch(() => undefined),
      ]);
      const output = formatDoctor(
        services.execution.sandbox.status(),
        services.subagents.settings.summaries(ctx),
        pi.getActiveTools(),
        process.platform,
        services.subagents.settings.settingsError(),
        lspServers,
        await services.workspace?.status(ctx.cwd),
        services.startupConfig,
        configured,
        services.notifications?.status(),
      );
      pi.sendMessage({ customType: COMMANDS.doctor, content: output, display: true });
    },
  });

  if (services.runtime) {
    registerAgentControls({
      pi,
      runtime: services.runtime,
      commandName: COMMANDS.agents,
    });
  } else {
    pi.registerCommand(COMMANDS.agents, {
      description: "Select or switch active agent",
      handler: async (_args, ctx) => {
        ctx?.ui?.notify?.("Agent runtime is not available", "warning");
      },
    });
  }
}
