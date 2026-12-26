import assert from "node:assert/strict";
import test from "node:test";
import type { AccessPolicy } from "../../config/types.ts";
import { classifyNetworkRisk, evaluateNetwork, normalizeNetworkHost } from "./network.ts";

const observePolicy: AccessPolicy = {
  filesystem: { rules: [] },
  sandbox: {
    enabled: true,
    network: {
      mode: "observe",
      strictAllowlist: false,
      riskDomains: ["evil.example", "port-risk.example:443", "[2001:db8::1]:8443", "*.bad.test"],
      rules: [
        { host: "api.example.com:443", access: "allow" },
        { host: "*.example.com", access: "allow" },
        { host: "blocked.example.com", access: "deny" },
      ],
    },
  },
};

const strictPolicy: AccessPolicy = {
  ...observePolicy,
  sandbox: {
    ...observePolicy.sandbox,
    network: {
      ...observePolicy.sandbox.network,
      mode: "strict",
      strictAllowlist: true,
    },
  },
};

test("network policy honors observe/strict modes, deny precedence, normalization, and risk classification", () => {
  assert.equal(normalizeNetworkHost("API.Example.COM."), "api.example.com");
  assert.equal(normalizeNetworkHost("[::1]"), "::1");
  assert.equal(normalizeNetworkHost("[2001:0db8:0000::1]"), "2001:db8::1");

  assert.equal(evaluateNetwork(observePolicy, "api.example.com.", 443), "allow");
  assert.equal(evaluateNetwork(observePolicy, "www.example.com"), "allow");
  assert.equal(evaluateNetwork(observePolicy, "blocked.example.com."), "deny");
  assert.equal(evaluateNetwork(observePolicy, "unknown.example.net"), "allow");

  assert.equal(evaluateNetwork(strictPolicy, "www.example.com"), "allow");
  assert.equal(evaluateNetwork(strictPolicy, "unknown.example.net"), "deny");
  assert.equal(evaluateNetwork(strictPolicy, "blocked.example.com"), "deny");

  assert.equal(classifyNetworkRisk(observePolicy, "evil.example."), "known-risk");
  assert.equal(classifyNetworkRisk(observePolicy, "port-risk.example", 443), "known-risk");
  assert.equal(classifyNetworkRisk(observePolicy, "port-risk.example", 80), "unknown");
  assert.equal(classifyNetworkRisk(observePolicy, "port-risk.example"), "unknown");
  assert.equal(classifyNetworkRisk(observePolicy, "[2001:db8::1]", 8443), "known-risk");
  assert.equal(classifyNetworkRisk(observePolicy, "2001:0db8:0000::1", 8443), "known-risk");
  assert.equal(classifyNetworkRisk(observePolicy, "2001:db8::1", 443), "unknown");
  assert.equal(classifyNetworkRisk(observePolicy, "sub.bad.test"), "known-risk");
  assert.equal(classifyNetworkRisk(observePolicy, "github.com"), "unknown");
});
