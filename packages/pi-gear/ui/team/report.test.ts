import assert from "node:assert/strict";
import test from "node:test";
import { formatSwarmBoardReport } from "./report.ts";

test("formatSwarmBoardReport formats idle and active team boards cleanly", () => {
  const idle = formatSwarmBoardReport({
    runId: "r1",
    teamId: "default",
    goal: "Session team collaboration",
    members: [{ id: "coordinator", role: "coordinator", status: "waiting" }],
    recentPosts: [],
  });
  assert.match(idle, /Team: Session team collaboration/);
  assert.match(idle, /Members: coordinator ○ waiting/);
  assert.match(idle, /Board: no posts yet\./);

  const active = formatSwarmBoardReport({
    runId: "r2",
    teamId: "default",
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
