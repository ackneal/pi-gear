import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { init } from "pi-rostrix";
import { setupCommands } from "./commands/index.ts";
import { loadExtensionConfig, type FrozenSandboxModes } from "./config/index.ts";
import { setupPromptComposer } from "./context/prompt/index.ts";
import { setupTaskState } from "./context/state/index.ts";
import { setupExecution } from "./execution/index.ts";
import type { SandboxController } from "./execution/sandbox/controller.ts";
import { setupLifecycle } from "./lifecycle/index.ts";
import { setupLsp } from "./lsp/index.ts";
import { setupNotifications } from "./notifications/index.ts";
import { builtinAgentDefinitions } from "./agents/definitions.ts";
import { loadResearcherProfile } from "./agents/researcher/profile.ts";
import { setupSubagents } from "./team/index.ts";
import { setupThinkingDisplay } from "./ui/thinking/index.ts";
import { setupWorkspaceMonitor } from "./ui/monitor/index.ts";
import type { ChildSessionMetricsHandle, SessionMetricsCollector } from "./ui/monitor/metrics.ts";
import { setupWorkspace } from "./workspace/setup.ts";

export default async function extension(pi: ExtensionAPI): Promise<void> {
  return setupExtension(pi, { child: process.env.PI_GEAR_CHILD === "1" });
}

export async function setupExtension(
  pi: ExtensionAPI,
  options: {
    child: boolean;
    readOnly?: boolean | undefined;
    sharedController?: SandboxController | undefined;
    frozenModes?: FrozenSandboxModes | undefined;
    fffEndpoint?: ((cwd?: string) => string | undefined) | undefined;
    metrics?: SessionMetricsCollector | undefined;
    childMetrics?: ChildSessionMetricsHandle | undefined;
  },
): Promise<void> {
  const { child, readOnly, sharedController, frozenModes, fffEndpoint, metrics, childMetrics } = options;
  const config = await loadExtensionConfig();
  const notifications = child ? undefined : setupNotifications(pi, { config: config.notifications });
  const execution = setupExecution(pi, config, {
    child,
    readOnly,
    sharedController,
    frozenModes,
    deferShutdown: !child,
    notifier: notifications,
  });
  const lifecycle = setupLifecycle(pi, { child });
  const fffSource = fffEndpoint
    ? {
        current: lifecycle.fff.current,
        endpoint: (cwd?: string) => lifecycle.fff.endpoint(cwd) ?? fffEndpoint(cwd),
        failure: lifecycle.fff.failure,
      }
    : lifecycle.fff;
  const workspace = setupWorkspace(pi, execution.filesystem, fffSource);

  const hasConfiguredTeams = !child && config.teams !== undefined && Object.keys(config.teams).length > 0;
  const runtime = init(pi, {
    autoRegisterTaskTools: false,
    autoRegisterAgentControls: false,
    autoLoadDefinitions: !child && !hasConfiguredTeams,
    ...(config.subagents?.stallTimeoutSeconds !== undefined
      ? { stallTimeoutMs: config.subagents.stallTimeoutSeconds * 1000 }
      : {}),
  });
  const researcher = child ? undefined : loadResearcherProfile();
  for (const definition of builtinAgentDefinitions(researcher, execution.frozenModes.enabled)) {
    if (!runtime.getAgent(definition.id)) {
      runtime.registerAgent(definition);
    }
  }

  const plan = child ? undefined : setupTaskState(pi, execution.filesystem);
  setupPromptComposer(pi);

  setupThinkingDisplay(pi);
  const lsp = setupLsp(pi, { workspace, filesystem: execution.filesystem });

  if (child) {
    const detachChildMetrics = childMetrics?.attachExtension(pi);
    if (detachChildMetrics) {
      pi.on("session_shutdown", () => {
        detachChildMetrics();
      });
    }
    // Children share runtime services but cannot spawn another layer of subagents.
    return;
  }

  let detachMainMetrics: (() => void) | undefined;
  try {
    if (hasConfiguredTeams) {
      await runtime.loadAgentDefinitions();
    }

    const subagents = setupSubagents(
      pi,
      workspace,
      runtime,
      config,
      execution.sandbox.controller,
      execution.frozenModes,
      metrics,
      plan,
    );
    detachMainMetrics = metrics?.attachMain(pi);
    // Drain child sessions via swarm.dispose() before resetting the process-global SandboxManager.
    pi.on("session_shutdown", async () => {
      detachMainMetrics?.();
      await execution.shutdown();
    });
    setupWorkspaceMonitor(pi, { runtime, team: subagents.teamWidget });
    setupCommands(pi, { execution, subagents, lsp, workspace, runtime, startupConfig: config, notifications });
  } catch (error) {
    detachMainMetrics?.();
    await execution.shutdown();
    throw error;
  }
}
