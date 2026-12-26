import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { commandEnvironment, commandShell } from "./environment.ts";

export interface SandboxProcessCallbacks {
  readonly isAvailable: () => boolean;
  readonly unavailableReason: () => string;
  readonly onCleanupFailure: () => void;
  readonly onExecutionPrevented: (command: string, reason: string) => void;
  readonly customConfigFor: () => Promise<SandboxRuntimeConfig>;
  readonly getGeneration?: () => number;
  readonly getSessionTempDir?: () => string | undefined;
  readonly allowSshAuthSock?: () => boolean;
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const executionDidNotRun = (
  callbacks: SandboxProcessCallbacks,
  command: string,
  reason: string,
): Error => {
  try {
    callbacks.onExecutionPrevented(command, reason);
  } catch {
    // Failure reporting must not change the no-execution result.
  }
  return new Error(
    `Sandboxed execution did not run: ${reason}. ` +
    `If they choose, instruct the user to manually run this exact command outside Pi: ${command}`,
  );
};

const killProcessGroup = (pid: number | undefined): boolean => {
  if (pid === undefined) {
    return false;
  }
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    // A group kill can race process exit; the child fallback covers platforms without process groups.
    return false;
  }
};

type SandboxRuntimeLike = Pick<
  typeof SandboxManager,
  "wrapWithSandbox" | "annotateStderrWithSandboxFailures" | "cleanupAfterCommand"
>;

export function createSandboxedBashOperations(
  callbacks: SandboxProcessCallbacks,
  sandbox: SandboxRuntimeLike = SandboxManager,
): BashOperations {
  return {
    async exec(command, cwd, options) {
      if (!callbacks.isAvailable()) {
        throw executionDidNotRun(callbacks, command, `Sandbox unavailable: ${callbacks.unavailableReason()}`);
      }
      if (options.signal?.aborted) {
        throw new Error("Command cancelled");
      }

      let wrappedCommand: string;
      const commandId = randomUUID();
      const startGeneration = callbacks.getGeneration?.();
      const sessionTempDir = callbacks.getSessionTempDir?.();
      const innerCommand = sessionTempDir !== undefined
        ? `export TMPDIR=${shellQuote(sessionTempDir)} XDG_CACHE_HOME=${shellQuote(sessionTempDir)}; ${command}`
        : command;
      try {
        const customConfig = await callbacks.customConfigFor();
        if (options.signal?.aborted) {
          throw new Error("Command cancelled");
        }
        wrappedCommand = await sandbox.wrapWithSandbox(innerCommand, "bash", customConfig, options.signal, {
          commandId,
          commandText: command,
        });
      } catch (error) {
        if (options.signal?.aborted) {
          throw new Error("Command cancelled");
        }
        throw executionDidNotRun(callbacks, command, `Sandbox preparation failed: ${errorMessage(error)}`);
      }
      if (options.signal?.aborted) {
        throw new Error("Command cancelled");
      }
      if (!callbacks.isAvailable() || (startGeneration !== undefined && callbacks.getGeneration?.() !== startGeneration)) {
        throw executionDidNotRun(callbacks, command, `Sandbox unavailable: ${callbacks.unavailableReason()}`);
      }

      return await new Promise<{ exitCode: number | null }>((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let aborted = options.signal?.aborted ?? false;
        let stderr = "";
        const child = spawn(commandShell(), ["-c", wrappedCommand], {
          cwd,
          detached: true,
          env: commandEnvironment(options.env, process.env, {
            sessionTempDir,
            allowSshAuthSock: callbacks.allowSshAuthSock?.(),
          }),
          stdio: ["ignore", "pipe", "pipe"],
        });
        const abort = (): void => {
          aborted = true;
          if (child.pid !== undefined && !killProcessGroup(child.pid)) {
            child.kill("SIGKILL");
          }
        };
        const timeout = options.timeout;
        const timer = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
          ? setTimeout(() => {
              timedOut = true;
              abort();
            }, timeout * 1_000)
          : undefined;
        const finish = (result: { exitCode: number | null } | Error): void => {
          if (settled) {
            return;
          }
          settled = true;
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          options.signal?.removeEventListener("abort", abort);
          const failed = result instanceof Error || result.exitCode !== 0;
          if (failed) {
            const annotation = sandbox.annotateStderrWithSandboxFailures(commandId, stderr);
            if (annotation !== stderr) {
              options.onData(Buffer.from(`\nSandbox violation: ${annotation.slice(stderr.length)}\nNo unsandboxed fallback occurred; the user may manually run the original command outside Pi.\n`));
            }
          }
          try {
            sandbox.cleanupAfterCommand();
          } catch {
            // Command cleanup must not replace its process, timeout, or abort result.
            callbacks.onCleanupFailure();
          }
          if (result instanceof Error) {
            reject(result);
          } else {
            resolve(result);
          }
        };

        options.signal?.addEventListener("abort", abort, { once: true });
        child.stdout.on("data", (data: Buffer) => options.onData(data));
        child.stderr.on("data", (data: Buffer) => { stderr += data; options.onData(data); });
        child.stdout.on("error", () => undefined);
        child.stderr.on("error", () => undefined);
        child.on("error", (error: Error) => {
          if (timedOut) {
            finish(new Error(`Sandbox timed out after ${timeout} seconds`));
          } else if (aborted) {
            finish(new Error("Command cancelled"));
          } else {
            finish(new Error(`Sandbox process failed: ${errorMessage(error)}`));
          }
        });
        child.on("close", (code: number | null) => {
          if (timedOut) {
            finish(new Error(`Sandbox timed out after ${timeout} seconds`));
          } else if (aborted) {
            finish(new Error("Command cancelled"));
          } else {
            finish({ exitCode: code });
          }
        });
        if (aborted) {
          abort();
        }
      });
    },
  };
}
