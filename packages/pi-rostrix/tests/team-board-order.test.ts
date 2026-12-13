import assert from "node:assert/strict";
import test from "node:test";
import { TeamRun } from "../src/index.ts";

test("nested board mutations do not deliver snapshots out of order", () => {
  const run = new TeamRun({ goal: "Review", members: ["reviewer"] });
  const observations: string[] = [];
  run.subscribe(({ status }) => {
    if (status === "open") run.close();
  });
  run.subscribe(({ status }) => observations.push(status));

  run.addWork({ title: "Inspect diff" });

  assert.deepEqual(observations, ["open", "closed"]);
});
