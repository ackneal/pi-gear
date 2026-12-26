import assert from "node:assert/strict";
import test from "node:test";
import { SecurityObserver } from "./observer.ts";

test("SecurityObserver bounds retained events and rate-limits host alerts", () => {
  const observer = new SecurityObserver();
  for (let i = 0; i < 250; i += 1) {
    observer.record({
      workspace: "/ws",
      destination: `host-${i}.example`,
      port: 443,
      decision: "allow",
      source: "callback",
      risk: "unknown",
    });
  }
  const recent = observer.recent(300);
  assert.equal(recent.length, 200);
  assert.equal(recent[0]?.destination, "host-50.example");
  assert.equal(observer.shouldAlertHost("evil.example"), true);
  assert.equal(observer.shouldAlertHost("EVIL.EXAMPLE"), false);
  const stats = observer.stats();
  assert.equal(stats.retained, 200);
  assert.equal(stats.allowed, 200);
  assert.equal(stats.denied, 0);
  assert.equal(stats.knownRisk, 0);
  assert.equal(stats.hosts?.unknown.length, 20);
  assert.equal(stats.hosts?.unknown[0], "host-230.example");
  assert.equal(stats.hosts?.unknown[19], "host-249.example");
  assert.deepEqual(stats.hosts?.knownRisk, []);
  assert.deepEqual(stats.hosts?.denied, []);
});

test("SecurityObserver groups deduplicated hosts by denied, known-risk, and unknown", () => {
  const observer = new SecurityObserver();
  observer.record({ workspace: "/ws", destination: "api.example.com", port: 443, decision: "allow", source: "callback", risk: "unknown" });
  observer.record({ workspace: "/ws", destination: "api.example.com", port: 443, decision: "allow", source: "callback", risk: "unknown" });
  observer.record({ workspace: "/ws", destination: "pastebin.com", port: 443, decision: "allow", source: "callback", risk: "known-risk" });
  observer.record({ workspace: "/ws", destination: "blocked.example", port: 443, decision: "deny", source: "callback", risk: "unknown" });
  observer.record({ workspace: "/ws", decision: "deny", source: "execution", reason: "unavailable" });

  const stats = observer.stats();
  assert.equal(stats.retained, 5);
  assert.equal(stats.allowed, 3);
  assert.equal(stats.denied, 2);
  assert.equal(stats.knownRisk, 1);
  assert.deepEqual(stats.hosts, {
    knownRisk: ["pastebin.com"],
    unknown: ["api.example.com"],
    denied: ["blocked.example"],
  });
});
