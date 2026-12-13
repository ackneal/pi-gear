import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { TeamRun } from "../src/index.ts";

test("board requests deliver detail only to assigned members after publication", async () => {
  const seen: string[] = [];
  const run = new TeamRun({ goal: "Review", members: ["a", "b", "c", "idle"] }, {
    async execute(member, deliveries) {
      for (const { post, detail } of deliveries) {
        assert.equal(run.listPosts({ limit: 1 })[0], post);
        seen.push(`${member}:${detail}`);
      }
    },
  });
  run.subscribe(async (_snapshot, post) => {
    if (post?.assign.length) throw new Error("Observer failed");
  });
  run.post("a", { summary: "@idle is text" });
  run.addWork({ title: "Passive" });
  run.post("a", { summary: "Check output", detail: "Inspect redraw", assign: ["b", "c", "b"] });
  await setImmediate();
  assert.deepEqual(seen, ["b:Inspect redraw", "c:Inspect redraw"]);
});

test("a reply returns to the original member executor without replaying the board", async (t) => {
  const traces = new Map<string, number[][]>();
  const run = new TeamRun({ goal: "Review", members: ["a", "b", "idle"] }, {
    maxConcurrency: 1,
    async execute(member, deliveries) {
      const history = traces.get(member) ?? [];
      traces.set(member, history);
      history.push(deliveries.map(({ post }) => post.sequence));
      const post = deliveries[0]!.post;
      if (member === "a" && history.length === 1) {
        run.post("a", { summary: "Need a trace", assign: ["b"], replyTo: post.sequence });
      } else if (member === "b") {
        run.post("b", { summary: "Trace ready", detail: "First redraw precedes exit", assign: ["a"], replyTo: post.sequence });
      }
    },
  });
  t.after(() => run.close());
  for (let index = 0; index < 100; index++) run.post("a", { summary: "Background context" });

  run.post("a", { summary: "Investigate", assign: ["a"] });
  await setImmediate();

  assert.deepEqual([...traces], [["a", [[101], [103]]], ["b", [[102]]]]);
  assert.deepEqual(run.listPosts({ limit: 3 }).map(({ replyTo }) => replyTo), [102, 101, undefined]);
});

test("subscriber close preserves the accepted post and cancels all pending delivery", async () => {
  const seen: string[] = [];
  const run = new TeamRun({ goal: "Review", members: ["a", "b", "c"] }, {
    async execute(member) { seen.push(member); },
  });
  run.subscribe((_snapshot, post) => { if (post) run.close(); });

  const accepted = run.post("a", { summary: "Review", assign: ["b", "c"] });
  await setImmediate();
  assert.deepEqual(run.listPosts(), [accepted]);
  assert.deepEqual(seen, []);
  assert.equal(run.snapshot().status, "closed");
});

test("a full recipient queue rejects the whole post without partial delivery", async (t) => {
  const seen: [string, number][] = [];
  const run = new TeamRun({ goal: "Review", members: ["a", "b", "c"] }, {
    async execute(member, deliveries) {
      for (const { post } of deliveries) seen.push([member, post.sequence]);
    },
  });
  t.after(() => run.close());
  for (let i = 0; i < 32; i++) run.post("a", { summary: "Queued", assign: ["b"] });

  assert.throws(() => run.post("a", { summary: "Overflow", assign: ["c", "b"] }), /queue is full/i);
  assert.equal(run.listPosts({ limit: 1 })[0]?.sequence, 32);
  await setImmediate();
  assert.deepEqual(seen, Array.from({ length: 32 }, (_, index) => ["b", index + 1]));
});
