import {
  isToolCallEventType,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolCallEvent,
  type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import type { FilesystemOperation } from "../policy/filesystem.ts";
import type { FilesystemRule } from "../../config/index.ts";
import { ConfirmationQueue } from "../confirmation-queue.ts";
import {
  FilesystemAccess,
  formatUnapprovedAskReason,
  type FilesystemAccessOptions,
} from "./access.ts";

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

const SPILL_SOURCE_TOOLS = new Set([
  "bash",
  "powershell",
  "codemode",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

const CODEMODE_SAVED_IMAGE_LINE_RE =
  /^\[Image saved to (\/.+\/pi-codemode-[0-9a-f]{16}\.(?:png|jpg|gif|webp)) \(image\/(?:png|jpeg|gif|webp), [^)]+\)\]$/;

export function extractNativeOutputPaths(
  event: Pick<ToolResultEvent, "toolName" | "details" | "structuredContent" | "content">,
): readonly string[] {
  if (!SPILL_SOURCE_TOOLS.has(event.toolName) && !event.toolName.startsWith("mcp__")) {
    return [];
  }

  const paths = new Set<string>();
  const details = event.details && typeof event.details === "object"
    ? (event.details as { fullOutputPath?: unknown })
    : undefined;
  if (typeof details?.fullOutputPath === "string" && details.fullOutputPath.length > 0) {
    paths.add(details.fullOutputPath);
  }

  // Only Pi's native shell tools emit Pi-authored structuredContent.full_output_path;
  // mcp__* structuredContent comes from remote MCP servers and must not be trusted.
  if (event.toolName === "bash" || event.toolName === "powershell") {
    const structured = event.structuredContent && typeof event.structuredContent === "object" && !Array.isArray(event.structuredContent)
      ? (event.structuredContent as { full_output_path?: unknown })
      : undefined;
    if (typeof structured?.full_output_path === "string" && structured.full_output_path.length > 0) {
      paths.add(structured.full_output_path);
    }
  }

  // Pi's saveImages + joinAdjacentText always places its generated image label as the
  // final line of the text part immediately preceding the corresponding image block.
  if (event.toolName === "codemode" && Array.isArray(event.content)) {
    for (let i = 0; i + 1 < event.content.length; i++) {
      const part = event.content[i];
      const next = event.content[i + 1];
      if (part?.type !== "text" || typeof part.text !== "string" || next?.type !== "image") continue;
      const lastLine = part.text.trimEnd().split("\n").at(-1)?.trim() ?? "";
      const match = CODEMODE_SAVED_IMAGE_LINE_RE.exec(lastLine);
      if (match?.[1]) paths.add(match[1]);
    }
  }

  return [...paths];
}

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
    try {
      const access = forWorkspace(ctx.cwd);
      if (guarded.toolName === "edit") {
        const readCheck = await access.authorize(path, "read");
        if (readCheck.decision === "deny") {
          return block(guarded.toolName, readCheck.path, "Access is not permitted.", ctx);
        }
      }

      const operation = filesystemOperations[guarded.toolName];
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
          formatUnapprovedAskReason({ nested, hasUI: ctx.hasUI }),
          ctx,
        );
      }
      if (guarded.toolName === "edit") {
        const postReadCheck = await access.authorize(authorization.path, "read");
        if (postReadCheck.decision !== "allow") {
          return block(guarded.toolName, postReadCheck.path, "Access is not permitted.", ctx);
        }
      }
    } catch {
      return block(guarded.toolName, path, "File access policy is unavailable.", ctx);
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    const paths = extractNativeOutputPaths(event);
    if (paths.length === 0) return;
    try {
      const access = forWorkspace(ctx.cwd);
      for (const outputPath of paths) {
        await access.registerSessionOutputFile(outputPath);
      }
    } catch {
      // Never break tool results if spill registration fails; access simply stays fail-closed.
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
