import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { SessionSwarm } from "./swarm.ts";

test("close waits for an in-flight opener and disposes its session without prompting", async () => {
  let opened!: () => void;
  let release!: () => void;
  const opening = new Promise<void>((resolve) => { opened = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let prompted = 0;
  let disposed = 0;
  const team = new SessionSwarm({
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

  team.currentRun().post("coordinator", { summary: "Investigate output", assign: ["worker-a"] });
  await opening;
  const closing = team.dispose();
  await setImmediate();
  release();
  await closing;
  assert.equal(prompted, 0);
  assert.equal(disposed, 1);
});

test("a failed member turn reports its error to the coordinator", async (t) => {
  const opened: string[] = [];
  const team = new SessionSwarm({
    async openMember(member) {
      opened.push(member);
      return {
        async prompt() { throw new Error("Model stopped"); },
        async abort() {},
        async close() {},
      };
    },
  });
  t.after(() => team.dispose());

  team.currentRun().post("coordinator", { summary: "Investigate output", assign: ["worker-a"] });
  await setImmediate();
  const [notice] = team.currentRun().listPosts({ limit: 1 });
  assert.equal(notice?.summary, "worker-a turn failed");
  assert.deepEqual(notice?.assign, ["coordinator"]);
  assert.match(team.currentRun().readDetail(notice!.detailRef!) ?? "", /Model stopped/);
  assert.deepEqual(opened, ["worker-a"]);
});
