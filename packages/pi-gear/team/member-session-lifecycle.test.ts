import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { startTeamRun } from "./member-session.ts";

test("close waits for an in-flight opener and disposes its session without prompting", async () => {
  let opened!: () => void;
  let release!: () => void;
  const opening = new Promise<void>((resolve) => { opened = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let prompted = 0;
  let disposed = 0;
  const team = startTeamRun({
    goal: "Investigate output", members: ["lead"], coordinator: "lead",
    async openMember() {
      opened();
      await pending;
      return {
        async prompt() { prompted++; },
        async abort() {},
        async close() { disposed++; },
      };
    },
  });

  await opening;
  const closing = team.close();
  await setImmediate();
  release();
  await closing;
  assert.equal(prompted, 0);
  assert.equal(disposed, 1);
});

test("a failed member turn adds a passive board update", async (t) => {
  const opened: string[] = [];
  const team = startTeamRun({
    goal: "Investigate output", members: ["lead", "other"], coordinator: "lead",
    async openMember(member) {
      opened.push(member);
      return {
        async prompt() { throw new Error("Model stopped"); },
        async abort() {},
        async close() {},
      };
    },
  });
  t.after(() => team.close());

  await setImmediate();
  const [notice] = team.run.listPosts({ limit: 1 });
  assert.equal(notice?.summary, "Member turn failed");
  assert.deepEqual(notice?.assign, []);
  assert.match(team.run.readDetail(notice!.detailRef!) ?? "", /Model stopped/);
  assert.deepEqual(opened, ["lead"]);
});
