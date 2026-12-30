import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { link, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { evaluateFilesystemDetailed } from "../policy/filesystem.ts";
import {
  extractNativeOutputPaths,
  setupFilesystemGuard as setupFilesystemGuardImpl,
} from "./guard.ts";

const testConfig = {
  version: 1,
  filesystem: { rules: [{ path: "~/.ssh", access: "deny" as const }] },
  sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
} as const;

const setupFilesystemGuard = (
  pi: ExtensionAPI,
  options: Parameters<typeof setupFilesystemGuardImpl>[1] = {},
): void => { setupFilesystemGuardImpl(pi, { ...options, loadConfig: async () => testConfig }); };

type ToolCall = { type: "tool_call"; toolName: string; toolCallId: string; input: Record<string, unknown> };

test("filesystem state survives before-switch and clears at session boundaries", () => {
  const handlers: Record<string, () => void> = {};
  const pi = {
    on: (event: string, listener: () => void) => { handlers[event] = listener; },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  const service = setupFilesystemGuardImpl(pi, { loadConfig: async () => testConfig });

  const original = service.forWorkspace("/workspace");
  assert.equal(handlers.session_before_switch, undefined);
  assert.equal(service.forWorkspace("/workspace"), original);

  handlers.session_start?.();
  const started = service.forWorkspace("/workspace");
  assert.notEqual(started, original);
  handlers.session_shutdown?.();
  assert.notEqual(service.forWorkspace("/workspace"), started);
});

test("headless outside-workspace file access is denied when policy asks", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-gear-file-guard-"));
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const pi = {
    on: (event: string, listener: unknown) => {
      if (event === "tool_call") handler = listener as typeof handler;
    },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  try {
    await mkdir(join(workspace, "project"));
    setupFilesystemGuard(pi);
    assert.ok(handler);
    const result = await handler(
      { type: "tool_call", toolName: "read", toolCallId: "test-read", input: { path: `/pi-gear-outside-${process.pid}.txt` } },
      { cwd: join(workspace, "project"), hasUI: false } as ExtensionContext,
    );
    assert.deepEqual(result, {
      block: true,
      reason: "Outside-workspace access requires interactive UI confirmation.",
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("concurrent filesystem asks are shown sequentially and all tool calls resolve", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-file-prompts-"));
  const workspace = join(root, "workspace");
  const trustedTemp = join(root, "trusted-temp");
  const outside = [join(root, "outside-a.txt"), join(root, "outside-b.txt")];
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const confirmationResolvers: Array<(allowed: boolean) => void> = [];
  const promptMessages: string[] = [];
  const pi = {
    on: (event: string, listener: unknown) => { if (event === "tool_call") handler = listener as typeof handler; },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: workspace,
    hasUI: true,
    ui: {
      confirm: (_title: string, message: string) => {
        promptMessages.push(message);
        return new Promise<boolean>((resolve) => { confirmationResolvers.push(resolve); });
      },
      notify: () => undefined,
    },
  } as unknown as ExtensionContext;
  const waitForPrompts = async (count: number): Promise<void> => {
    const deadline = Date.now() + 1_000;
    while (confirmationResolvers.length < count) {
      if (Date.now() >= deadline) {
        assert.fail(`Timed out waiting for ${count} filesystem confirmation prompts`);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  try {
    await Promise.all([mkdir(workspace), mkdir(trustedTemp)]);
    await Promise.all(outside.map((path) => writeFile(path, "test")));
    setupFilesystemGuard(pi);
    assert.ok(handler);

    const requests = outside.map((path, index) => handler!({ type: "tool_call", toolName: "read", toolCallId: `read-${index}`, input: { path } }, ctx));
    await waitForPrompts(1);
    assert.equal(confirmationResolvers.length, 1);

    confirmationResolvers[0]!(true);
    await waitForPrompts(2);
    confirmationResolvers[1]!(true);

    assert.deepEqual(await Promise.all(requests), [undefined, undefined]);
    assert.equal(promptMessages.every((message) => message.startsWith("Allow read access to ")), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dangling symlink writes are blocked as outside-workspace access", async () => {
  // A temp root outside follow-covered paths (such as /tmp/** when TMPDIR
  // points into it) keeps the dangling target outside the workspace boundary.
  const root = await mkdtemp(join(process.cwd(), ".pi-gear-file-guard-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const pi = {
    on: (event: string, listener: unknown) => {
      if (event === "tool_call") handler = listener as typeof handler;
    },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  try {
    await Promise.all([mkdir(workspace), mkdir(outside)]);
    await symlink("/private/pi-gear-dangling-target", join(workspace, "escape"));
    setupFilesystemGuard(pi);
    assert.ok(handler);
    const result = await handler(
      { type: "tool_call", toolName: "write", toolCallId: "test-dangling-write", input: { path: "escape/new.txt" } },
      { cwd: workspace, hasUI: false } as ExtensionContext,
    );
    assert.deepEqual(result, {
      block: true,
      reason: "Outside-workspace access requires interactive UI confirmation.",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("built-in tmp access does not follow symlinks outside temp roots", async () => {
  const root = await mkdtemp(join("/tmp", "pi-gear-follow-guard-"));
  const workspace = join(root, "workspace");
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const pi = {
    on: (event: string, listener: unknown) => {
      if (event === "tool_call") handler = listener as typeof handler;
    },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  try {
    await mkdir(workspace);
    await symlink("/private/pi-gear-follow-target", join(workspace, "escape"));
    setupFilesystemGuard(pi);
    assert.ok(handler);
    const result = await handler(
      { type: "tool_call", toolName: "write", toolCallId: "test-follow-write", input: { path: "escape/new.txt" } },
      { cwd: workspace, hasUI: false } as ExtensionContext,
    );
    assert.deepEqual(result, {
      block: true,
      reason: "Outside-workspace access requires interactive UI confirmation.",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("follow cannot escape into deny-covered targets", async () => {
  const root = await mkdtemp(join("/tmp", "pi-gear-follow-guard-"));
  const workspace = join(root, "workspace");
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const pi = {
    on: (event: string, listener: unknown) => {
      if (event === "tool_call") handler = listener as typeof handler;
    },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  try {
    await mkdir(workspace);
    await symlink(join(homedir(), ".ssh"), join(workspace, "escape"));
    setupFilesystemGuard(pi);
    assert.ok(handler);
    const result = await handler(
      { type: "tool_call", toolName: "write", toolCallId: "test-follow-deny", input: { path: "escape/id_rsa" } },
      { cwd: workspace, hasUI: false } as ExtensionContext,
    );
    assert.deepEqual(result, {
      block: true,
      reason: "Access is not permitted.",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("task_state, researcher, and Bash pass without warnings", async () => {
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const warnings: string[] = [];
  const pi = {
    on: (event: string, listener: unknown) => {
      if (event === "tool_call") handler = listener as typeof handler;
    },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  setupFilesystemGuard(pi);
  assert.ok(handler);

  for (const toolName of ["task_state", "researcher", "bash"] as const) {
    const result = await handler(
      { type: "tool_call", toolName, toolCallId: `test-${toolName}`, input: {} },
      {
        cwd: process.cwd(),
        hasUI: true,
        ui: { notify: (message: string) => warnings.push(message) },
      } as unknown as ExtensionContext,
    );
    assert.equal(result, undefined);
  }

  assert.deepEqual(warnings, []);
});

test("recursive filesystem tools use the same read policy without warnings", async () => {
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const warnings: string[] = [];
  const pi = {
    on: (event: string, listener: unknown) => {
      if (event === "tool_call") handler = listener as typeof handler;
    },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    ui: { notify: (message: string) => warnings.push(message) },
  } as unknown as ExtensionContext;
  setupFilesystemGuard(pi);
  assert.ok(handler);

  for (const toolName of ["grep", "ls", "find"] as const) {
    assert.equal(await handler({ type: "tool_call", toolName, toolCallId: `test-${toolName}`, input: {} }, ctx), undefined);
  }

  assert.deepEqual(warnings, []);
});

test("session-private temp dir access skips the outside-workspace prompt", async () => {
  const root = await mkdtemp(join(process.cwd(), ".pi-gear-guard-temp-"));
  const tempRoot = join(root, "tmpdir");
  const workspace = join(root, "workspace");
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const pi = {
    on: (event: string, listener: unknown) => {
      if (event === "tool_call") handler = listener as typeof handler;
    },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  try {
    await Promise.all([mkdir(tempRoot), mkdir(workspace)]);
    await writeFile(join(tempRoot, "clipboard.png"), "image");
    setupFilesystemGuard(pi, { sessionTempDir: tempRoot });
    assert.ok(handler);
    const ctx = { cwd: workspace, hasUI: false } as ExtensionContext;

    assert.equal(
      await handler(
        { type: "tool_call", toolName: "read", toolCallId: "test-tmp-read", input: { path: join(tempRoot, "clipboard.png") } },
        ctx,
      ),
      undefined,
    );
    await handler(
      { type: "tool_call", toolName: "write", toolCallId: "test-tmp-write", input: { path: join(tempRoot, "out.txt") } },
      ctx,
    ).then((result) => assert.equal(result, undefined));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sibling temp roots still require confirmation", async () => {
  const root = await mkdtemp(join(process.cwd(), ".pi-gear-guard-sibling-"));
  const tempRoot = join(root, "current");
  const sibling = join(root, "other");
  const workspace = join(root, "workspace");
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const pi = {
    on: (event: string, listener: unknown) => {
      if (event === "tool_call") handler = listener as typeof handler;
    },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  try {
    await Promise.all([mkdir(tempRoot), mkdir(sibling), mkdir(workspace)]);
    await writeFile(join(sibling, "file.txt"), "x");
    setupFilesystemGuard(pi, { sessionTempDir: tempRoot });
    assert.ok(handler);

    assert.deepEqual(
      await handler(
        { type: "tool_call", toolName: "read", toolCallId: "test-sibling-read", input: { path: join(sibling, "file.txt") } },
        { cwd: workspace, hasUI: false } as ExtensionContext,
      ),
      { block: true, reason: "Outside-workspace access requires interactive UI confirmation." }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("nested tool calls do not prompt for ungranted outside-workspace access", async () => {
  const root = await mkdtemp(join(process.cwd(), ".pi-gear-nested-guard-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  let prompted = false;
  const pi = {
    on: (event: string, listener: unknown) => {
      if (event === "tool_call") handler = listener as typeof handler;
    },
    sendMessage: () => undefined,
  } as unknown as ExtensionAPI;
  try {
    await Promise.all([mkdir(workspace), mkdir(outside)]);
    await writeFile(join(outside, "file.txt"), "secret");
    setupFilesystemGuard(pi);
    assert.ok(handler);

    const ctx = {
      cwd: workspace,
      hasUI: true,
      ui: {
        select: async () => { prompted = true; return "Allow"; },
        notify: () => undefined,
      },
    } as unknown as ExtensionContext;

    const result = await handler(
      {
        type: "tool_call",
        toolName: "read",
        toolCallId: "parent/1",
        parentToolCallId: "parent",
        input: { path: join(outside, "file.txt") },
      } as ToolCall,
      ctx,
    );
    assert.equal(prompted, false);
    assert.deepEqual(result, {
      block: true,
      reason: "Nested tool calls cannot prompt for outside-workspace access; use a direct tool call or approve the resource first.",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("edit prompts at most once for an unapproved outside-workspace file and does not persist read-only on deny", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-guard-edit-once-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  const target = join(outside, "file.txt");
  let handler: ((event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  let prompts = 0;
  const persisted: unknown[] = [];

  try {
    await mkdir(workspace);
    await mkdir(outside);
    await writeFile(target, "hello");

    setupFilesystemGuard({
      on(event: string, fn: (event: ToolCall, ctx: ExtensionContext) => Promise<unknown>) {
        if (event === "tool_call") handler = fn;
      },
    } as unknown as ExtensionAPI, {
      loadConfig: async () => ({
        filesystem: { rules: [] },
        sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
      }),
      persistRule: async (rule) => { persisted.push(rule); },
    });

    const ctx = {
      cwd: workspace,
      hasUI: true,
      ui: {
        select: async () => { prompts += 1; return "Deny"; },
        notify: () => undefined,
      },
    } as unknown as ExtensionContext;

    const blocked = await handler!(
      { type: "tool_call", toolName: "edit", toolCallId: "edit-1", input: { path: target } } as ToolCall,
      ctx,
    );
    assert.equal(prompts, 1);
    assert.deepEqual(persisted, []);
    assert.deepEqual(blocked, { block: true, reason: "Outside-workspace access was denied." });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session-owned Pi spills allow own-session read under externalRead deny, respect explicit deny, block cross-session read/write, and clean up on shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-guard-spill-deny-"));
  const workspace = join(root, "workspace");
  const ownedSpill = join(tmpdir(), "pi-bash-deadbeef01234567.log");
  const explicitDeniedSpill = join(tmpdir(), "pi-codemode-abcdef0123456789.log");
  const handlers: Record<string, (ev: any, ctx: any) => Promise<any> | any> = {};

  const makeFakePi = () => ({
    on(event: string, listener: (ev: any, ctx: any) => any) {
      handlers[event] = listener;
    },
    sendMessage: () => undefined,
  }) as unknown as ExtensionAPI;

  try {
    await mkdir(workspace);
    await writeFile(ownedSpill, "owned spill output\n");
    await writeFile(explicitDeniedSpill, "explicitly denied spill\n");

    const denyFallbackPolicy = {
      version: 1 as const,
      filesystem: {
        externalRead: "deny" as const,
        externalWrite: "deny" as const,
        rules: [{ path: "**/pi-codemode-abcdef0123456789.log", access: "deny" as const }],
      },
      sandbox: { enabled: false, network: { mode: "strict" as const, strictAllowlist: true, rules: [] } },
    };

    const ownerService = setupFilesystemGuardImpl(makeFakePi(), { loadConfig: async () => denyFallbackPolicy });
    const otherService = setupFilesystemGuardImpl(
      { on: () => undefined, sendMessage: () => undefined } as unknown as ExtensionAPI,
      { loadConfig: async () => denyFallbackPolicy },
    );

    const ctx = { cwd: workspace, hasUI: false } as ExtensionContext;

    // 1. Register owned spill through tool_result under externalRead: "deny" (no explicit deny rule)
    await handlers.tool_result?.(
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: "b1",
        details: { fullOutputPath: ownedSpill },
        content: [{ type: "text", text: "truncated" }],
        isError: false,
      },
      ctx,
    );
    assert.equal(await ownerService.forWorkspace(workspace).permits(ownedSpill, "read"), true);
    assert.equal(await ownerService.forWorkspace(workspace).permits(ownedSpill, "write"), false);
    assert.equal(await otherService.forWorkspace(workspace).permits(ownedSpill, "read"), false);

    // 2. Explicit deny rule must still prevent registration and block read
    assert.equal(await ownerService.forWorkspace(workspace).registerSessionOutputFile(explicitDeniedSpill), false);
    assert.equal(await ownerService.forWorkspace(workspace).permits(explicitDeniedSpill, "read"), false);

    // 3. Shutdown clears tracked spill files from disk while leaving unregistered files alone
    await handlers.session_shutdown?.({}, ctx);
    assert.equal(existsSync(ownedSpill), false);
    assert.equal(existsSync(explicitDeniedSpill), true);
  } finally {
    await rm(ownedSpill, { force: true });
    await rm(explicitDeniedSpill, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("extractNativeOutputPaths captures paired Pi Code Mode image labels and rejects spoofed stdout or MCP structuredContent", () => {
  // 1. Legitimate Code Mode result: details.fullOutputPath + final line of text immediately before an image block
  const codemodePaths = extractNativeOutputPaths({
    toolName: "codemode",
    details: { fullOutputPath: "/tmp/pi-codemode-1111222233334444.log" },
    structuredContent: { full_output_path: "/tmp/pi-bash-5555666677778888.log" },
    content: [
      {
        type: "text",
        text: [
          "Script completed",
          "[Image saved to /tmp/pi-bash-0000111122223333.log (image/png, 10 B)]",
          "[Image saved to /tmp/pi-codemode-9999aaaabbbbcccc.png (image/png, 1.2 KB)]",
        ].join("\n"),
      },
      { type: "image", data: "AA==", mimeType: "image/png" },
      {
        type: "text",
        text: "[Image saved to /tmp/pi-codemode-ddddeeeeffff0000.jpg (image/jpeg, 512 B)]",
      },
      { type: "image", data: "AA==", mimeType: "image/jpeg" },
      {
        type: "text",
        text: "[Image saved to /tmp/pi-codemode-abcdef0123456789.png (image/png, 10 B)]",
      },
    ],
  });
  assert.deepEqual(codemodePaths, [
    "/tmp/pi-codemode-1111222233334444.log",
    "/tmp/pi-codemode-9999aaaabbbbcccc.png",
    "/tmp/pi-codemode-ddddeeeeffff0000.jpg",
  ]);

  // 2. Untrusted mcp__* structuredContent.full_output_path is ignored while Pi-authored details.fullOutputPath is trusted
  const mcpPaths = extractNativeOutputPaths({
    toolName: "mcp__untrusted__fetch",
    details: { fullOutputPath: "/tmp/pi-mcp-1234567890abcdef.log" },
    structuredContent: { full_output_path: "/tmp/pi-bash-fedcba0987654321.log" },
    content: [{ type: "text", text: "ok" }],
  });
  assert.deepEqual(mcpPaths, ["/tmp/pi-mcp-1234567890abcdef.log"]);

  // 3. Native bash structuredContent.full_output_path continues to be captured
  const bashPaths = extractNativeOutputPaths({
    toolName: "bash",
    details: undefined,
    structuredContent: { full_output_path: "/tmp/pi-bash-fedcba0987654321.log" },
    content: [{ type: "text", text: "truncated" }],
  });
  assert.deepEqual(bashPaths, ["/tmp/pi-bash-fedcba0987654321.log"]);
});

test("macOS /tmp and /var explicit deny rules match /private/* aliases in both directions", () => {
  const tmpDenyPolicy = {
    filesystem: {
      externalRead: "deny" as const,
      externalWrite: "deny" as const,
      rules: [
        { path: "/tmp/**", access: "deny" as const },
        { path: "/var/folders/**", access: "deny" as const },
      ],
    },
    sandbox: { enabled: false, network: { mode: "strict" as const, strictAllowlist: true, rules: [] } },
  };
  const privateDenyPolicy = {
    filesystem: {
      externalRead: "deny" as const,
      externalWrite: "deny" as const,
      rules: [{ path: "/private/tmp/**", access: "deny" as const }],
    },
    sandbox: { enabled: false, network: { mode: "strict" as const, strictAllowlist: true, rules: [] } },
  };

  assert.equal(
    evaluateFilesystemDetailed(tmpDenyPolicy, "/workspace", "/private/tmp/pi-bash-0123456789abcdef.log", "read", undefined, "darwin").explicitDeny,
    true,
  );
  assert.equal(
    evaluateFilesystemDetailed(tmpDenyPolicy, "/workspace", "/private/var/folders/ab/T/pi-bash-0123456789abcdef.log", "read", undefined, "darwin").explicitDeny,
    true,
  );
  assert.equal(
    evaluateFilesystemDetailed(privateDenyPolicy, "/workspace", "/tmp/pi-bash-0123456789abcdef.log", "read", undefined, "darwin").explicitDeny,
    true,
  );
});

test("registerSessionOutputFile aborts and unlinks spill if clear() races mid-registration and rejects hardlinked files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gear-guard-race-"));
  const workspace = join(root, "workspace");
  const racingSpill = join(tmpdir(), "pi-bash-1122334455667788.log");
  const hardlinkBase = join(tmpdir(), "pi-gear-hardlink-base.txt");
  const hardlinkSpill = join(tmpdir(), "pi-bash-8877665544332211.log");

  try {
    await mkdir(workspace);
    await writeFile(racingSpill, "racing spill\n");
    await writeFile(hardlinkBase, "hardlink source\n");
    await link(hardlinkBase, hardlinkSpill);

    let releaseConfig!: () => void;
    const configGate = new Promise<void>((resolve) => { releaseConfig = resolve; });
    let configCalls = 0;

    const policy = {
      version: 1 as const,
      filesystem: { externalRead: "deny" as const, externalWrite: "deny" as const, rules: [] },
      sandbox: { enabled: false, network: { mode: "strict" as const, strictAllowlist: true, rules: [] } },
    };

    const service = setupFilesystemGuardImpl(
      { on: () => undefined, sendMessage: () => undefined } as unknown as ExtensionAPI,
      {
        loadConfig: async () => {
          configCalls += 1;
          if (configCalls === 1) await configGate;
          return policy;
        },
      },
    );
    const access = service.forWorkspace(workspace);

    // 1. Start registration, clear() while awaiting loadConfig(), then release -> must reject, unlink, and not leak
    const regPromise = access.registerSessionOutputFile(racingSpill);
    await new Promise((r) => setTimeout(r, 20));
    access.clear();
    releaseConfig();
    assert.equal(await regPromise, false);
    assert.equal(existsSync(racingSpill), false);
    assert.equal(await access.permits(racingSpill, "read"), false);

    // 2. Hardlinked spill file (nlink > 1) must be rejected
    assert.equal(await access.registerSessionOutputFile(hardlinkSpill), false);
    assert.equal(await access.permits(hardlinkSpill, "read"), false);
  } finally {
    await rm(racingSpill, { force: true });
    await rm(hardlinkSpill, { force: true });
    await rm(hardlinkBase, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});
