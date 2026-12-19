import assert from "node:assert/strict";
import { test } from "node:test";
import { TeamRun } from "pi-rostrix";
import { Check } from "typebox/value";
import { createTeamBoardTools } from "./board-tools.ts";

function setup() {
  const run = new TeamRun({ goal: "Review changes", members: ["lead", "reviewer"] });
  const other = new TeamRun({ goal: "Other work", members: ["lead", "reviewer"] });
  const tools = createTeamBoardTools(run, "reviewer");
  return { run, other, tools };
}

test("lists summary records newest first, filtered and paginated within the bound run", async () => {
  const { run, other, tools: { list } } = setup();
  const { id } = run.addWork({ title: "Review" });
  const first = run.post("lead", { summary: "First", workItemId: id });
  const latest = run.post("lead", { summary: "Latest", detail: "Hidden detail", workItemId: id });
  run.post("lead", { summary: "Unrelated" });
  other.post("lead", { summary: "Another run" });

  for (const { input, expected } of [
    { input: { workItemId: id, limit: 1 }, expected: [latest] },
    { input: { workItemId: id, cursor: latest.sequence, limit: 1 }, expected: [first] },
  ]) {
    const result = await list.execute("call", input);
    assert.deepEqual(JSON.parse(result.content[0]!.text), expected);
    assert.doesNotMatch(JSON.stringify(result), /Hidden detail/);
  }
});

test("reads detail refs only from the bound run without resolving evidence refs", async () => {
  const { run, other, tools: { read } } = setup();
  const evidence = "file:///not-to-be-opened";
  const local = run.post("lead", { summary: "Local", detail: "Read on demand", refs: [evidence] });
  const foreign = other.post("lead", { summary: "Foreign", detail: "Another run's detail" });

  assert.equal((await read.execute("call", { ref: local.detailRef! })).content[0]!.text, "Read on demand");
  for (const ref of [foreign.detailRef!, evidence]) {
    await assert.rejects(read.execute("call", { ref }), /Unknown board detail reference/);
  }
});

test("posts under the bound identity and forwards board fields without interpreting refs", async () => {
  const { run, other, tools: { post } } = setup();
  const { id } = run.addWork({ title: "Review" });
  const parent = run.post("lead", { summary: "Request", workItemId: id });
  const input = {
    summary: "Done", detail: "Findings", assign: ["lead"], targetFiles: ["src/app.ts"], workItemId: id,
    replyTo: parent.sequence, refs: [" file:///opaque#fragment ", "run:opaque"],
  };

  assert.equal(Check(post.parameters, input), true);
  const result = await post.execute("call", input);
  const [saved] = run.listPosts();
  assert.deepEqual(JSON.parse(result.content[0]!.text), saved);
  assert.equal(saved?.author, "reviewer");
  assert.equal(saved?.summary, input.summary);
  assert.deepEqual(saved?.assign, input.assign);
  assert.deepEqual(saved?.targetFiles, input.targetFiles);
  assert.equal(saved?.workItemId, id);
  assert.equal(saved?.replyTo, parent.sequence);
  assert.deepEqual(saved?.refs, input.refs);
  assert.equal(run.readDetail(saved!.detailRef!), input.detail);
  assert.deepEqual(other.listPosts(), []);
});

test("board detail uses the same character limit in the schema and runtime", async (t) => {
  for (const { character, length, accepted } of [
    { character: "x", length: 16_000, accepted: true },
    { character: "x", length: 16_001, accepted: false },
    { character: "😀", length: 16_000, accepted: true },
    { character: "😀", length: 16_001, accepted: false },
  ]) {
    await t.test(`${length} copies of ${character}`, async () => {
      const { run, tools: { post, read } } = setup();
      const input = { summary: "Report", detail: character.repeat(length) };

      assert.equal(Check(post.parameters, input), accepted);
      if (accepted) {
        await post.execute("call", input);
        const [saved] = run.listPosts();
        assert.ok(saved?.detailRef);
        const result = await read.execute("call", { ref: saved.detailRef });
        assert.equal(result.content[0]!.text, input.detail);
      } else {
        await assert.rejects(post.execute("call", input), /at most 16000 characters/);
        assert.deepEqual(run.listPosts(), []);
      }
    });
  }
});

test("tool schemas reject caller-supplied author and runId", () => {
  const { tools } = setup();
  for (const [schema, input] of [
    [tools.list.parameters, {}],
    [tools.read.parameters, { ref: "opaque" }],
    [tools.post.parameters, { summary: "Update" }],
  ] as const) {
    assert.equal(Check(schema, input), true);
    for (const key of ["author", "runId"]) {
      assert.equal(Check(schema, { ...input, [key]: "spoofed" }), false, key);
    }
  }
});
