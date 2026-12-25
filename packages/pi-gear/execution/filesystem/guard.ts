import {
  isToolCallEventType,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { FilesystemOperation } from "../policy/filesystem.ts";
import type { FilesystemRule } from "../../config/index.ts";
import { ConfirmationQueue } from "../confirmation-queue.ts";
import { FilesystemAccess, type FilesystemAccessOptions } from "./access.ts";

type GuardedTool = "read" | "edit" | "write";

const filesystemOperations = {
  read: "read",
  edit: "write",
  write: "write",
} as const satisfies Record<GuardedTool, FilesystemOperation>;

type GuardedToolEvent = ToolCallEvent & {
  toolName: GuardedTool;
  input: { path?: string };
};

const block = (operation: string, path: string, reason: string, ctx: ExtensionContext) => {
  if (ctx.hasUI) ctx.ui.notify(`Blocked ${operation} on ${path}`, "warning");
  return { block: true as const, reason };
};

export interface FilesystemAccessService {
  forWorkspace(cwd: string): FilesystemAccess;
  getEffectiveRules(cwd: string, baseRules?: readonly FilesystemRule[]): readonly FilesystemRule[];
}

export function setupFilesystemGuard(
  pi: ExtensionAPI,
  options: FilesystemAccessOptions = {},
): FilesystemAccessService {
  const workspaces = new Map<string, FilesystemAccess>();
  const confirmationQueue = options.confirmationQueue ?? new ConfirmationQueue();
  const accessOptions = { ...options, confirmationQueue };
  const forWorkspace = (cwd: string): FilesystemAccess => {
    let access = workspaces.get(cwd);
    if (access === undefined) {
      access = new FilesystemAccess(cwd, accessOptions);
      workspaces.set(cwd, access);
    }
    return access;
  };

  pi.on("tool_call", async (event, ctx) => {
    if (!Object.hasOwn(filesystemOperations, event.toolName)) {
      if (isToolCallEventType("bash", event)) return;
      return;
    }

    const guarded = event as GuardedToolEvent;
    const path = guarded.input.path ?? ".";
    const nested = event.parentToolCallId !== undefined;
    const operations: readonly FilesystemOperation[] = guarded.toolName === "edit"
      ? ["read", "write"]
      : [filesystemOperations[guarded.toolName]];
    try {
      const access = forWorkspace(ctx.cwd);
      for (const operation of operations) {
        const authorization = await access.request(
          path,
          operation,
          guarded.toolName,
          ctx,
          undefined,
          nested ? { allowPrompt: false } : undefined,
        );
        guarded.input.path = authorization.path;
        if (authorization.decision === "deny") {
          return block(guarded.toolName, authorization.path, "Access is not permitted.", ctx);
        }
        if (authorization.decision === "ask") {
          return block(
            guarded.toolName,
            authorization.path,
            nested
              ? "Nested tool calls cannot prompt for outside-workspace access; use a direct tool call or approve the resource first."
              : "Outside-workspace access was denied.",
            ctx,
          );
        }
      }
    } catch {
      return block(guarded.toolName, path, "File access policy is unavailable.", ctx);
    }
  });

  const clear = (): void => {
    confirmationQueue.reset();
    for (const access of workspaces.values()) access.clear();
    workspaces.clear();
  };
  pi.on("session_start", clear);
  pi.on("session_shutdown", clear);

  const getEffectiveRules = (cwd: string, baseRules?: readonly FilesystemRule[]): readonly FilesystemRule[] =>
    forWorkspace(cwd).getEffectiveRules(baseRules);

  return { forWorkspace, getEffectiveRules };
}
