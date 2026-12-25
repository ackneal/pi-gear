import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionConfig } from "../config/index.ts";
import { setupFilesystemGuard, type FilesystemAccessService } from "./filesystem/guard.ts";
import { setupRequestCommand } from "./request-command.ts";
import { setupSandbox, type SandboxDiagnostics } from "./sandbox/index.ts";
import { setupFileToolUi } from "../ui/tools/index.ts";
import { ConfirmationQueue } from "./confirmation-queue.ts";

export interface ExecutionServices {
  sandbox: SandboxDiagnostics;
  filesystem: FilesystemAccessService;
}

export interface ExecutionOptions {
  readonly child?: boolean;
}

export function setupExecution(pi: ExtensionAPI, config: ExtensionConfig, options: ExecutionOptions = {}): ExecutionServices {
  const confirmationQueue = new ConfirmationQueue();
  let sessionTempDir: string | undefined;
  try {
    sessionTempDir = mkdtempSync(join(tmpdir(), "pi-gear-scratch-"));
  } catch {
    sessionTempDir = undefined;
  }

  const filesystem = setupFilesystemGuard(pi, { confirmationQueue, sessionTempDir });
  const sandbox = setupSandbox(pi, config, {
    child: options.child,
    sessionTempDir,
    confirmationQueue,
    getEffectiveFilesystemRules: (cwd, baseRules) => filesystem.getEffectiveRules(cwd, baseRules),
  });
  if (!options.child && config.sandbox.enabled) {
    setupRequestCommand(pi, { confirmationQueue });
  }
  setupFileToolUi(pi);

  pi.on("session_shutdown", () => {
    if (sessionTempDir !== undefined) {
      try {
        rmSync(sessionTempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of owned session scratch directory.
      }
    }
  });

  return { sandbox, filesystem };
}
