import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowEngine, type WorkflowSnapshot, type WorkflowSpec } from "../src/index.ts";

function resolveRole(member: string): string {
  return member.split("-")[0] ?? member;
}

test("WorkflowEngine validates handoffs using resolveRole and enforces forward gates", async () => {
  let gatePassed = false;
  const spec: WorkflowSpec = {
    id: "build-review",
    label: "Build and review",
    stages: [
      { id: "implement", label: "Implement", owners: ["worker"], allowedHandoffs: ["worker", "reviewer", "coordinator"] },
      {
        id: "review",
        label: "Review",
        owners: ["reviewer"],
        allowedHandoffs: ["worker", "coordinator"],
        gate: async () => (gatePassed ? { passed: true } : { passed: false, reason: "Tests failing" }),
      },
    ],
  };

  const engine = new WorkflowEngine(spec, { goal: "Ship feature", resolveRole });
  const seen: WorkflowSnapshot[] = [];
  engine.subscribe((snapshot) => seen.push(snapshot));

  // Valid handoffs in implement stage
  assert.doesNotThrow(() => engine.validateHandoff("coordinator", ["worker-1", "reviewer"]));
  // Invalid handoff in implement stage
  assert.throws(() => engine.validateHandoff("worker-1", ["researcher-1"]), /does not allow handoff to "researcher-1"/);

  // Advance to review
  const first = await engine.advance();
  assert.equal(first.advanced, true);
  assert.equal(first.snapshot.currentStage, "review");
  assert.equal(first.snapshot.stages[0]?.status, "completed");
  assert.equal(first.snapshot.stages[1]?.status, "active");

  // Gate blocks forward completion
  const blocked = await engine.advance();
  assert.equal(blocked.advanced, false);
  if (!blocked.advanced) assert.equal(blocked.reason, "Tests failing");
  assert.equal(engine.snapshot().currentStage, "review");
  assert.equal(engine.snapshot().status, "active");

  // Jumping back to implement bypasses forward gate and re-opens stages
  const loopback = await engine.advance("implement");
  assert.equal(loopback.advanced, true);
  assert.equal(loopback.snapshot.currentStage, "implement");
  assert.equal(loopback.snapshot.stages[0]?.status, "active");
  assert.equal(loopback.snapshot.stages[1]?.status, "pending");

  // Advance through review once gate passes
  await engine.advance("review");
  gatePassed = true;
  const done = await engine.advance();
  assert.equal(done.advanced, true);
  assert.equal(done.snapshot.status, "completed");
  assert.equal(done.snapshot.currentStage, null);
  assert.ok(done.snapshot.stages.every((stage) => stage.status === "completed"));
  assert.equal(done.snapshot.history.length, 4);
  assert.equal(seen.length, 4);

  // Completed workflow rejects further advance
  await assert.rejects(() => engine.advance(), /already completed/);
});

test("WorkflowEngine rejects invalid specs and unknown target stages", async () => {
  assert.throws(() => new WorkflowEngine({ id: "", label: "Bad", stages: [{ id: "a", label: "A", owners: [] }] }, { goal: "G" }), /requires an id/);
  assert.throws(() => new WorkflowEngine({ id: "w", label: "Bad", stages: [] }, { goal: "G" }), /at least one stage/);
  assert.throws(
    () => new WorkflowEngine({ id: "w", label: "Dup", stages: [{ id: "a", label: "A", owners: [] }, { id: "a", label: "A2", owners: [] }] }, { goal: "G" }),
    /Duplicate or empty/,
  );

  const engine = new WorkflowEngine({ id: "w", label: "One", stages: [{ id: "only", label: "Only", owners: [] }] }, { goal: "G" });
  await assert.rejects(() => engine.advance("missing"), /Unknown workflow stage: missing/);
  await assert.rejects(() => engine.advance("only"), /already in stage: only/);
});

test("WorkflowEngine rejects concurrent advance calls while an async gate is in flight", async () => {
  let releaseGate!: () => void;
  const gatePromise = new Promise<void>((resolve) => { releaseGate = resolve; });
  const engine = new WorkflowEngine(
    {
      id: "gated",
      label: "Gated",
      stages: [
        {
          id: "first",
          label: "First",
          owners: ["worker"],
          gate: async () => {
            await gatePromise;
            return { passed: true };
          },
        },
        { id: "second", label: "Second", owners: ["reviewer"] },
      ],
    },
    { goal: "Check concurrency" },
  );

  const firstAdvance = engine.advance();
  await assert.rejects(() => engine.advance(), /transition is already in progress/);

  releaseGate();
  const result = await firstAdvance;
  assert.equal(result.advanced, true);
  assert.equal(result.snapshot.currentStage, "second");
  assert.equal(result.snapshot.history.length, 1);
});

test("WorkflowEngine preserves skipped stage outcomes across forward jumps, completion, and loopback", async () => {
  const engine = new WorkflowEngine(
    {
      id: "implement-review-verify",
      label: "Implement, review, verify",
      stages: [
        { id: "implement", label: "Implement", owners: ["worker"] },
        { id: "review", label: "Review", owners: ["reviewer"] },
        { id: "verify", label: "Verify", owners: ["worker"] },
      ],
    },
    { goal: "Ship hotfix" },
  );

  // Jump forward from implement -> verify, skipping review
  const jumped = await engine.advance("verify");
  assert.equal(jumped.advanced, true);
  assert.deepEqual(
    jumped.snapshot.stages.map((stage) => [stage.id, stage.status]),
    [["implement", "completed"], ["review", "skipped"], ["verify", "active"]],
  );

  // Looping back to review clears its skipped status and resets verify to pending
  const back = await engine.advance("review");
  assert.equal(back.advanced, true);
  assert.deepEqual(
    back.snapshot.stages.map((stage) => [stage.id, stage.status]),
    [["implement", "completed"], ["review", "active"], ["verify", "pending"]],
  );

  // Loop back to implement, then jump again and complete the workflow
  await engine.advance("implement");
  await engine.advance("verify");
  const done = await engine.advance();
  assert.equal(done.advanced, true);
  assert.equal(done.snapshot.status, "completed");
  assert.equal(done.snapshot.currentStage, null);
  assert.deepEqual(
    done.snapshot.stages.map((stage) => [stage.id, stage.status]),
    [["implement", "completed"], ["review", "skipped"], ["verify", "completed"]],
  );
});
