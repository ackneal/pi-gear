import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { AccessPolicy } from "../../config/types.ts";
import { createEffectiveSandboxConfig, createSandboxConfig, normalizeTempAlias, resolveRuntimeTempDir } from "./config.ts";

const policy: AccessPolicy = {
  filesystem: {
    rules: [{ path: "/tmp/**", access: "read-write", follow: true }],
  },
  sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
};

test("follow rules add canonical paths to the sandbox boundary", { skip: process.platform !== "darwin" }, async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-gear-config-"));

  try {
    const config = await createEffectiveSandboxConfig(workspace, policy);
    const canonicalTmp = await realpath("/tmp");

    // The /tmp alias is canonicalized to its macOS target before policy building.
    assert.ok(config.filesystem.allowWrite?.includes(`${canonicalTmp}/**`));
    assert.ok(!config.filesystem.allowWrite?.includes("/tmp/**"));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("follow rules map read-only and deny access to sandbox write and read boundaries", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-gear-config-"));
  const writable = "/tmp/pi-gear-follow-write";
  const readonly = "/tmp/pi-gear-follow-readonly";
  const denied = "/tmp/pi-gear-follow-deny";
  const followPolicy: AccessPolicy = {
    filesystem: {
      rules: [
        { path: `${writable}/**`, access: "read-write", follow: true },
        { path: `${readonly}/**`, access: "read-only", follow: true },
        { path: `${denied}/**`, access: "deny", follow: true },
      ],
    },
    sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
  };

  try {
    await Promise.all([mkdir(writable), mkdir(readonly), mkdir(denied)]);
    const config = await createEffectiveSandboxConfig(workspace, followPolicy);
    const [canonicalWritable, canonicalReadonly, canonicalDenied] = await Promise.all([
      realpath(writable),
      realpath(readonly),
      realpath(denied),
    ]);

    assert.ok(config.filesystem.allowWrite?.includes(`${canonicalWritable}/**`));
    assert.ok(config.filesystem.denyWrite?.includes(`${canonicalReadonly}/**`));
    assert.ok(config.filesystem.denyRead?.includes(`${canonicalDenied}/**`));
    assert.ok(!config.filesystem.allowWrite?.includes(`${canonicalReadonly}/**`));
  } finally {
    await Promise.all([
      rm(writable, { recursive: true, force: true }),
      rm(readonly, { recursive: true, force: true }),
      rm(denied, { recursive: true, force: true }),
    ]);
    await rm(workspace, { recursive: true, force: true });
  }
});

const barePolicy: AccessPolicy = {
  filesystem: { rules: [] },
  sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
};

const tmpOptInPolicy: AccessPolicy = {
  ...barePolicy,
  filesystem: { ...barePolicy.filesystem, rules: [{ path: "/tmp/**", access: "read-write", follow: true }] },
};

test("sandbox network policy maps strict allowlist behavior", () => {
  const config = createSandboxConfig("/workspace", {
    filesystem: { rules: [] },
    sandbox: {
      enabled: true,
      network: {
        strictAllowlist: true,
        rules: [
          { host: "allowed.example", access: "allow" },
          { host: "denied.example", access: "deny" },
        ],
      },
    },
  });

  assert.equal(config.network.strictAllowlist, true);
  assert.deepEqual(config.network.allowedDomains, ["allowed.example"]);
  assert.deepEqual(config.network.deniedDomains, ["denied.example"]);
});

test("the OS temp dir becomes a runtime writable root", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-gear-tmpdir-"));
  try {
    const { path } = await resolveRuntimeTempDir({ source: async () => tempRoot });
    assert.equal(path, await realpath(tempRoot));

    // getconf-style trailing slash resolves to the same canonical directory.
    const slashed = await resolveRuntimeTempDir({ source: async () => `${tempRoot}/` });
    assert.equal(slashed.path, path);

    const workspace = join(tempRoot, "workspace");
    const config = createSandboxConfig(workspace, barePolicy, { tempDir: path });

    // A bare directory entry grants the whole subtree, mirroring how the workspace root works.
    assert.deepEqual(config.filesystem.allowWrite, [normalizeTempAlias(workspace), path]);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("only the OS temp dir root is writable among its siblings", async () => {
  const parent = await mkdtemp(join(tmpdir(), "pi-gear-siblings-"));
  const tempRoot = join(parent, "current");
  const sibling = join(parent, "other");
  await Promise.all([mkdir(tempRoot), mkdir(sibling)]);
  try {
    const { path } = await resolveRuntimeTempDir({ source: async () => tempRoot });
    assert.ok(path);
    const config = createSandboxConfig("/workspace", barePolicy, { tempDir: path });

    // Only the exact current-process temp root appears; sibling temp roots stay out.
    const canonicalParent = await realpath(parent);
    const parentEntries = config.filesystem.allowWrite?.filter((entry) => typeof entry === "string" && entry.startsWith(canonicalParent)) ?? [];
    assert.deepEqual(parentEntries, [path]);
    assert.ok(!config.filesystem.allowWrite?.includes(sibling));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("/tmp is not writable unless configured", () => {
  const config = createSandboxConfig("/workspace", barePolicy);
  assert.ok(!config.filesystem.allowWrite?.includes("/tmp"));
  assert.ok(!config.filesystem.allowWrite?.includes("/private/tmp"));
});

test("weaker network isolation is enabled by default for macOS Go TLS verification", () => {
  const config = createSandboxConfig("/workspace", barePolicy);
  assert.equal(config.enableWeakerNetworkIsolation, true);
});

test("configured /tmp access canonicalizes to /private/tmp", { skip: process.platform !== "darwin" }, () => {
  const config = createSandboxConfig("/workspace", tmpOptInPolicy);
  assert.ok(config.filesystem.allowWrite?.includes("/private/tmp/**"));
  assert.ok(!config.filesystem.allowWrite?.includes("/tmp/**"));
});

test("canonical /private/tmp selectors deduplicate against configured /tmp", () => {
  const privateTmpPolicy: AccessPolicy = {
    ...barePolicy,
    filesystem: {
      ...barePolicy.filesystem,
      rules: [{ path: "/private/tmp/**", access: "read-write" }],
    },
  };
  const config = createSandboxConfig("/workspace", privateTmpPolicy);
  assert.ok(config.filesystem.allowWrite?.includes("/private/tmp/**"));
  assert.equal(config.filesystem.allowWrite?.filter((entry) => entry === "/private/tmp/**").length, 1);
});

test("non-darwin has no implicit temp exception", async () => {
  const result = await resolveRuntimeTempDir({ platform: "linux" });
  assert.deepEqual(result, {});
});

test("darwin resolves the OS temp dir without an injected source", { skip: process.platform !== "darwin" }, async () => {
  const expected = (await promisify(execFile)("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"])).stdout.trim().replace(/\/+$/, "");
  const { path } = await resolveRuntimeTempDir();
  assert.equal(path, await realpath(expected));
});

test("temp dir resolution skips invalid values with a warning", async () => {
  const notADirectory = await mkdtemp(join(tmpdir(), "pi-gear-invalid-"));
  const filePath = join(notADirectory, "file.txt");
  await writeFile(filePath, "x");

  const cases: readonly {
    readonly name: string;
    readonly value?: string;
    readonly expectedWarning?: RegExp;
  }[] = [
    { name: "unset behaves like no temp dir" },
    { name: "blank behaves like unset", value: "" },
    { name: "whitespace-only behaves like unset", value: "   " },
    { name: "relative path", value: "relative/tmp", expectedWarning: /absolute/ },
    { name: "missing directory", value: join(notADirectory, "does-not-exist"), expectedWarning: /.+/ },
    { name: "not a directory", value: filePath, expectedWarning: /not a directory/ },
  ];

  try {
    for (const { name, value, expectedWarning } of cases) {
      const result = await resolveRuntimeTempDir({ source: async () => value });
      assert.equal(result.path, undefined, name);
      if (expectedWarning !== undefined) assert.match(result.warning ?? "", expectedWarning, name);
      else assert.equal(result.warning, undefined, name);
    }
  } finally {
    await rm(notADirectory, { recursive: true, force: true });
  }
});

test("/tmp alias normalizes to /private/tmp on darwin only", async () => {
  const aliasCases: readonly (readonly [string, NodeJS.Platform, string])[] = [
    ["/tmp", "darwin", "/private/tmp"],
    ["/tmp/nested", "darwin", "/private/tmp/nested"],
    ["/private/tmp", "darwin", "/private/tmp"],
    ["/workspace", "darwin", "/workspace"],
    ["/tmp", "linux", "/tmp"],
  ];

  for (const [input, platform, expected] of aliasCases) {
    assert.equal(normalizeTempAlias(input, platform), expected, `${input} on ${platform}`);
  }

  // A missing aliased path must surface the canonical spelling in its warning.
  const aliased = await resolveRuntimeTempDir({ platform: "darwin", source: async () => "/tmp/pi-gear-alias" });
  assert.equal(aliased.path, undefined);
  assert.match(aliased.warning ?? "", /private\/tmp/);
});

test("a failing temp dir source degrades to a warning", async () => {
  const failed = await resolveRuntimeTempDir({
    source: async () => {
      throw new Error("getconf exploded");
    },
  });
  assert.equal(failed.path, undefined);
  assert.match(failed.warning ?? "", /getconf exploded/);
});

test("createSandboxConfig compiles explicit secret denyRead, default-deny write, external protected patterns, and readOnly mode", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gear-resource-config-")));
  const workspace = join(root, "workspace");
  const external = join(root, "external");
  try {
    await Promise.all([mkdir(workspace), mkdir(external)]);
    const resourcePolicy: AccessPolicy = {
      filesystem: {
        rules: [
          { path: "**/.env", access: "deny" },
          { path: "**/*.key", access: "deny" },
          { path: `${external}/**`, access: "read-write" },
        ],
      },
      sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
    };

    const rw = createSandboxConfig(workspace, resourcePolicy, { tempDir: join(root, "scratch") });
    assert.ok(!rw.filesystem.denyRead?.includes("/"));
    assert.deepEqual(rw.filesystem.allowRead, []);
    assert.ok(rw.filesystem.denyRead?.includes("/**/.env"));
    assert.ok(rw.filesystem.denyWrite?.includes("/**/*.key"));
    assert.ok(rw.filesystem.denyRead?.includes(`${external}/**/.env`));
    assert.ok(rw.filesystem.denyWrite?.includes(`${external}/**/*.key`));
    assert.ok(rw.filesystem.denyWrite?.includes("/tmp/claude"));

    const rootDeny = createSandboxConfig(workspace, {
      filesystem: {
        rules: [
          { path: "/", access: "deny" },
          { path: `${external}/**`, access: "read-write" },
        ],
      },
      sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
    });
    assert.deepEqual(rootDeny.filesystem.allowWrite, []);

    const ro = createSandboxConfig(workspace, resourcePolicy, { tempDir: join(root, "scratch"), readOnly: true });
    assert.deepEqual(ro.filesystem.allowWrite, [join(root, "scratch")]);
    assert.ok(ro.filesystem.denyWrite?.includes(workspace));

    // Glob deny rules strip matching allowWrite entries so SRT cannot carve them out.
    const carveOutPolicy: AccessPolicy = {
      filesystem: {
        rules: [
          { path: "**/.env", access: "deny" },
          { path: `${external}/*.conf`, access: "deny" },
          { path: `${workspace}/.env`, access: "read-write" },
          { path: `${external}/.env`, access: "read-write" },
          { path: `${external}/secret.conf`, access: "read-write" },
        ],
      },
      sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
    };
    const carveOut = createSandboxConfig(workspace, carveOutPolicy);
    assert.deepEqual(carveOut.filesystem.allowRead, []);
    assert.ok(!carveOut.filesystem.allowWrite?.includes(`${workspace}/.env`));
    assert.ok(!carveOut.filesystem.allowWrite?.includes(`${external}/.env`));
    assert.ok(!carveOut.filesystem.allowWrite?.includes(`${external}/secret.conf`));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createEffectiveSandboxConfig excludes symlink-followed targets covered by explicit deny rules", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-gear-follow-deny-")));
  const workspace = join(root, "workspace");
  const allowedTarget = join(root, "allowed-target");
  const deniedTarget = join(root, "denied-target");
  try {
    await Promise.all([mkdir(workspace), mkdir(allowedTarget), mkdir(deniedTarget)]);
    await Promise.all([
      symlink(allowedTarget, join(workspace, "link-allowed")),
      symlink(deniedTarget, join(workspace, "link-denied")),
    ]);

    const effective = await createEffectiveSandboxConfig(workspace, {
      filesystem: {
        rules: [
          { path: `${workspace}/link-allowed`, access: "read-write", follow: true },
          { path: `${workspace}/link-denied`, access: "read-write", follow: true },
          { path: `${deniedTarget}/**`, access: "deny" },
        ],
      },
      sandbox: { enabled: true, network: { rules: [], strictAllowlist: false } },
    });

    assert.ok(effective.filesystem.allowWrite?.includes(allowedTarget));
    assert.ok(!effective.filesystem.allowWrite?.includes(deniedTarget));
    assert.ok(effective.filesystem.denyWrite?.includes(`${deniedTarget}/**`));
    assert.ok(effective.filesystem.denyRead?.includes(`${deniedTarget}/**`));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
