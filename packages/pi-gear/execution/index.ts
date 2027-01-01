import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extractFrozenSandboxModes, type ExtensionConfig, type FrozenSandboxModes } from "../config/index.ts";
import { setupFilesystemGuard, type FilesystemAccessService } from "./filesystem/guard.ts";
import { setupOutputProjection } from "./output-projection.ts";
import { setupRequestCommand } from "./request-command.ts";
import { normalizeTempAlias } from "./sandbox/config.ts";
import type { SandboxController } from "./sandbox/controller.ts";
import { setupSandbox, type SandboxDiagnostics } from "./sandbox/index.ts";
import { setupFileToolUi } from "../ui/tools/index.ts";
import { ConfirmationQueue } from "./confirmation-queue.ts";
import type { NotificationService } from "../notifications/index.ts";

export interface ExecutionServices {
  sandbox: SandboxDiagnostics;
  filesystem: FilesystemAccessService;
  frozenModes: FrozenSandboxModes;
  shutdown(): Promise<void>;
}

export interface ExecutionOptions {
  readonly child?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly sharedController?: SandboxController | undefined;
  readonly frozenModes?: FrozenSandboxModes | undefined;
  readonly deferShutdown?: boolean | undefined;
  readonly notifier?: NotificationService | undefined;
}

const withFrozenModes = (config: ExtensionConfig, frozenModes: FrozenSandboxModes): ExtensionConfig => ({
  ...config,
  sandbox: {
    ...config.sandbox,
    enabled: frozenModes.enabled,
    network: {
      ...config.sandbox.network,
      mode: frozenModes.networkMode,
      strictAllowlist: frozenModes.networkMode === "strict",
    },
  },
  filesystem: {
    ...config.filesystem,
    externalRead: frozenModes.externalRead,
    externalWrite: frozenModes.externalWrite,
  },
});

export function setupExecution(pi: ExtensionAPI, config: ExtensionConfig, options: ExecutionOptions = {}): ExecutionServices {
  const confirmationQueue = new ConfirmationQueue();
  const approvalTimeoutMs = (config.approvals?.timeoutSeconds ?? 0) * 1000;
  const frozenModes = options.frozenModes ?? extractFrozenSandboxModes(config);
  const effectiveConfig = withFrozenModes(config, frozenModes);
  let sessionTempDir: string | undefined;
  try {
    sessionTempDir = normalizeTempAlias(realpathSync(mkdtempSync(join(tmpdir(), "pi-gear-scratch-"))));
  } catch {
    sessionTempDir = undefined;
  }

  const filesystem = setupFilesystemGuard(pi, {
    confirmationQueue,
    sessionTempDir,
    frozenModes,
    approvalTimeoutMs,
    notifier: options.notifier,
  });
  const sandbox = setupSandbox(pi, effectiveConfig, {
    child: options.child,
    readOnly: options.readOnly,
    sharedController: options.sharedController,
    deferShutdown: options.deferShutdown,
    frozenModes,
    sessionTempDir,
    getEffectiveFilesystemRules: (cwd, baseRules) => filesystem.getEffectiveRules(cwd, baseRules),
  });
  if (!options.child && effectiveConfig.sandbox.enabled) {
    setupRequestCommand(pi, {
      confirmationQueue,
      approvalTimeoutMs,
      notifier: options.notifier,
    });
  }
  setupOutputProjection(pi, { filesystem });
  setupFileToolUi(pi);

  const cleanupTempDir = (): void => {
    if (sessionTempDir !== undefined) {
      try {
        rmSync(sessionTempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of owned session scratch directory.
      }
    }
  };

  if (!options.deferShutdown) {
    pi.on("session_shutdown", cleanupTempDir);
  }

  return {
    sandbox,
    filesystem,
    frozenModes,
    shutdown: async () => {
      await sandbox.shutdown();
      cleanupTempDir();
    },
  };
}
