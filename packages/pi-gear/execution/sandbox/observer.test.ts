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
  assert.deepEqual(observer.stats(), { retained: 200, failures: 0, allowed: 200, denied: 0, knownRisk: 0 });
});
