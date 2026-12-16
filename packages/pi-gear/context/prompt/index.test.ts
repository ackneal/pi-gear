import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { composePrompt, setupPromptComposer } from "./index.ts";

const base = "Pi base\n<user_append>keep</user_append>\n<other_extension>keep</other_extension>";

test("composes only selected pi-gear capability sections", () => {
  const cases: Array<{ name: string; tools: string[] | undefined; plan: boolean; team: boolean }> = [
    { name: "undefined", tools: undefined, plan: false, team: false },
    { name: "none", tools: [], plan: false, team: false },
    { name: "task_state", tools: ["task_state"], plan: true, team: false },
    { name: "team", tools: ["team"], plan: false, team: true },
    { name: "team_board_post only (child teammate)", tools: ["team_board_post"], plan: false, team: false },
    { name: "both team and plan", tools: ["team", "task_state"], plan: true, team: true },
    { name: "unrelated tool", tools: ["bash"], plan: false, team: false },
  ];
  for (const current of cases) {
    const prompt = composePrompt(base, current.tools);
    assert.equal(prompt.includes("Plan:\n"), current.plan, current.name);
    assert.equal(prompt.includes("Team:\n"), current.team, current.name);
    assert.doesNotMatch(prompt, /<task_state_snapshot>/, current.name);
    assert.doesNotMatch(prompt, /Working memory:/, current.name);
    assert.match(prompt, /<user_append>keep<\/user_append>/, current.name);
    assert.match(prompt, /<other_extension>keep<\/other_extension>/, current.name);
  }
  assert.equal(composePrompt("Pi base  ", undefined), "Pi base  ");
});

test("keeps system prompt static without dynamic working memory to preserve prompt cache", () => {
  const prompt = composePrompt(base, ["task_state"]);
  assert.match(prompt, /Plan:\nUse task_state for multi-step tasks that require tracking progress\./);
  assert.equal(composePrompt(base, ["task_state"]), prompt);
  assert.equal(composePrompt(prompt, ["task_state"]), prompt);
  assert.doesNotMatch(prompt, /Working memory:/);
  assert.doesNotMatch(prompt, /<task_state_snapshot>/);
});

test("setupPromptComposer composes static prompt on before_agent_start", () => {
  let handler: ((event: { systemPrompt: string; systemPromptOptions: { selectedTools?: string[] } }) => { systemPrompt: string }) | undefined;
  const pi = {
    on(event: string, fn: typeof handler) {
      if (event === "before_agent_start") handler = fn;
    },
  } as unknown as ExtensionAPI;

  setupPromptComposer(pi);
  assert.ok(handler);
  const prompt = handler({
    systemPrompt: base,
    systemPromptOptions: { selectedTools: ["task_state"] },
  });
  assert.match(prompt.systemPrompt, /Plan:\nUse task_state for multi-step tasks that require tracking progress\./);
  assert.doesNotMatch(prompt.systemPrompt, /Working memory:/);
});

test("orders Plan before Team and replaces only its idempotent block", () => {
  const prompt = composePrompt(base, ["team", "task_state"]);
  assert.ok(prompt.indexOf("Plan:\n") < prompt.indexOf("Team:\n"));
  assert.equal((prompt.match(/<pi_gear_context>/g) ?? []).length, 1);

  const replaced = composePrompt(prompt, ["team"]);
  assert.equal((replaced.match(/<pi_gear_context>/g) ?? []).length, 1);
  assert.doesNotMatch(replaced, /Plan:\n/);
  assert.match(replaced, /Team:\n/);

  const removed = composePrompt(replaced, []);
  assert.equal(removed, base);
});

test("plan guidance is concise and completion-oriented", () => {
  const prompt = composePrompt(base, ["task_state"]);
  assert.equal(prompt, `${base}\n\n<pi_gear_context>\nPlan:\nUse task_state for multi-step tasks that require tracking progress. Mark a step complete only after its doneWhen condition is met. Update the plan only when the remaining steps are no longer valid.\n</pi_gear_context>`);
});

test("team guidance defines coordinator role, teammate permissions, user skills, and workflows", () => {
  const prompt = composePrompt(base, ["team", "team_board_post"]);
  assert.match(prompt, /You are coordinator on the session's shared team board/);
  assert.match(prompt, /researcher \(read-only workspace, GitHub, and web search\)/);
  assert.match(prompt, /worker \(read-write implementation and shell commands\)/);
  assert.match(prompt, /reviewer \(read-only code inspection and verification\)/);
  assert.match(prompt, /All teammates inherit user skills/);
  assert.match(prompt, /team_board_post\(\{ summary, detail\?, assign:[^}]+targetFiles\?/);
  assert.match(prompt, /one worker per post with non-overlapping targetFiles/);
  assert.match(prompt, /does not restrict file access/);
  assert.match(prompt, /start_workflow/);
  assert.match(prompt, /implement-review, fix-verify, research-synthesis/);
  assert.match(prompt, /end your turn/);
  assert.match(prompt, /assigning coordinator/);
  assert.match(prompt, /notifies you if a teammate turn fails or ends without a handoff/);
  assert.match(prompt, /team_board_read with detailRef/);
});
