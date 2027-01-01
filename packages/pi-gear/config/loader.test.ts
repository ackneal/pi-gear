import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { ExtensionConfig } from "./types.ts";
import { parseExtensionConfig } from "./parse.ts";
import { evaluateFilesystem } from "../execution/policy/filesystem.ts";

const loadFrom = async (agentDir: string): Promise<ExtensionConfig> => {
  const loaderUrl = new URL("./loader.ts", import.meta.url).href;
  const script = `import { loadExtensionConfig } from ${JSON.stringify(loaderUrl)}; console.log(JSON.stringify(await loadExtensionConfig()));`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", script],
    { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } },
  );
  return JSON.parse(stdout) as ExtensionConfig;
};

test("runtime filesystem defaults include read-only Pi skills without broad /tmp grants", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gear-agent-dir-"));

  try {
    const config = await loadFrom(agentDir);
    const defaultPaths = new Set(["/tmp", "/private/tmp", join(agentDir, "skills")]);

    assert.deepEqual(
      config.filesystem.rules.filter((rule) => defaultPaths.has(rule.path)),
      [
        { path: join(agentDir, "skills"), access: "read-only", follow: true },
      ],
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("global config in ~/.pi/agent/gear takes priority over the bundled default", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gear-agent-dir-"));
  const configDir = join(agentDir, "gear");
  const globalConfig = {
    version: 1,
    filesystem: { rules: [] },
    sandbox: { network: { rules: [{ host: "global.example", access: "allow" }] } },
  };

  try {
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.json"), JSON.stringify(globalConfig));
    const loaded = await loadFrom(agentDir);

    assert.deepEqual(loaded.sandbox.network.rules, globalConfig.sandbox.network.rules);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

const updateModesIn = async (agentDir: string, update: Record<string, unknown>): Promise<ExtensionConfig> => {
  const loaderUrl = new URL("./loader.ts", import.meta.url).href;
  const script = `import { updateSandboxModes } from ${JSON.stringify(loaderUrl)}; console.log(JSON.stringify(await updateSandboxModes(${JSON.stringify(update)})));`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", script],
    { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } },
  );
  return JSON.parse(stdout) as ExtensionConfig;
};

const appendFsRuleTo = async (agentDir: string, rule: { path: string; access: string; source?: string }): Promise<ExtensionConfig> => {
  const loaderUrl = new URL("./loader.ts", import.meta.url).href;
  const script = `import { appendAllowedFilesystemRule } from ${JSON.stringify(loaderUrl)}; console.log(JSON.stringify(await appendAllowedFilesystemRule(${JSON.stringify(rule)})));`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", script],
    { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } },
  );
  return JSON.parse(stdout) as ExtensionConfig;
};

test("appendAllowedFilesystemRule normalizes path, avoids duplicates, and upgrades access", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gear-agent-dir-"));

  try {
    const updated = await appendFsRuleTo(agentDir, { path: "~/Developer/other-project/**", access: "read-only" });
    const rule = updated.filesystem.rules.find((r) => r.path === "~/Developer/other-project/**");
    assert.equal(rule?.access, "read-only");

    const upgraded = await appendFsRuleTo(agentDir, { path: "~/Developer/other-project/**", access: "read-write" });
    const matching = upgraded.filesystem.rules.filter((r) => r.path === "~/Developer/other-project/**");
    assert.equal(matching.length, 1);
    assert.equal(matching[0]?.access, "read-write");

    const retained = await appendFsRuleTo(agentDir, { path: "~/Developer/other-project/**", access: "read-only" });
    const finalMatching = retained.filesystem.rules.filter((r) => r.path === "~/Developer/other-project/**");
    assert.equal(finalMatching.length, 1);
    assert.equal(finalMatching[0]?.access, "read-write");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("updateSandboxModes persists sandbox/network/external modes while preserving rules", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gear-agent-dir-"));

  try {
    const updated = await updateModesIn(agentDir, {
      enabled: false,
      networkMode: "strict",
      externalRead: "deny",
      externalWrite: "deny",
    });
    assert.equal(updated.sandbox.enabled, false);
    assert.equal(updated.sandbox.network.mode, "strict");
    assert.equal(updated.sandbox.network.strictAllowlist, true);
    assert.equal(updated.filesystem.externalRead, "deny");
    assert.equal(updated.filesystem.externalWrite, "deny");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("appendAllowedFilesystemRule rejects invalid rule without modifying file on disk", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gear-agent-dir-"));

  try {
    const configPath = join(agentDir, "gear", "config.json");
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({ version: 1, filesystem: { rules: [] } }), "utf8");

    await assert.rejects(async () => {
      await appendFsRuleTo(agentDir, { path: "/some/path", access: "invalid-access" });
    });

    const onDisk = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(onDisk, { version: 1, filesystem: { rules: [] } });
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("appendAllowedFilesystemRule refuses to overwrite an existing explicit deny rule", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gear-agent-dir-"));

  try {
    const configPath = join(agentDir, "gear", "config.json");
    await mkdir(dirname(configPath), { recursive: true });
    const initial = { version: 1, filesystem: { rules: [{ path: "/secret/file.txt", access: "deny" }] } };
    await writeFile(configPath, JSON.stringify(initial), "utf8");

    await assert.rejects(
      () => appendFsRuleTo(agentDir, { path: "/secret/file.txt", access: "read-write" }),
      /explicit deny/,
    );

    const onDisk = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(onDisk, initial);

    await assert.rejects(
      () => appendFsRuleTo(agentDir, { path: join(agentDir, "auth.json"), access: "read-only" }),
      /explicit deny/,
    );
    await assert.rejects(
      () => appendFsRuleTo(agentDir, { path: `${agentDir}/**`, access: "read-only", source: "approval" }),
      /explicit deny/,
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("bundled onboarding policy protects sensitive files and permits global skill reads only", async () => {
  const raw = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const schema = JSON.parse(await readFile(new URL("../config.schema.json", import.meta.url), "utf8"));
  assert.equal(raw.$schema, schema.$id);
  assert.match(raw.$schema, /\/packages\/pi-gear\/config\.schema\.json$/);
  const config = parseExtensionConfig(raw);
  const cwd = join(tmpdir(), "gear-workspace");
  for (const file of ["SKILL.md", "references/guide.md"]) {
    const path = join(homedir(), ".agents/skills/example", file);
    assert.equal(evaluateFilesystem(config, cwd, path, "read"), "allow");
    assert.equal(evaluateFilesystem(config, cwd, path, "write"), "deny");
  }
  assert.equal(evaluateFilesystem(config, cwd, join(homedir(), ".agents/other"), "read"), "ask");
  assert.equal(evaluateFilesystem(config, cwd, join(homedir(), ".agents/skills/example/.env"), "read"), "deny");
  assert.equal(evaluateFilesystem(config, cwd, join(cwd, ".env"), "read"), "deny");
  assert.ok(config.sandbox.network.rules.some(rule => rule.access === "deny"));
  assert.ok(config.sandbox.network.riskDomains?.length);
});
