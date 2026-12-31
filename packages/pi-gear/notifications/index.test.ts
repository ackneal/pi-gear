import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildClickActionArgs,
  buildTerminalNotifierArgs,
  findTerminalNotifier,
  formatProjectLabel,
  isSshSession,
  parseFrontmostBundleId,
  resolveHostFocusTarget,
  sanitizeGroupId,
  sanitizeNotifierText,
  setupNotifications,
} from "./index.ts";

function createFakePi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const pi = {
    on(event: string, handler: (event: any, ctx: any) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as ExtensionAPI;

  async function emit(event: string, payload: unknown, ctx: unknown) {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, ctx);
    }
  }

  return { pi, emit };
}

function makeCtx(overrides: Partial<ExtensionContext> & { sessionId?: string } = {}): ExtensionContext {
  const { sessionId = "sess-abc-123", ...rest } = overrides;
  return {
    cwd: "/Users/dev/my project's repo",
    hasUI: true,
    mode: "tui",
    sessionManager: { getSessionId: () => sessionId },
    ...rest,
  } as unknown as ExtensionContext;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

test("sanitizeNotifierText strips ANSI/control chars, clips surrogates cleanly, and escapes plist prefixes", () => {
  assert.equal(sanitizeNotifierText("\x1b[31m[alert]\x1b[0m line1\nline2", 80), "\\[alert] line1 line2");
  assert.equal(sanitizeNotifierText("(paren)", 80), "\\(paren)");
  assert.equal(sanitizeNotifierText("{brace}", 80), "\\{brace}");
  assert.equal(sanitizeNotifierText('"quoted"', 80), '\\"quoted"');
  assert.equal(sanitizeNotifierText("<tag>", 80), "\\<tag>");
  assert.equal(sanitizeNotifierText("'single'", 80), "\\'single'");
  assert.equal(sanitizeNotifierText("\\rm -rf", 80), "\\\\rm -rf");
  assert.equal(sanitizeNotifierText("-flag", 80), "\\-flag");
  assert.equal(sanitizeNotifierText("plain text", 80), "plain text");
  assert.equal(sanitizeNotifierText("x".repeat(50), 10), "xxxxxxxxx…");
  // Avoid leaving an unpaired UTF-16 high surrogate before the ellipsis.
  assert.equal(sanitizeNotifierText("a🙂b", 3), "a…");
});

test("sanitizeGroupId and formatProjectLabel handle edge cases", () => {
  assert.equal(sanitizeGroupId("abc/123:def"), "pi-gear-abc-123-def");
  assert.match(sanitizeGroupId(""), /^pi-gear-[0-9a-f-]{12}$/);
  assert.equal(sanitizeGroupId("a".repeat(100)), `pi-gear-${"a".repeat(64)}`);

  assert.equal(formatProjectLabel(undefined), "Pi");
  assert.equal(formatProjectLabel("/"), "Pi");
  assert.equal(formatProjectLabel("/Users/dev/pi-gear/"), "Pi · pi-gear");
});

test("isSshSession detects SSH_CONNECTION, SSH_TTY, and SSH_CLIENT", () => {
  assert.equal(isSshSession({}), false);
  assert.equal(isSshSession({ SSH_CONNECTION: "1" }), true);
  assert.equal(isSshSession({ SSH_TTY: "/dev/pts/0" }), true);
  assert.equal(isSshSession({ SSH_CLIENT: "10.0.0.1 1234 22" }), true);
});

test("resolveHostFocusTarget and buildClickActionArgs avoid shell injection and hardcoded VS Code", () => {
  // Pure terminal uses -activate with validated bundle ID (no -execute shell command).
  const ghostty = resolveHostFocusTarget("/Users/dev/repo", { __CFBundleIdentifier: "com.mitchellh.ghostty" });
  assert.deepEqual(buildClickActionArgs(ghostty), ["-activate", "com.mitchellh.ghostty"]);

  // TERM_PROGRAM fallback works when __CFBundleIdentifier is absent.
  const iterm = resolveHostFocusTarget("/Users/dev/repo", { TERM_PROGRAM: "iTerm.app" });
  assert.deepEqual(buildClickActionArgs(iterm), ["-activate", "com.googlecode.iterm2"]);
  assert.equal(resolveHostFocusTarget("/Users/dev/repo", { TERM_PROGRAM: "cursor" }).ideApp, "Cursor");
  assert.equal(resolveHostFocusTarget("/Users/dev/repo", { TERM_PROGRAM: "zed" }).ideApp, "Zed");
  assert.deepEqual(buildClickActionArgs(resolveHostFocusTarget("/Users/dev/repo", { TERM_PROGRAM: "unknown-term" })), []);
  assert.deepEqual(buildClickActionArgs(resolveHostFocusTarget(undefined, {})), []);

  // IDE target with missing cwd or non-absolute cwd falls back to -activate.
  assert.deepEqual(
    buildClickActionArgs({ bundleId: "com.microsoft.VSCode", ideApp: "Visual Studio Code" }),
    ["-activate", "com.microsoft.VSCode"],
  );
  assert.deepEqual(
    buildClickActionArgs({ bundleId: "com.microsoft.VSCode", ideApp: "Visual Studio Code", cwd: "relative/dir" }),
    ["-activate", "com.microsoft.VSCode"],
  );

  // Unallowlisted ideApp is rejected even if passed directly to buildClickActionArgs.
  assert.deepEqual(buildClickActionArgs({ ideApp: "Evil;App", cwd: "/Users/dev/repo" }), []);
  assert.deepEqual(
    buildClickActionArgs({ bundleId: "com.mitchellh.ghostty", ideApp: "Evil;App", cwd: "/Users/dev/repo" }),
    ["-activate", "com.mitchellh.ghostty"],
  );

  // IDE workspace app safely POSIX-quotes cwd and leaves /usr/bin/open unquoted.
  const vscode = resolveHostFocusTarget("/Users/dev/o'reilly $(rm -rf /)", { __CFBundleIdentifier: "com.microsoft.VSCode" });
  assert.deepEqual(buildClickActionArgs(vscode), [
    "-execute",
    "/usr/bin/open -a 'Visual Studio Code' '/Users/dev/o'\\''reilly $(rm -rf /)'",
  ]);

  // Invalid bundle IDs (including leading '-' / '.' flag injection) are rejected.
  for (const bad of ["bad;id", "-execute", "-activate", "..", ".hidden"]) {
    assert.equal(resolveHostFocusTarget("/tmp/repo", { __CFBundleIdentifier: bad }).bundleId, undefined, bad);
    assert.deepEqual(buildClickActionArgs({ bundleId: bad }), [], bad);
  }

  // Control chars in cwd fall back to -activate without building a shell command.
  const newlineCwd = resolveHostFocusTarget("/Users/dev/bad\ncwd", { __CFBundleIdentifier: "com.microsoft.VSCode" });
  assert.deepEqual(buildClickActionArgs(newlineCwd), ["-activate", "com.microsoft.VSCode"]);
});

test("buildTerminalNotifierArgs validates sound, sanitizes unsafe group, handles empty fallbacks, and skips empty subtitle", () => {
  const args = buildTerminalNotifierArgs({
    group: "pi-gear-s1",
    payload: { title: "Command approval", subtitle: "Pi · app", message: "[ -f .env ] && cat .env" },
    target: { bundleId: "com.mitchellh.ghostty" },
    sound: "Glass",
  });
  assert.deepEqual(args, [
    "-group", "pi-gear-s1",
    "-title", "Command approval",
    "-message", "\\[ -f .env ] && cat .env",
    "-subtitle", "Pi · app",
    "-sound", "Glass",
    "-activate", "com.mitchellh.ghostty",
  ]);

  const fallbackArgs = buildTerminalNotifierArgs({
    group: "-execute",
    payload: { title: "\x1b[31m\x1b[0m", subtitle: "   ", message: "  \n " },
    target: {},
    sound: "-execute",
  });
  assert.deepEqual(fallbackArgs, [
    "-group", "pi-gear-execute",
    "-title", "Pi",
    "-message", "Notification",
  ]);

  for (const badSound of ["-execute", "-execute evil", "..", ".hidden"]) {
    const unsafe = buildTerminalNotifierArgs({
      group: "pi-gear-s1",
      payload: { title: "Pi", message: "Done" },
      target: {},
      sound: badSound,
    });
    assert.equal(unsafe.includes("-sound"), false, badSound);
  }
});

test("parseFrontmostBundleId extracts validated CFBundleIdentifier from lsappinfo output", () => {
  assert.equal(
    parseFrontmostBundleId('"CFBundleIdentifier"="com.mitchellh.ghostty"\n'),
    "com.mitchellh.ghostty",
  );
  assert.equal(parseFrontmostBundleId('"CFBundleIdentifier"="-execute"'), undefined);
  assert.equal(parseFrontmostBundleId('"CFBundleIdentifier"="bad;value"'), undefined);
  assert.equal(parseFrontmostBundleId("no bundle id"), undefined);
});

test("findTerminalNotifier locates executable on absolute PATH entries only on darwin", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-notifier-bin-"));
  const nonExecDir = join(root, "non-exec");
  const dirEntryDir = join(root, "dir-entry");
  const binDir = join(root, "bin");
  const binPath = join(binDir, "terminal-notifier");
  try {
    await mkdir(nonExecDir, { recursive: true });
    await writeFile(join(nonExecDir, "terminal-notifier"), "not executable");
    await mkdir(join(dirEntryDir, "terminal-notifier"), { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(binPath, "#!/bin/sh\nexit 0\n");
    await chmod(binPath, 0o755);

    assert.equal(findTerminalNotifier({ platform: "linux", env: { PATH: binDir } }), undefined);
    // Relative PATH entry, non-executable file, and directory named terminal-notifier must be skipped.
    assert.equal(findTerminalNotifier({ platform: "darwin", env: { PATH: `.:${nonExecDir}:${dirEntryDir}:${binDir}` } }), binPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("setupNotifications notifies unfocused agent_settled, forwards sound, suppresses focused window, switches sessions, and swallows errors", async () => {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  let frontmost = "com.apple.Safari";
  let lsappinfoMode: "ok" | "bad-asn" | "bad-output" | "throw" = "ok";
  let failNotifier = false;
  let failedNotifierAttempts = 0;
  const { pi, emit } = createFakePi();

  const service = setupNotifications(pi, {
    platform: "darwin",
    env: { __CFBundleIdentifier: "com.mitchellh.ghostty" },
    config: { sound: "Glass" },
    binaryPath: "/opt/homebrew/bin/terminal-notifier",
    execFile: async (file, args) => {
      calls.push({ file, args });
      if (file === "/usr/bin/lsappinfo") {
        if (lsappinfoMode === "throw") throw new Error("lsappinfo failed");
        if (args[0] === "front") {
          return { stdout: lsappinfoMode === "bad-asn" ? "not-an-asn\n" : "ASN:0x0-0x1234:\n", stderr: "" };
        }
        return {
          stdout: lsappinfoMode === "bad-output" ? "garbage\n" : `"CFBundleIdentifier"="${frontmost}"\n`,
          stderr: "",
        };
      }
      if (failNotifier) {
        failedNotifierAttempts += 1;
        throw new Error("notifier failed");
      }
      return { stdout: "", stderr: "" };
    },
  });

  assert.deepEqual(service.status(), {
    platform: "darwin",
    enabled: true,
    onAgentSettled: true,
    binaryPath: "/opt/homebrew/bin/terminal-notifier",
    sshSession: false,
    available: true,
    hostBundleId: "com.mitchellh.ghostty",
  });

  const ctx = makeCtx({ sessionId: "session-1", cwd: "/Users/dev/pi-gear" });
  // agent_start before any post must not emit -remove.
  await emit("agent_start", {}, ctx);
  await flush();
  assert.equal(calls.length, 0);

  await emit("session_start", { reason: "startup" }, ctx);
  // Empty or whitespace-only sessionId on session_start must keep the existing group.
  await emit("session_start", { reason: "reload" }, makeCtx({ sessionId: "   ", cwd: "/Users/dev/pi-gear" }));

  // Focused window must NOT emit agent_settled notification.
  frontmost = "com.mitchellh.ghostty";
  await emit("agent_settled", { aborted: false }, ctx);
  await flush();
  assert.equal(calls.filter((c) => c.file.endsWith("terminal-notifier")).length, 0);

  // Unfocused window MUST emit agent_settled notification with configured sound.
  frontmost = "com.apple.Safari";
  await emit("agent_settled", { aborted: false }, ctx);
  await flush();
  let notifierCalls = calls.filter((c) => c.file.endsWith("terminal-notifier"));
  assert.equal(notifierCalls.length, 1);
  assert.deepEqual(notifierCalls[0]!.args, [
    "-group", "pi-gear-session-1",
    "-title", "Pi · pi-gear",
    "-message", "Agent finished.",
    "-sound", "Glass",
    "-activate", "com.mitchellh.ghostty",
  ]);

  // Switching to a new sessionId removes the old session banner and updates the group.
  const ctx2 = makeCtx({ sessionId: "session-2", cwd: "/Users/dev/pi-gear" });
  await emit("session_start", { reason: "new" }, ctx2);
  await emit("agent_settled", { aborted: true }, ctx2);
  await flush();
  notifierCalls = calls.filter((c) => c.file.endsWith("terminal-notifier"));
  assert.deepEqual(notifierCalls.at(-2)?.args, ["-remove", "pi-gear-session-1"]);
  assert.deepEqual(notifierCalls.at(-1)?.args, [
    "-group", "pi-gear-session-2",
    "-title", "Pi · pi-gear",
    "-message", "Agent run aborted.",
    "-sound", "Glass",
    "-activate", "com.mitchellh.ghostty",
  ]);

  // lsappinfo failure/invalid ASN/unparseable output fail open without throwing.
  for (const mode of ["bad-asn", "bad-output", "throw"] as const) {
    lsappinfoMode = mode;
    const before = calls.filter((c) => c.file.endsWith("terminal-notifier")).length;
    await emit("agent_settled", { aborted: false }, ctx2);
    await flush();
    assert.equal(calls.filter((c) => c.file.endsWith("terminal-notifier")).length, before + 1, mode);
  }
  lsappinfoMode = "ok";

  // agent_start clears the active banner for the current session.
  await emit("agent_start", {}, ctx2);
  await flush();
  assert.deepEqual(
    calls.filter((c) => c.file.endsWith("terminal-notifier")).at(-1)?.args,
    ["-remove", "pi-gear-session-2"],
  );

  // notifier post/remove errors are swallowed cleanly and both attempts run.
  failNotifier = true;
  const clearErr = service.notifyApproval(ctx2, { title: "Command approval required", message: "git status" });
  await flush();
  clearErr();
  await flush();
  assert.equal(failedNotifierAttempts, 2);
  failNotifier = false;

  // Shutdown marks disposed and skips further deliveries.
  const countBeforeShutdown = calls.filter((c) => c.file.endsWith("terminal-notifier")).length;
  await emit("session_shutdown", {}, ctx2);
  await emit("agent_settled", { aborted: false }, ctx2);
  await flush();
  assert.equal(calls.filter((c) => c.file.endsWith("terminal-notifier")).length, countBeforeShutdown);
});

test("session_shutdown awaits -remove before settling when a banner is active", async () => {
  let removeFinished = false;
  const calls: string[][] = [];
  const { pi, emit } = createFakePi();
  const service = setupNotifications(pi, {
    platform: "darwin",
    binaryPath: "/opt/homebrew/bin/terminal-notifier",
    env: { __CFBundleIdentifier: "com.mitchellh.ghostty" },
    sessionId: "s-shutdown",
    execFile: async (_file, args) => {
      calls.push([...args]);
      if (args[0] === "-remove") {
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        removeFinished = true;
      }
      return { stdout: "", stderr: "" };
    },
  });

  const ctx = makeCtx({ sessionId: "s-shutdown" });
  service.notifyApproval(ctx, { title: "Approval", message: "git push" });
  await flush();
  assert.equal(removeFinished, false);

  await emit("session_shutdown", {}, ctx);
  assert.equal(removeFinished, true);
  assert.deepEqual(calls.at(-1), ["-remove", "pi-gear-s-shutdown"]);
});

test("agent_settled returns without blocking on lsappinfo, captures cwd synchronously, and is cancelled by session_shutdown", async () => {
  let markFocusStarted!: () => void;
  const focusStarted = new Promise<void>((resolve) => { markFocusStarted = resolve; });
  let releaseFocus!: () => void;
  let invalidated = false;
  const notifierCalls: string[][] = [];
  const { pi, emit } = createFakePi();

  setupNotifications(pi, {
    platform: "darwin",
    binaryPath: "/opt/homebrew/bin/terminal-notifier",
    env: { __CFBundleIdentifier: "com.mitchellh.ghostty" },
    sessionId: "s-abort-shutdown",
    execFile: async (file, args) => {
      if (file === "/usr/bin/lsappinfo" && args[0] === "front") {
        markFocusStarted();
        await new Promise<void>((resolve) => { releaseFocus = resolve; });
        return { stdout: "ASN:0x0-0x1:\n", stderr: "" };
      }
      if (file === "/usr/bin/lsappinfo") {
        return { stdout: '"CFBundleIdentifier"="com.apple.Safari"\n', stderr: "" };
      }
      notifierCalls.push([...args]);
      return { stdout: "", stderr: "" };
    },
  });

  const ctx = {
    get cwd() {
      if (invalidated) throw new Error("session invalidated");
      return "/Users/dev/pi-gear";
    },
    hasUI: true,
    mode: "tui",
    sessionManager: { getSessionId: () => "s-abort-shutdown" },
  } as unknown as ExtensionContext;

  // agent_settled must settle immediately while lsappinfo is still blocked.
  await emit("agent_settled", { aborted: true }, ctx);
  await focusStarted;
  // Simulate Pi invalidating the context and firing session_shutdown right after abort().
  invalidated = true;
  await emit("session_shutdown", {}, ctx);
  releaseFocus();
  await flush();
  assert.equal(notifierCalls.length, 0);
});

test("setupNotifications skips agent_settled superseded while focus check is pending", async () => {
  let markFocusStarted!: () => void;
  const focusStarted = new Promise<void>((resolve) => { markFocusStarted = resolve; });
  let releaseFocus!: () => void;
  const calls: string[][] = [];
  const { pi, emit } = createFakePi();
  setupNotifications(pi, {
    platform: "darwin",
    binaryPath: "/opt/homebrew/bin/terminal-notifier",
    env: { __CFBundleIdentifier: "com.mitchellh.ghostty" },
    execFile: async (file, args) => {
      if (file === "/usr/bin/lsappinfo" && args[0] === "front") {
        markFocusStarted();
        await new Promise<void>((resolve) => { releaseFocus = resolve; });
        return { stdout: "ASN:0x0-0x1:\n", stderr: "" };
      }
      if (file === "/usr/bin/lsappinfo") {
        return { stdout: '"CFBundleIdentifier"="com.apple.Safari"\n', stderr: "" };
      }
      calls.push([...args]);
      return { stdout: "", stderr: "" };
    },
  });

  const ctx = makeCtx({ sessionId: "s-pending" });
  await emit("agent_settled", { aborted: false }, ctx);
  await focusStarted;
  await emit("agent_start", {}, ctx);
  releaseFocus();
  await flush();
  assert.equal(calls.length, 0);
});

test("setupNotifications silently skips when terminal-notifier is missing, in SSH, non-darwin, non-tui, or disabled", async () => {
  const cases = [
    { name: "missing binary", opts: { platform: "darwin" as const, binaryPath: null, env: {} }, ctx: makeCtx() },
    { name: "SSH_CONNECTION", opts: { platform: "darwin" as const, binaryPath: "/opt/homebrew/bin/terminal-notifier", env: { SSH_CONNECTION: "1" } }, ctx: makeCtx() },
    { name: "SSH_TTY", opts: { platform: "darwin" as const, binaryPath: "/opt/homebrew/bin/terminal-notifier", env: { SSH_TTY: "/dev/pts/1" } }, ctx: makeCtx() },
    { name: "SSH_CLIENT", opts: { platform: "darwin" as const, binaryPath: "/opt/homebrew/bin/terminal-notifier", env: { SSH_CLIENT: "1.2.3.4 1 22" } }, ctx: makeCtx() },
    { name: "linux host", opts: { platform: "linux" as const, binaryPath: "/opt/homebrew/bin/terminal-notifier", env: {} }, ctx: makeCtx() },
    { name: "rpc mode", opts: { platform: "darwin" as const, binaryPath: "/opt/homebrew/bin/terminal-notifier", env: {} }, ctx: makeCtx({ mode: "rpc" }) },
    { name: "no UI", opts: { platform: "darwin" as const, binaryPath: "/opt/homebrew/bin/terminal-notifier", env: {} }, ctx: makeCtx({ hasUI: false }) },
    { name: "disabled config", opts: { platform: "darwin" as const, binaryPath: "/opt/homebrew/bin/terminal-notifier", config: { enabled: false }, env: {} }, ctx: makeCtx() },
  ];

  for (const row of cases) {
    let execCount = 0;
    const { pi, emit } = createFakePi();
    const service = setupNotifications(pi, {
      ...row.opts,
      execFile: async () => {
        execCount += 1;
        return { stdout: "", stderr: "" };
      },
    });
    const clear = service.notifyApproval(row.ctx, { title: "Approval", message: "ls" });
    await emit("agent_settled", { aborted: false }, row.ctx);
    clear();
    await flush();
    assert.equal(execCount, 0, `${row.name} must never spawn terminal-notifier or osascript`);
  }
});

test("setupNotifications skips queued approval post if cleared before execution starts", async () => {
  const events: string[] = [];
  let markStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  let releaseFirst!: () => void;
  const { pi } = createFakePi();
  const service = setupNotifications(pi, {
    platform: "darwin",
    binaryPath: "/opt/homebrew/bin/terminal-notifier",
    env: { __CFBundleIdentifier: "com.mitchellh.ghostty" },
    execFile: async (_file, args) => {
      events.push(args[0] === "-remove" ? "remove" : `post:${args[3]}`);
      if (events.length === 1) {
        markStarted();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return { stdout: "", stderr: "" };
    },
  });

  const ctx = makeCtx({ sessionId: "race-1" });
  const clearFirst = service.notifyApproval(ctx, { title: "First", message: "one" });
  await firstStarted;
  const clearSecond = service.notifyApproval(ctx, { title: "Second", message: "two" });
  clearSecond();
  clearFirst();
  releaseFirst();
  await flush();

  assert.deepEqual(events, ["post:First", "remove"]);
});

test("setupNotifications respects notifications.onAgentSettled: false while keeping approval alerts enabled", async () => {
  const calls: string[][] = [];
  const { pi, emit } = createFakePi();
  const service = setupNotifications(pi, {
    platform: "darwin",
    binaryPath: "/opt/homebrew/bin/terminal-notifier",
    config: { onAgentSettled: false },
    env: { __CFBundleIdentifier: "com.mitchellh.ghostty" },
    execFile: async (_file, args) => {
      calls.push([...args]);
      return { stdout: "", stderr: "" };
    },
  });

  const ctx = makeCtx({ sessionId: "s-no-settled" });
  await emit("agent_settled", { aborted: false }, ctx);
  await flush();
  assert.equal(calls.length, 0);

  service.notifyApproval(ctx, { title: "Approval", message: "pwd" });
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], "-group");
});

test("setupNotifications notifies agent_settled when hostBundleId is unknown", async () => {
  const calls: string[][] = [];
  const { pi, emit } = createFakePi();
  const service = setupNotifications(pi, {
    platform: "darwin",
    binaryPath: "/opt/homebrew/bin/terminal-notifier",
    env: {},
    execFile: async (_file, args) => {
      calls.push([...args]);
      return { stdout: "", stderr: "" };
    },
  });

  assert.equal(service.status().hostBundleId, undefined);
  await emit("agent_settled", { aborted: false }, makeCtx({ sessionId: "s-unknown-host" }));
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.includes("-activate"), false);
  assert.equal(calls[0]!.includes("-execute"), false);
});
