import assert from "node:assert/strict";
import test from "node:test";
import type { SwarmStatusSnapshot } from "../../subagents/swarm.ts";
import { formatSwarmBoardReport, formatSwarmStatusLine } from "./swarm-status.ts";

test("formatSwarmStatusLine stays hidden when idle and renders live teammates and workflow stage", () => {
  const cases: Array<{ name: string; snapshot: SwarmStatusSnapshot; expected: string | undefined }> = [
    {
      name: "coordinator only without workflow",
      snapshot: {
        runId: "r1",
        goal: "Session",
        members: [{ id: "coordinator", role: "coordinator", status: "waiting" }],
        recentPosts: [],
      },
      expected: undefined,
    },
    {
      name: "parallel teammates without workflow",
      snapshot: {
        runId: "r2",
        goal: "Parallel",
        members: [
          { id: "coordinator", role: "coordinator", status: "waiting" },
          { id: "worker-1", role: "worker", status: "active" },
          { id: "worker-2", role: "worker", status: "waiting" },
          { id: "researcher", role: "researcher", status: "retired" },
        ],
        recentPosts: [],
      },
      expected: "Team · worker-1 ● · worker-2 ○ · researcher ×",
    },
    {
      name: "active workflow with teammates",
      snapshot: {
        runId: "r3",
        goal: "Ship",
        members: [
          { id: "coordinator", role: "coordinator", status: "waiting" },
          { id: "worker-1", role: "worker", status: "waiting" },
          { id: "reviewer", role: "reviewer", status: "active" },
        ],
        workflow: {
          workflowId: "implement-review",
          label: "Implement and review",
          goal: "Ship",
          status: "active",
          currentStage: "review",
          stages: [],
          history: [],
        },
        recentPosts: [],
      },
      expected: "Team [implement-review: review] · worker-1 ○ · reviewer ●",
    },
    {
      name: "completed workflow",
      snapshot: {
        runId: "r4",
        goal: "Ship",
        members: [{ id: "coordinator", role: "coordinator", status: "waiting" }],
        workflow: {
          workflowId: "fix-verify",
          label: "Fix and verify",
          goal: "Ship",
          status: "completed",
          currentStage: null,
          stages: [],
          history: [],
        },
        recentPosts: [],
      },
      expected: "Team [fix-verify: done]",
    },
  ];

  for (const current of cases) {
    assert.equal(formatSwarmStatusLine(current.snapshot), current.expected, current.name);
  }
});

test("formatSwarmBoardReport formats idle and active team boards cleanly", () => {
  const idle = formatSwarmBoardReport({
    runId: "r1",
    goal: "Session team collaboration",
    members: [{ id: "coordinator", role: "coordinator", status: "waiting" }],
    recentPosts: [],
  });
  assert.match(idle, /Team: Session team collaboration/);
  assert.match(idle, /Members: coordinator ○ waiting/);
  assert.match(idle, /Board: no posts yet\./);

  const active = formatSwarmBoardReport({
    runId: "r2",
    goal: "Fix auth",
    members: [
      { id: "coordinator", role: "coordinator", status: "waiting" },
      { id: "worker-1", role: "worker", status: "active" },
    ],
    workflow: {
      workflowId: "implement-review",
      label: "Implement and review",
      goal: "Fix auth",
      status: "active",
      currentStage: "implement",
      stages: [],
      history: [],
    },
    recentPosts: [
      {
        sequence: 1,
        author: "coordinator",
        createdAt: 1,
        summary: "Implement token refresh",
        assign: ["worker-1"],
        refs: [],
        detailRef: "ref-1",
      },
    ],
  });
  assert.match(active, /Team Workflow: implement-review \(implement\)/);
  assert.match(active, /#1 coordinator -> worker-1: Implement token refresh \[ref: ref-1\]/);
});
