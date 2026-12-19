import assert from "node:assert/strict";
import test from "node:test";
import { TeamRun, type BoardPostInput } from "../src/index.ts";

test("the shared feed shows summaries and exposes details only by reference", () => {
  const run = new TeamRun({ goal: "Review", members: ["a", "b", "c"] });
  const other = new TeamRun({ goal: "Review", members: ["a", "b", "c"] });
  const work = run.addWork({ title: "Inspect output", assignee: "a" });
  const seen: number[] = [];
  run.subscribe((_snapshot, post) => {
    if (!post) return;
    seen.push(post.sequence);
    if ("detail" in post) seen.push(-1);
  });
  const first = run.post("a", { summary: "@c is not an assignment", workItemId: work.id });
  run.post("a", { summary: "Unrelated" });
  const assign = ["b", "c", "b"];
  const refs = ["trace-1"];
  const request = run.post("a", {
    summary: "Check redraw", detail: "Check the redraw before command exit", assign,
    workItemId: work.id, replyTo: first.sequence, refs,
  });
  assign.push("a");
  refs.push("unrelated");

  const recent = run.listPosts({ workItemId: work.id, limit: 1 });
  assert.deepEqual(recent, [request]);
  assert.deepEqual(run.listPosts({ workItemId: work.id, before: request.sequence, limit: 1 }), [first]);
  assert.deepEqual(request.assign, ["b", "c"]);
  assert.deepEqual(request.refs, ["trace-1"]);
  assert.deepEqual(first.assign, []);
  assert.equal("detail" in request, false);
  assert.equal(run.readDetail(request.detailRef!), "Check the redraw before command exit");
  assert.equal(other.readDetail(request.detailRef!), undefined);
  assert.equal(run.snapshot().work[0]?.assignee, "a");
  assert.deepEqual(seen, [1, 2, 3]);
});

test("a full board retains existing detail and rejects additional posts", () => {
  const run = new TeamRun({ goal: "Review", members: ["a"] });
  const first = run.post("a", { summary: "First", detail: "Retained detail" });
  for (let index = 1; index < 500; index++) run.post("a", { summary: "Update" });

  assert.throws(() => run.post("a", { summary: "Overflow" }), /board is full/i);
  assert.equal(run.listPosts({ limit: 1 })[0]?.sequence, 500);
  assert.equal(run.listPosts().length, 20);
  assert.throws(() => run.listPosts({ limit: 51 }), /page size/);
  assert.throws(() => run.listPosts({ before: 0 }), /cursor/);
  assert.equal(run.readDetail(first.detailRef!), "Retained detail");
});

test("invalid posts are not appended and do not notify observers", () => {
  const run = new TeamRun({ goal: "Review", members: ["a", "b"] });
  let notifications = 0;
  run.subscribe((_snapshot, post) => { if (post) notifications++; });
  const cases = [
    { author: "x", input: { summary: "Review" }, error: /member/ },
    { author: "a", input: { summary: "Review", assign: ["b", "x"] }, error: /member/ },
    { author: "a", input: { summary: "Review", workItemId: "other" }, error: /work item/ },
    { author: "a", input: { summary: "Review", replyTo: 1 }, error: /reply/ },
    { author: "a", input: { summary: " " }, error: /summary/ },
  ];
  for (const { author, input, error } of cases) assert.throws(() => run.post(author, input), error);

  for (const [field, value] of Object.entries({ assign: "b", refs: "abc", detail: {} })) {
    const input = { summary: "Review", [field]: value } as BoardPostInput;
    assert.throws(() => run.post("a", input), new RegExp(field));
  }
  assert.deepEqual(run.listPosts(), []);
  assert.equal(notifications, 0);
  const post = run.post("a", { summary: "Review", detail: "Keep after close" });
  assert.equal(post.sequence, 1);
  run.close();
  assert.throws(() => run.post("a", { summary: "Late" }), /closed/);
  assert.equal(run.readDetail(post.detailRef!), "Keep after close");
});
