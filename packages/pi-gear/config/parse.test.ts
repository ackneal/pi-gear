import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SOUND_NAME_PATTERN } from "./types.ts";
import test from "node:test";
import { parseExtensionConfig } from "./parse.ts";

const validConfig = (): unknown => ({
  version: 1,
  filesystem: { rules: [] },
});

test("sandbox defaults to enabled, accepts explicit values, and accepts schema metadata", () => {
  const cases = [
    { input: validConfig(), enabled: true, strictAllowlist: false, schema: undefined },
    { input: { ...validConfig() as object, sandbox: { enabled: true } }, enabled: true, strictAllowlist: false, schema: undefined },
    { input: { ...validConfig() as object, sandbox: { enabled: false } }, enabled: false, strictAllowlist: false, schema: undefined },
    { input: { ...validConfig() as object, sandbox: { network: { strictAllowlist: true } } }, enabled: true, strictAllowlist: true, schema: undefined },
    { input: { ...validConfig() as object, sandbox: { network: { strictAllowlist: false } } }, enabled: true, strictAllowlist: false, schema: undefined },
    {
      input: { ...validConfig() as object, $schema: "https://example.com/config.schema.json" },
      enabled: true,
      strictAllowlist: false,
      schema: "https://example.com/config.schema.json",
    },
  ] as const;

  for (const entry of cases) {
    const config = parseExtensionConfig(entry.input);
    assert.equal(config.sandbox.enabled, entry.enabled);
    assert.equal(config.sandbox.network.strictAllowlist, entry.strictAllowlist);
    assert.equal(config.$schema, entry.schema);
  }
});

test("configuration parsing fails closed for invalid shapes and unsafe selectors", () => {
  assert.throws(() => parseExtensionConfig({}), /Invalid policy configuration/);
  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    filesystem: { rules: [{ path: "../secret", access: "deny" }] },
  }), /Invalid policy configuration/);
  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    network: { rules: [] },
  }), /invalid keys/);
  assert.throws(() => parseExtensionConfig({ ...validConfig() as object, unknown: true }), /invalid keys/);
  assert.throws(() => parseExtensionConfig({ ...validConfig() as object, sandbox: { enabled: "yes" } }), /sandbox.enabled/);
  assert.throws(() => parseExtensionConfig({ ...validConfig() as object, sandbox: { extra: true } }), /invalid keys/);
  assert.throws(() => parseExtensionConfig({ ...validConfig() as object, sandbox: { network: { strictAllowlist: "yes" } } }), /strictAllowlist/);
  assert.throws(() => parseExtensionConfig({ ...validConfig() as object, sandbox: { network: { extra: true } } }), /invalid keys/);
  assert.throws(() => parseExtensionConfig({ ...validConfig() as object, $schema: 1 }), /\$schema/);
});

test("configuration errors identify unknown and missing keys", () => {
  const cases = [
    {
      input: { version: 1, filesystem: { rules: [] }, unknownKey: {} },
      message: 'Invalid policy configuration: config has invalid keys: unknown "unknownKey"',
    },
    {
      input: { version: 1, filesystem: {} },
      message: 'Invalid policy configuration: filesystem has invalid keys: missing "rules"',
    },
    {
      input: { version: 1, filesystem: { rule: [] } },
      message: 'Invalid policy configuration: filesystem has invalid keys: unknown "rule"; missing "rules"',
    },
  ];

  for (const { input, message } of cases) {
    assert.throws(() => parseExtensionConfig(input), { message });
  }
});

test("LSP configuration is optional, applies defaults, and is deeply frozen", () => {
  const withoutLsp = parseExtensionConfig(validConfig());
  assert.equal(withoutLsp.lsp, undefined);

  const config = parseExtensionConfig({
    ...validConfig() as object,
    lsp: {
      servers: [{
        extensions: [".ts", ".tsx"],
        languageIds: { ".ts": "typescript", ".tsx": "typescriptreact" },
        command: ["typescript-language-server", "--stdio"],
      }],
    },
  });

  assert.deepEqual(config.lsp, {
    servers: [{
      extensions: [".ts", ".tsx"],
      languageIds: { ".ts": "typescript", ".tsx": "typescriptreact" },
      command: ["typescript-language-server", "--stdio"],
    }],
    idleTimeoutMinutes: 15,
  });
  assert.ok(Object.isFrozen(config.lsp));
  assert.ok(Object.isFrozen(config.lsp?.servers));
  assert.ok(Object.isFrozen(config.lsp?.servers[0]));
  assert.ok(Object.isFrozen(config.lsp?.servers[0]?.extensions));
  assert.ok(Object.isFrozen(config.lsp?.servers[0]?.languageIds));
  assert.ok(Object.isFrozen(config.lsp?.servers[0]?.command));

  const disabledTimeout = parseExtensionConfig({
    ...validConfig() as object,
    lsp: { servers: [], idleTimeoutMinutes: 0 },
  });
  assert.equal(disabledTimeout.lsp?.idleTimeoutMinutes, 0);
});

test("LSP configuration rejects invalid server entries", () => {
  const validServer = {
    extensions: [".ts"],
    languageIds: { ".ts": "typescript" },
    command: ["server"],
  };
  const withServer = (server: unknown): unknown => ({
    ...validConfig() as object,
    lsp: { servers: [server] },
  });

  const invalidServers: readonly unknown[] = [
    { ...validServer, extensions: [] },
    { ...validServer, command: [] },
    { ...validServer, extensions: [""] },
    { ...validServer, extensions: ["ts"], languageIds: { ts: "typescript" } },
    { ...validServer, extensions: [".ts/x"], languageIds: { ".ts/x": "typescript" } },
    { ...validServer, command: [""] },
    { ...validServer, args: [] },
    { extensions: [".ts"], command: ["server"] },
    { ...validServer, languageIds: {} },
    { ...validServer, languageIds: { ".ts": "typescript", ".tsx": "typescriptreact" } },
    { ...validServer, languageIds: { ".ts": "" } },
    { ...validServer, languageIds: [] },
  ];
  for (const server of invalidServers) {
    assert.throws(() => parseExtensionConfig(withServer(server)), /Invalid policy configuration/);
  }
});

test("LSP configuration rejects duplicate extensions, invalid timeouts, and extra keys", () => {
  for (const servers of [
    [{ extensions: [".ts", ".ts"], languageIds: { ".ts": "typescript" }, command: ["server"] }],
    [
      { extensions: [".ts"], languageIds: { ".ts": "typescript" }, command: ["first-server"] },
      { extensions: [".ts"], languageIds: { ".ts": "typescript" }, command: ["second-server"] },
    ],
  ]) {
    assert.throws(() => parseExtensionConfig({
      ...validConfig() as object,
      lsp: { servers },
    }), /duplicate extension \.ts/);
  }

  for (const idleTimeoutMinutes of [-1, 35_792, "15", null, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => parseExtensionConfig({
      ...validConfig() as object,
      lsp: { servers: [], idleTimeoutMinutes },
    }), /idleTimeoutMinutes/);
  }

  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    lsp: { servers: [], unknown: true },
  }), /invalid keys/);
});

test("network mode, riskDomains, and allowUnixSockets enforce strict validation", () => {
  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    sandbox: { network: { mode: "observe", strictAllowlist: true } },
  }), /cannot contradict/);

  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    sandbox: { network: { riskDomains: ["not a valid host!"] } },
  }), /valid host pattern/);

  for (const invalidHost of ["[::1", "[::1]:0", "[::1]:70000", "[127.0.0.1]:443", "[example.com]", "*.127.0.0.1", "2001:db8::2", "2001:db8::zzz"]) {
    assert.throws(() => parseExtensionConfig({
      ...validConfig() as object,
      sandbox: { network: { rules: [{ host: invalidHost, access: "allow" }] } },
    }), /host is invalid/, invalidHost);
  }

  const ipv6Parsed = parseExtensionConfig({
    ...validConfig() as object,
    sandbox: {
      network: {
        mode: "strict",
        riskDomains: ["[2001:db8::1]:8443", "evil.example:443"],
        rules: [
          { host: "[2001:db8::1]:443", access: "allow" },
          { host: "[::1]", access: "allow" },
          { host: "127.0.0.1:8080", access: "allow" },
        ],
      },
    },
  });
  assert.deepEqual(ipv6Parsed.sandbox.network.rules.map((r) => r.host), [
    "[2001:db8::1]:443",
    "[::1]",
    "127.0.0.1:8080",
  ]);
  assert.deepEqual(ipv6Parsed.sandbox.network.riskDomains, ["[2001:db8::1]:8443", "evil.example:443"]);

  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    sandbox: { network: { allowUnixSockets: ["relative.sock"] } },
  }), /absolute or ~\/ literal path/);

  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    sandbox: { network: { allowUnixSockets: ["/tmp/*.sock"] } },
  }), /absolute or ~\/ literal path/);

  const parsed = parseExtensionConfig({
    ...validConfig() as object,
    sandbox: {
      network: {
        mode: "strict",
        strictAllowlist: true,
        riskDomains: ["pastebin.com", "*.ngrok.io"],
        allowUnixSockets: ["/tmp/app.sock"],
        allowLocalPorts: [3000],
        allowLocalBinding: false,
      },
    },
    filesystem: { externalRead: "deny", externalWrite: "deny", rules: [] },
  });
  assert.equal(parsed.sandbox.network.mode, "strict");
  assert.equal(parsed.filesystem.externalRead, "deny");
  assert.equal(parsed.filesystem.externalWrite, "deny");
});

test("filesystem rules accept an optional boolean follow flag", () => {
  const withFollow = parseExtensionConfig({
    ...validConfig() as object,
    filesystem: {
      rules: [{ path: "~/.pi/agent/skills/**", access: "read-only", follow: true }],
    },
  });
  assert.equal(withFollow.filesystem.rules[0]?.follow, true);

  const withoutFollow = parseExtensionConfig({
    ...validConfig() as object,
    filesystem: {
      rules: [{ path: "src/**", access: "read-only" }],
    },
  });
  assert.equal(withoutFollow.filesystem.rules[0]?.follow, undefined);

  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    filesystem: {
      rules: [{ path: "src/**", access: "read-only", follow: "yes" }],
    },
  }), /follow must be a boolean/);
  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    filesystem: {
      rules: [{ path: "src/**", access: "read-only", unknown: true }],
    },
  }), /invalid keys/);
});

test("subagents extension policy configuration parses valid policies and rejects invalid inputs", () => {
  assert.equal(parseExtensionConfig(validConfig()).subagents, undefined);

  for (const mode of ["none", "user", "all"] as const) {
    const parsed = parseExtensionConfig({
      ...validConfig() as object,
      subagents: {
        inheritExtensions: mode,
        extensionPaths: ["./ext-a.ts"],
        excludeExtensions: ["./ext-b.ts"],
        stallTimeoutSeconds: 180,
      },
    });
    assert.deepEqual(parsed.subagents, {
      inheritExtensions: mode,
      extensionPaths: ["./ext-a.ts"],
      excludeExtensions: ["./ext-b.ts"],
      stallTimeoutSeconds: 180,
    });
  }

  for (const invalid of [
    { inheritExtensions: "project" },
    { extensionPaths: [""] },
    { excludeExtensions: "not-an-array" },
    { stallTimeoutSeconds: 0 },
    { stallTimeoutSeconds: 86_401 },
    { stallTimeoutSeconds: "180" },
    { stallTimeoutSeconds: Number.NaN },
    { unknown: true },
  ]) {
    assert.throws(() => parseExtensionConfig({
      ...validConfig() as object,
      subagents: invalid,
    }), /Invalid policy configuration/);
  }
});

test("approvals and notifications configurations parse valid values and reject invalid inputs", () => {
  const defaults = parseExtensionConfig(validConfig());
  assert.equal(defaults.approvals, undefined);
  assert.equal(defaults.notifications, undefined);

  const parsed = parseExtensionConfig({
    ...validConfig() as object,
    approvals: { timeoutSeconds: 0 },
    notifications: { enabled: true, onAgentSettled: false, sound: "Glass" },
  });
  assert.deepEqual(parsed.approvals, { timeoutSeconds: 0 });
  assert.deepEqual(parsed.notifications, { enabled: true, onAgentSettled: false, sound: "Glass" });
  assert.equal(Object.isFrozen(parsed.approvals), true);
  assert.equal(Object.isFrozen(parsed.notifications), true);

  const finiteTimeout = parseExtensionConfig({
    ...validConfig() as object,
    approvals: { timeoutSeconds: 120 },
  });
  assert.deepEqual(finiteTimeout.approvals, { timeoutSeconds: 120 });

  const emptySections = parseExtensionConfig({
    ...validConfig() as object,
    approvals: {},
    notifications: {},
  });
  assert.deepEqual(emptySections.approvals, {});
  assert.deepEqual(emptySections.notifications, {});

  const disabledAndSettled = parseExtensionConfig({
    ...validConfig() as object,
    notifications: { enabled: false, onAgentSettled: true },
  });
  assert.deepEqual(disabledAndSettled.notifications, { enabled: false, onAgentSettled: true });

  for (const invalid of [
    { approvals: { timeoutSeconds: -1 } },
    { approvals: { timeoutSeconds: Number.NaN } },
    { approvals: { timeoutSeconds: Number.POSITIVE_INFINITY } },
    { approvals: { timeoutSeconds: 2_147_484 } },
    { approvals: { timeoutSeconds: "30" } },
    { approvals: { extra: true } },
    { notifications: { enabled: "yes" } },
    { notifications: { onAgentSettled: 1 } },
    { notifications: { sound: "" } },
    { notifications: { sound: 42 } },
    { notifications: { sound: "a".repeat(65) } },
    { notifications: { sound: "-execute" } },
    { notifications: { sound: "-execute evil" } },
    { notifications: { sound: ".." } },
    { notifications: { sound: ".hidden" } },
    { notifications: { sound: "Glass; rm -rf /" } },
    { notifications: { extra: true } },
  ]) {
    assert.throws(() => parseExtensionConfig({
      ...validConfig() as object,
      ...invalid,
    }), /Invalid policy configuration/);
  }

  assert.throws(() => parseExtensionConfig({
    ...validConfig() as object,
    notifications: { sound: "-Ping" },
  }), /1 to 64 characters starting with a letter or digit/);

  const schema = JSON.parse(readFileSync(new URL("../config.schema.json", import.meta.url), "utf8")) as {
    properties: {
      approvals?: { additionalProperties?: boolean; properties?: { timeoutSeconds?: { minimum?: number; maximum?: number; default?: number } } };
      notifications?: {
        additionalProperties?: boolean;
        properties?: {
          enabled?: { type?: string; default?: boolean };
          onAgentSettled?: { type?: string; default?: boolean };
          sound?: { type?: string; minLength?: number; maxLength?: number; pattern?: string };
        };
      };
    };
  };
  assert.equal(schema.properties.approvals?.additionalProperties, false);
  assert.deepEqual(schema.properties.approvals?.properties?.timeoutSeconds && {
    minimum: schema.properties.approvals.properties.timeoutSeconds.minimum,
    maximum: schema.properties.approvals.properties.timeoutSeconds.maximum,
    default: schema.properties.approvals.properties.timeoutSeconds.default,
  }, { minimum: 0, maximum: 2_147_483, default: 0 });
  assert.equal(schema.properties.notifications?.additionalProperties, false);
  assert.equal(schema.properties.notifications?.properties?.enabled?.default, true);
  assert.equal(schema.properties.notifications?.properties?.onAgentSettled?.default, true);
  assert.equal(schema.properties.notifications?.properties?.sound?.minLength, 1);
  assert.equal(schema.properties.notifications?.properties?.sound?.maxLength, 64);
  assert.equal(schema.properties.notifications?.properties?.sound?.pattern, SOUND_NAME_PATTERN.source);
});
