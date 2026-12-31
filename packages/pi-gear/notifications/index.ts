import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { SOUND_NAME_PATTERN, type NotificationConfig } from "../config/index.ts";

const execFileAsync = promisify(execFile);

const MAX_TITLE_CHARS = 80;
const MAX_MESSAGE_CHARS = 240;
const SHUTDOWN_REMOVE_TIMEOUT_MS = 2_000;
const GROUP_ID_PREFIX = "pi-gear-";
const GROUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ASN_PATTERN = /^ASN:0x[0-9a-fA-F]+-0x[0-9a-fA-F]+:?$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const PLIST_SPECIAL_START_RE = /^[[({"'<\\-]/;
const HOMEBREW_BIN_CANDIDATES = [
  "/opt/homebrew/bin/terminal-notifier",
  "/usr/local/bin/terminal-notifier",
] as const;

const IDE_WORKSPACE_APPS: Readonly<Record<string, string>> = {
  "com.microsoft.VSCode": "Visual Studio Code",
  "com.microsoft.VSCodeInsiders": "Visual Studio Code - Insiders",
  "com.todesktop.230313mzl4w4u92": "Cursor",
  "dev.zed.Zed": "Zed",
};
const ALLOWED_IDE_APPS = new Set(Object.values(IDE_WORKSPACE_APPS));

const TERM_PROGRAM_BUNDLE_IDS: Readonly<Record<string, string>> = {
  Apple_Terminal: "com.apple.Terminal",
  "iTerm.app": "com.googlecode.iterm2",
  ghostty: "com.mitchellh.ghostty",
  WezTerm: "com.github.wez.wezterm",
  kitty: "net.kovidgoyal.kitty",
  WarpTerminal: "dev.warp.Warp-Stable",
  vscode: "com.microsoft.VSCode",
  cursor: "com.todesktop.230313mzl4w4u92",
  zed: "dev.zed.Zed",
};

export interface NotificationEnv {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

export interface HostFocusTarget {
  readonly bundleId?: string | undefined;
  readonly ideApp?: string | undefined;
  readonly cwd?: string | undefined;
}

export interface NotificationPayload {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly message: string;
  readonly cwd?: string | undefined;
}

export interface NotificationStatus {
  readonly platform: NodeJS.Platform;
  readonly enabled: boolean;
  readonly onAgentSettled: boolean;
  readonly binaryPath?: string | undefined;
  readonly sshSession: boolean;
  readonly available: boolean;
  readonly hostBundleId?: string | undefined;
}

export interface NotificationService {
  status(): NotificationStatus;
  notifyApproval(
    ctx: Pick<ExtensionContext, "cwd" | "mode" | "hasUI">,
    payload: { readonly title: string; readonly message: string },
  ): () => void;
}

type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options?: { readonly timeout?: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
}

export function resolveHostBundleId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const rawBundleId = env.__CFBundleIdentifier?.trim();
  if (rawBundleId && BUNDLE_ID_PATTERN.test(rawBundleId)) {
    return rawBundleId;
  }
  const termProgram = env.TERM_PROGRAM?.trim();
  if (termProgram && Object.hasOwn(TERM_PROGRAM_BUNDLE_IDS, termProgram)) {
    return TERM_PROGRAM_BUNDLE_IDS[termProgram];
  }
  return undefined;
}

export function resolveHostFocusTarget(
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
): HostFocusTarget {
  const bundleId = resolveHostBundleId(env);
  const ideApp = bundleId && Object.hasOwn(IDE_WORKSPACE_APPS, bundleId)
    ? IDE_WORKSPACE_APPS[bundleId]
    : undefined;
  const safeCwd = cwd && !CONTROL_CHAR_RE.test(cwd) ? resolve(cwd) : undefined;
  return {
    ...(bundleId === undefined ? {} : { bundleId }),
    ...(ideApp === undefined ? {} : { ideApp }),
    ...(safeCwd === undefined ? {} : { cwd: safeCwd }),
  };
}

export function sanitizeNotifierText(text: string, maxChars: number): string {
  const stripped = stripTerminalSequences(text)
    .replace(/\r\n?/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const clipped = stripped.length > maxChars
    ? `${stripped.slice(0, Math.max(0, maxChars - 1)).replace(/[\uD800-\uDBFF]$/, "")}…`
    : stripped;
  return PLIST_SPECIAL_START_RE.test(clipped) ? `\\${clipped}` : clipped;
}

export function sanitizeGroupId(rawSessionId?: string): string {
  const cleaned = (rawSessionId ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${GROUP_ID_PREFIX}${cleaned || randomUUID().slice(0, 12)}`;
}

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildClickActionArgs(target: HostFocusTarget): string[] {
  const ideApp = target.bundleId && Object.hasOwn(IDE_WORKSPACE_APPS, target.bundleId)
    ? IDE_WORKSPACE_APPS[target.bundleId]
    : (target.ideApp && ALLOWED_IDE_APPS.has(target.ideApp) ? target.ideApp : undefined);
  if (ideApp && target.cwd && isAbsolute(target.cwd) && !CONTROL_CHAR_RE.test(target.cwd)) {
    const command = ["/usr/bin/open", "-a", shellQuotePosix(ideApp), shellQuotePosix(target.cwd)].join(" ");
    return ["-execute", command];
  }
  if (target.bundleId && BUNDLE_ID_PATTERN.test(target.bundleId)) {
    return ["-activate", target.bundleId];
  }
  return [];
}

export function buildTerminalNotifierArgs(options: {
  readonly group: string;
  readonly payload: NotificationPayload;
  readonly target: HostFocusTarget;
  readonly sound?: string | undefined;
}): string[] {
  const safeGroup = GROUP_ID_PATTERN.test(options.group) ? options.group : sanitizeGroupId(options.group);
  const args = [
    "-group", safeGroup,
    "-title", sanitizeNotifierText(options.payload.title, MAX_TITLE_CHARS) || "Pi",
    "-message", sanitizeNotifierText(options.payload.message, MAX_MESSAGE_CHARS) || "Notification",
  ];
  if (options.payload.subtitle) {
    const subtitle = sanitizeNotifierText(options.payload.subtitle, MAX_TITLE_CHARS);
    if (subtitle) args.push("-subtitle", subtitle);
  }
  if (options.sound && SOUND_NAME_PATTERN.test(options.sound)) {
    args.push("-sound", options.sound);
  }
  args.push(...buildClickActionArgs(options.target));
  return args;
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findTerminalNotifier(
  options: NotificationEnv = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return undefined;

  const env = options.env ?? process.env;
  const pathDirs = (env.PATH ?? "").split(delimiter).filter((dir) => dir.length > 0 && isAbsolute(dir));
  for (const dir of pathDirs) {
    const candidate = join(dir, "terminal-notifier");
    if (isExecutableFile(candidate)) return candidate;
  }
  for (const candidate of HOMEBREW_BIN_CANDIDATES) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

export function parseFrontmostBundleId(lsappinfoInfoOutput: string): string | undefined {
  const match = /"CFBundleIdentifier"\s*=\s*"([^"]+)"/.exec(lsappinfoInfoOutput);
  const bundleId = match?.[1]?.trim();
  return bundleId && BUNDLE_ID_PATTERN.test(bundleId) ? bundleId : undefined;
}

async function detectFrontmostBundleId(run: ExecFileRunner): Promise<string | undefined> {
  try {
    const front = await run("/usr/bin/lsappinfo", ["front"], { timeout: 2_000 });
    const asn = front.stdout.trim();
    if (!ASN_PATTERN.test(asn)) return undefined;
    const info = await run("/usr/bin/lsappinfo", ["info", "-only", "bundleid", asn], { timeout: 2_000 });
    return parseFrontmostBundleId(info.stdout);
  } catch {
    return undefined;
  }
}

export function formatProjectLabel(cwd: string | undefined): string {
  if (!cwd) return "Pi";
  const name = basename(cwd.replace(/[\\/]+$/, ""));
  return name ? `Pi · ${name}` : "Pi";
}

export interface SetupNotificationsOptions extends NotificationEnv {
  readonly config?: NotificationConfig | undefined;
  readonly binaryPath?: string | null | undefined;
  readonly execFile?: ExecFileRunner | undefined;
  readonly sessionId?: string | undefined;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options?: { readonly timeout?: number },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const pending = execFileAsync(file, [...args], { timeout: options?.timeout ?? 5_000 });
  pending.child.stdin?.end();
  return pending;
}

async function awaitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function setupNotifications(
  pi: ExtensionAPI,
  options: SetupNotificationsOptions = {},
): NotificationService {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const enabled = options.config?.enabled ?? true;
  const onAgentSettled = options.config?.onAgentSettled ?? true;
  const sound = options.config?.sound;
  const sshSession = isSshSession(env);
  const binaryPath = options.binaryPath === undefined
    ? findTerminalNotifier({ platform, env })
    : (options.binaryPath ?? undefined);
  const run = options.execFile ?? defaultExecFile;
  const hostBundleId = resolveHostBundleId(env);

  let group = sanitizeGroupId(options.sessionId);
  let generation = 0;
  let hasPosted = false;
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();

  const canDeliver = (ctx: Pick<ExtensionContext, "mode" | "hasUI">): boolean =>
    !disposed
    && platform === "darwin"
    && enabled
    && !sshSession
    && binaryPath !== undefined
    && ctx.hasUI
    && ctx.mode === "tui";

  const enqueuePost = (
    targetGroup: string,
    payload: NotificationPayload,
    postGeneration: number,
  ): void => {
    if (!binaryPath) return;
    const args = buildTerminalNotifierArgs({
      group: targetGroup,
      payload,
      target: resolveHostFocusTarget(payload.cwd, env),
      sound,
    });
    hasPosted = true;
    queue = queue.then(async () => {
      if (disposed || generation !== postGeneration) return;
      try {
        await run(binaryPath, args, { timeout: 5_000 });
      } catch {
        // Desktop notifications are best-effort and must never break agent execution or approvals.
      }
    });
  };

  const enqueueRemove = (targetGroup: string, timeoutMs = 5_000): void => {
    if (!binaryPath) return;
    queue = queue.then(async () => {
      try {
        await run(binaryPath, ["-remove", targetGroup], { timeout: timeoutMs });
      } catch {
        // Best-effort cleanup of stale notifications.
      }
    });
  };

  const clear = (removeTimeoutMs?: number): void => {
    generation += 1;
    if (hasPosted) {
      hasPosted = false;
      enqueueRemove(group, removeTimeoutMs);
    }
  };

  const isHostWindowFocused = async (): Promise<boolean> => {
    if (platform !== "darwin" || !hostBundleId) return false;
    const frontmost = await detectFrontmostBundleId(run);
    if (!frontmost) return false;
    return frontmost.toLowerCase() === hostBundleId.toLowerCase();
  };

  pi.on("session_start", (_event, ctx) => {
    disposed = false;
    const sessionId = typeof ctx.sessionManager?.getSessionId === "function"
      ? ctx.sessionManager.getSessionId()?.trim()
      : undefined;
    if (!sessionId) return;
    const nextGroup = sanitizeGroupId(sessionId);
    if (nextGroup !== group) {
      clear();
      group = nextGroup;
    }
  });

  pi.on("agent_start", () => {
    clear();
  });

  pi.on("agent_settled", (event, ctx) => {
    if (!onAgentSettled || !canDeliver(ctx)) return;
    // Capture ctx.cwd synchronously before returning; Pi's ExtensionContext getter throws once a session invalidates.
    const cwd = ctx.cwd;
    const settledGeneration = generation;
    const settledGroup = group;
    // Detach focus lookup so Pi settlement never blocks on lsappinfo and shutdown/switch can cancel aborted alerts.
    void (async () => {
      if (await isHostWindowFocused()) return;
      if (disposed || generation !== settledGeneration) return;
      enqueuePost(
        settledGroup,
        {
          title: formatProjectLabel(cwd),
          message: event.aborted ? "Agent run aborted." : "Agent finished.",
          cwd,
        },
        settledGeneration,
      );
    })();
  });

  pi.on("session_shutdown", async () => {
    disposed = true;
    clear(SHUTDOWN_REMOVE_TIMEOUT_MS);
    await awaitWithTimeout(queue, SHUTDOWN_REMOVE_TIMEOUT_MS);
  });

  return {
    status: () => ({
      platform,
      enabled,
      onAgentSettled,
      ...(binaryPath === undefined ? {} : { binaryPath }),
      sshSession,
      available: platform === "darwin" && enabled && !sshSession && binaryPath !== undefined,
      ...(hostBundleId === undefined ? {} : { hostBundleId }),
    }),
    notifyApproval(ctx, payload) {
      if (!canDeliver(ctx)) return () => {};
      const approvalGeneration = ++generation;
      const approvalGroup = group;
      enqueuePost(
        approvalGroup,
        {
          title: payload.title,
          subtitle: formatProjectLabel(ctx.cwd),
          message: payload.message,
          cwd: ctx.cwd,
        },
        approvalGeneration,
      );
      let cleared = false;
      return () => {
        if (cleared) return;
        cleared = true;
        if (generation === approvalGeneration) {
          clear();
        }
      };
    },
  };
}
