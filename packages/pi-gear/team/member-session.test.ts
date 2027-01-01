import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { InProcessSubagentRunner, SubagentSessionOptions } from "pi-rostrix";
import { openTeamMemberSession } from "./member-session.ts";
import { SessionSwarm } from "./swarm.ts";

test("closing before the member opener runs does not allocate a session", async () => {
  const opened: string[] = [];
  const team = new SessionSwarm({
    async openMember(member) {
      opened.push(member);
      throw new Error("Unexpected session open");
    },
  });

  team.currentRun().post("coordinator", { summary: "Investigate output", assign: ["worker-a"] });
  await team.dispose();

  assert.deepEqual(opened, []);
  assert.equal(team.currentRun().snapshot().status, "closed");
});

test("a team uses one session per member across board handoffs and closes both sessions", async (t) => {
  const opened: string[] = [];
  const closed: string[] = [];
  const turns: [string, string][] = [];
  const agent: SubagentSessionOptions["agent"] = {
    id: "test:worker", label: "Worker", description: "Review output", promptGuidelines: [],
    allowedTools: ["read", "bash", "grep"], toolAllowConstraints: [["read", "bash", "edit"]],
    parentActiveTools: ["read", "grep", "edit", "team_board_other"], deniedTools: ["team_board_r*"],
    deniedSkills: [], mcpServers: {}, subagents: { maxDepth: 0, maxConcurrent: 0 },
    supervision: { wakeOn: new Set() },
  };
  const team = new SessionSwarm({
    openMember(member, _role, run, signal) {
      const createSession: NonNullable<ConstructorParameters<typeof InProcessSubagentRunner>[1]> = async (options) => {
        const policy = options.resourceLoader!.getExtensions().extensions.at(-1)!.handlers.get("tool_call")![0]!;
        assert.deepEqual(options.customTools?.map(({ name }) => name), ["team_board_list", "team_board_post"]);
        for (const [toolName, blocked] of [
          ["read", false], ["team_board_post", false], ["team_board_list", false],
          ["team_board_read", true], ["team_board_other", true],
          ["bash", true], ["grep", true], ["edit", true],
        ] as const) {
          const result = await policy({ type: "tool_call", toolName, toolCallId: "call", input: {} });
          assert.deepEqual(result, blocked ? { block: true, reason: `Tool ${toolName} is not allowed for agent ${agent.id}` } : undefined);
        }

        const post = options.customTools!.find(({ name }) => name === "team_board_post")!;
        opened.push(member);
        return { session: {
          async bindExtensions() {},
          subscribe: () => () => {},
          async prompt(text) {
            turns.push([member, text]);
            const input = member === "worker-b" ? { summary: "Trace ready", detail: "Output before exit", assign: ["worker-a"] }
              : turns.length === 1 ? { summary: "Need evidence", assign: ["worker-b"] } : undefined;
            if (input) await post.execute("call", input, signal, undefined, {} as ExtensionToolContext);
          },
          async abort() {},
          extensionRunner: { async emit() {} },
          dispose() { closed.push(member); },
        } };
      };
      return openTeamMemberSession(member, run, { agent, signal }, createSession);
    },
  });
  t.after(() => team.dispose());
  team.currentRun().post("coordinator", { summary: "Investigate output", assign: ["worker-a"] });
  await setImmediate();
  assert.deepEqual(opened, ["worker-a", "worker-b"]);
  assert.deepEqual(turns.map(([member]) => member), ["worker-a", "worker-b", "worker-a"]);
  assert.match(turns[2]![1], /Output before exit/);
  assert.doesNotMatch(turns[2]![1], /Need evidence/);
  await team.dispose();
  assert.deepEqual(closed.sort(), ["worker-a", "worker-b"]);
  assert.equal(team.currentRun().snapshot().status, "closed");
});
