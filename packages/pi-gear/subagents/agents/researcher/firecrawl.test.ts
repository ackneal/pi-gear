import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadFirecrawlApiKey } from "./firecrawl.ts";

const fixtureKey = "fixture-only-key";
const service = "fixture; $(not-a-command)";
const configWith = (firecrawl: object) => JSON.stringify({ version: 1, filesystem: { rules: [] }, firecrawl });
const envConfig = configWith({ apiKey: { source: "env", name: "CUSTOM_KEY" } });
const keychainConfig = configWith({ apiKey: { source: "keychain", service } });

for (const { name, config, env = {}, platform = "darwin", keychain = "skip", enabled = false, warns = false } of [
  { name: "missing file does not use the conventional variable", env: { FIRECRAWL_API_KEY: fixtureKey } },
  { name: "missing key entry is silent", config: configWith({}) },
  { name: "reads only the named variable", config: envConfig, env: { CUSTOM_KEY: fixtureKey }, enabled: true },
  { name: "missing explicit variable does not fall back", config: envConfig, env: { FIRECRAWL_API_KEY: fixtureKey }, warns: true },
  { name: "blank variable", config: envConfig, env: { CUSTOM_KEY: "  " }, warns: true },
  { name: "header interpolation is not accepted", config: envConfig, env: { CUSTOM_KEY: "${OTHER}" }, warns: true },
  { name: "malformed JSON", config: `{"${fixtureKey}":`, warns: true },
  { name: "unreadable config", config: "directory", warns: true },
  { name: "inline credential is invalid", config: configWith({ apiKey: fixtureKey }), warns: true },
  { name: "ambiguous source is invalid", config: configWith({ apiKey: { source: "env", name: "CUSTOM_KEY", service } }), env: { CUSTOM_KEY: fixtureKey }, warns: true },
  { name: "reads Keychain with literal service argv", config: keychainConfig, keychain: "ok", enabled: true },
  { name: "Keychain failure does not fall back or leak stderr", config: keychainConfig, env: { FIRECRAWL_API_KEY: fixtureKey }, keychain: "error", warns: true },
  { name: "Keychain on another platform", config: keychainConfig, platform: "linux", warns: true },
] satisfies { name: string; config?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; keychain?: string; enabled?: boolean; warns?: boolean }[]) {
  test(`Firecrawl config: ${name}`, (t) => {
    const agentDir = mkdtempSync(join(tmpdir(), "gear-firecrawl-"));
    t.after(() => rmSync(agentDir, { recursive: true, force: true }));
    const path = join(agentDir, "gear", "config.json");
    mkdirSync(join(agentDir, "gear"));
    writeFileSync(join(agentDir, "gear.json"), keychainConfig);
    if (config === "directory") mkdirSync(path);
    else if (config !== undefined) writeFileSync(path, config);
    const warnings: string[] = [];
    const calls: unknown[] = [];

    const key = loadFirecrawlApiKey({ agentDir, env, platform, warn: (warning) => warnings.push(warning), exec: (command, args) => {
      calls.push([command, args]);
      if (keychain === "error") throw new Error(fixtureKey);
      return `${fixtureKey}\n`;
    } });

    assert.equal(key, enabled ? fixtureKey : undefined);
    assert.deepEqual(calls, keychain === "skip" ? [] : [["/usr/bin/security", ["find-generic-password", "-w", "-s", service]]]);
    assert.equal(warnings.length, warns ? 1 : 0);
    if (warns) assert.match(warnings[0]!, /Firecrawl.*Exa/);
    assert.ok(!warnings.join().includes(fixtureKey) && !warnings.join().includes(service));
  });
}
