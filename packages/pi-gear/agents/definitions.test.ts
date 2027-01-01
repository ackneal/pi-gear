import assert from "node:assert/strict";
import test from "node:test";
import { builtinAgentDefinitions } from "./definitions.ts";
import { AgentRegistry, AgentResolver, isAgentToolAllowed } from "pi-rostrix";

test("Gear profiles are valid and can be registered and resolved by Rostrix", () => {
  const registry = new AgentRegistry();

  for (const profile of builtinAgentDefinitions()) {
    registry.register(profile);
  }

  assert.equal(registry.list().length, 3);

  const resolver = new AgentResolver(registry);
  const resolvedWorker = resolver.resolve("gear:worker");
  assert.equal(resolvedWorker.id, "gear:worker");
  assert.equal(resolvedWorker.inheritSystemPrompt, "all");
  assert.equal(resolvedWorker.systemPrompt, undefined);
  assert.match(resolvedWorker.appendPrompt ?? "", /only the delegated scope/);
  assert.equal(resolvedWorker.contextFiles?.inherit, "all");
  assert.equal(resolvedWorker.skills?.inherit, "user");
  assert.ok(resolvedWorker.allowedTools?.includes("read"));
  assert.ok(resolvedWorker.allowedTools?.includes("edit"));
  assert.deepEqual([...resolvedWorker.supervision.wakeOn], ["completed", "failed", "stalled"]);
  assert.equal(resolvedWorker.extensions?.inherit, "user");

  const resolvedReviewer = resolver.resolve("gear:reviewer");
  assert.equal(resolvedReviewer.id, "gear:reviewer");
  assert.equal(resolvedReviewer.inheritSystemPrompt, "all");
  assert.equal(resolvedReviewer.systemPrompt, undefined);
  assert.match(resolvedReviewer.appendPrompt ?? "", /only the requested scope/);
  assert.equal(resolvedReviewer.contextFiles?.inherit, "all");
  assert.equal(resolvedReviewer.skills?.inherit, "user");
  assert.ok(resolvedReviewer.deniedTools.includes("edit"));
  assert.ok(resolvedReviewer.deniedTools.includes("write"));
  assert.deepEqual([...resolvedReviewer.supervision.wakeOn], ["completed", "failed", "stalled"]);
  assert.equal(resolvedReviewer.extensions?.inherit, "user");

  const resolvedResearcher = resolver.resolve("gear:researcher");
  assert.equal(resolvedResearcher.id, "gear:researcher");
  assert.equal(resolvedResearcher.inheritSystemPrompt, "none");
  assert.match(resolvedResearcher.systemPrompt ?? "", /only the delegated question/);
  assert.equal(resolvedResearcher.appendPrompt, undefined);
  assert.equal(resolvedResearcher.contextFiles?.inherit, "user");
  assert.equal(resolvedResearcher.skills?.inherit, "user");
  assert.deepEqual([...resolvedResearcher.supervision.wakeOn], ["completed", "failed", "stalled"]);
  assert.equal(resolvedResearcher.extensions?.inherit, "user");
});

test("only sandboxed reviewers can run Bash, while workers retain Bash", () => {
  for (const enabled of [false, true]) {
    const registry = new AgentRegistry();
    for (const profile of builtinAgentDefinitions(undefined, enabled)) registry.register(profile);
    const resolver = new AgentResolver(registry);
    const reviewer = resolver.resolve("gear:reviewer");
    assert.equal(isAgentToolAllowed("bash", reviewer), enabled);
    assert.ok(isAgentToolAllowed("read", reviewer));
    assert.ok(isAgentToolAllowed("bash", resolver.resolve("gear:worker")));
    assert.equal(isAgentToolAllowed("bash", resolver.resolve("gear:researcher")), false);
  }
});
