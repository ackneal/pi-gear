import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { childArgs, withoutWorkspaceSearch } from "../../runtime/process.ts";
import type { TaskSnapshot } from "../../runtime/types.ts";
import { WORKER_CAPABILITIES, workerProfile } from "./profile.ts";
import { WORKER_SYSTEM_PROMPT } from "./prompt.ts";
import { formatWorkerInput, WORKER_TOOL_NAME, runWorker } from "./index.ts";
import type { WorkerSubagentInput } from "./index.ts";
import { setupSubagents } from "../../index.ts";

test("worker profile, prompt, and capabilities match specification", () => {
  assert.equal(WORKER_TOOL_NAME, "worker");
  assert.equal(workerProfile.id, "worker");
  assert.equal(workerProfile.label, "worker");
  assert.equal(workerProfile.description, "Delegate one of several disjoint tasks for parallel execution.");
  assert.equal(workerProfile.systemPrompt, WORKER_SYSTEM_PROMPT);
  assert.match(WORKER_SYSTEM_PROMPT, /only the delegated scope/);
  assert.match(WORKER_SYSTEM_PROMPT, /authoritative code and types/);
  assert.match(WORKER_SYSTEM_PROMPT, /focused checks/);
  assert.match(WORKER_SYSTEM_PROMPT, /changed, disproven, or blocked/);
  assert.deepEqual(workerProfile.capabilities, WORKER_CAPABILITIES);
  assert.deepEqual(WORKER_CAPABILITIES, [
    { kind: "builtin", name: "read" },
    { kind: "builtin", name: "find" },
    { kind: "builtin", name: "grep" },
    { kind: "builtin", name: "edit" },
    { kind: "builtin", name: "write" },
    { kind: "builtin", name: "bash" },
  ]);
  assert.deepEqual(workerProfile.presentation, {
    activity: {
      starting: "Working",
      complete: "Work complete",
      drafting: "Preparing result",
      failed: "Work failed",
      aborted: "Work aborted",
    },
  });
});

test("worker child arguments configure isolation, capabilities, and system prompt", () => {
  const extensionUrl = new URL("../../../index.ts", import.meta.url);
  const args = childArgs(workerProfile, "implement feature", extensionUrl);
  assert.ok(
    args.includes("--no-session") &&
    args.includes("--no-skills") &&
    args.includes("--no-context-files") &&
    args.includes("--no-prompt-templates"),
  );
  assert.equal(args[args.indexOf("--tools") + 1], "read,find,grep,edit,write,bash");
  assert.equal(args[args.indexOf("--system-prompt") + 1], WORKER_SYSTEM_PROMPT);
  assert.equal(args.filter((arg) => arg === "--extension").length, 1);
  assert.equal(args[args.indexOf("--extension") + 1], new URL("../../../index.ts", import.meta.url).pathname);
  assert.equal(args[args.length - 1], "implement feature");
});

test("unavailable workspace search is omitted from child capabilities", () => {
  const profile = withoutWorkspaceSearch(workerProfile);
  const args = childArgs(profile, "implement feature", new URL("../../../index.ts", import.meta.url));

  assert.equal(args[args.indexOf("--tools") + 1], "read,edit,write,bash");
  assert.equal(workerProfile.capabilities, WORKER_CAPABILITIES);
});

test("setupSubagents registers unified session team and board tools", async () => {
  const tools = new Map<string, { label: string; description: string }>();

  const mockPi = {
    registerTool: (tool: { name: string; label: string; description: string }) => {
      tools.set(tool.name, tool);
    },
    registerCommand: () => {},
    on: () => {},
  } as unknown as ExtensionAPI;

  setupSubagents(mockPi);

  assert.deepEqual([...tools.keys()], ["team", "team_board_list", "team_board_read", "team_board_post"]);
  assert.match(tools.get("team")?.description ?? "", /researcher, worker, reviewer/);
  assert.match(tools.get("team")?.description ?? "", /implement-review/);
  assert.match(tools.get("team_board_post")?.description ?? "", /<role> or <role>-<slug>/);
});

test("formatWorkerInput serializes structured fields into the child user input", () => {
  const brief = formatWorkerInput({
    task: "build feature",
    targetFiles: ["src/a.ts", "src/b.ts"],
    findings: "the interval is already wired",
    verification: "npm test",
  });
  assert.match(brief, /Task: build feature/);
  assert.match(brief, /Target files:\n- src\/a\.ts\n- src\/b\.ts/);
  assert.match(brief, /Findings: the interval is already wired/);
  assert.match(brief, /Verification: npm test/);

  const minimal = formatWorkerInput({
    task: "just do it",
    targetFiles: undefined,
    findings: undefined,
    verification: undefined,
  } satisfies WorkerSubagentInput);
  assert.equal(minimal, "Task: just do it");
});

test("runWorker executes via child runner with worker profile and emits updates", async () => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: () => true,
  });

  const updates: TaskSnapshot[] = [];
  const brief = formatWorkerInput({
    task: "build feature",
    targetFiles: ["src/a.ts"],
    findings: "wired already",
    verification: "npm test",
  });
  const promise = runWorker(brief, {
    cwd: "/workspace",
    spawnChild: () => child as never,
    onUpdate: (update: TaskSnapshot) => {
      updates.push(update);
    },
  });

  child.stdout.emit(
    "data",
    Buffer.from('{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Implemented"}]}}\n'),
  );
  child.emit("close", 0);

  const result = await promise;
  assert.equal(result.status, "success");
  assert.equal(result.result, "Implemented");
  assert.ok(updates.length > 0);
});
