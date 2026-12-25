import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionConfig, FilesystemRule, FrozenSandboxModes } from "../../config/index.ts";
import { SandboxController, type SandboxStatus } from "./controller.ts";
import { createSandboxBashTool } from "../../ui/tools/index.ts";
import { ConfirmationQueue } from "../confirmation-queue.ts";

export interface SandboxDiagnostics {
  status(): SandboxStatus;
  readonly controller?: SandboxController | undefined;
  shutdown(): Promise<void>;
}

const disabledStatus: SandboxStatus = Object.freeze({
  configured: false,
  enabled: false,
  workspace: "host",
  reason: undefined,
  network: undefined,
  monitorActive: false,
});

export interface SandboxSetupOptions {
  readonly child?: boolean | undefined;
  readonly sessionTempDir?: string | undefined;
  readonly readOnly?: boolean | undefined;
  readonly frozenModes?: FrozenSandboxModes | undefined;
  readonly sharedController?: SandboxController | undefined;
  readonly deferShutdown?: boolean | undefined;
  readonly confirmationQueue?: ConfirmationQueue | undefined;
  readonly createController?: (() => SandboxController) | undefined;
  readonly getEffectiveFilesystemRules?: ((cwd: string, baseRules: readonly FilesystemRule[]) => readonly FilesystemRule[]) | undefined;
}

const isReadOnlySession = (pi: ExtensionAPI, options: SandboxSetupOptions): boolean => {
  if (options.readOnly !== undefined) return options.readOnly;
  if (!options.child || typeof pi.getActiveTools !== "function") return false;
  const tools = pi.getActiveTools();
  return !tools.includes("edit") && !tools.includes("write");
};

export function setupSandbox(
  pi: ExtensionAPI,
  config: ExtensionConfig,
  options: SandboxSetupOptions = {},
): SandboxDiagnostics {
  if (!config.sandbox.enabled) {
    pi.on("session_start", (_event, ctx) => {
      if (ctx.hasUI) {
        ctx.ui.setStatus?.("gear:sandbox", "Sandbox disabled (host Bash)");
        ctx.ui.notify(
          "pi-gear sandbox is disabled. Bash commands run directly on the host.",
          "warning",
        );
      }
    });
    return { status: () => disabledStatus, shutdown: async () => undefined };
  }

  let activeCwd = process.cwd();
  const readOnlyGetter = (): boolean => isReadOnlySession(pi, options);
  const confirmationQueue = options.confirmationQueue ?? new ConfirmationQueue();
  const getEffectiveRules = options.getEffectiveFilesystemRules
    ? (baseRules: readonly FilesystemRule[]) => options.getEffectiveFilesystemRules!(activeCwd, baseRules)
    : undefined;

  const shared = options.sharedController;
  if (options.child && shared !== undefined) {
    const childSession = shared.forChildSession({
      sessionTempDir: options.sessionTempDir,
      getEffectiveFilesystemRules: getEffectiveRules,
      readOnly: readOnlyGetter,
      get cwd() {
        return activeCwd;
      },
    });
    pi.on("session_start", (_event, ctx) => {
      activeCwd = ctx.cwd;
      pi.registerTool(createSandboxBashTool(ctx.cwd, childSession.operations));
    });
    pi.on("user_bash", () => ({ operations: childSession.operations }));
    return { status: () => childSession.status(), controller: shared, shutdown: async () => undefined };
  }

  const createController = options.createController ?? (() => new SandboxController(
    undefined,
    undefined,
    confirmationQueue,
    getEffectiveRules,
    {
      sessionTempDir: options.sessionTempDir,
      readOnly: readOnlyGetter,
      frozenModes: options.frozenModes,
    },
  ));
  const controller = createController();

  pi.on("session_start", async (_event, ctx) => {
    activeCwd = ctx.cwd;
    await controller.start(ctx);
  });
  if (!options.deferShutdown) {
    pi.on("session_shutdown", async () => {
      await controller.shutdown();
    });
  }

  pi.on("user_bash", () => ({ operations: controller.operations }));
  pi.on("session_start", (_event, ctx) => {
    pi.registerTool(createSandboxBashTool(ctx.cwd, controller.operations));
  });

  return {
    status: () => controller.status(),
    controller,
    shutdown: () => controller.shutdown(),
  };
}
