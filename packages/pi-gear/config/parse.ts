import { isIP } from "node:net";
import { validFilesystemSelector } from "./selectors.ts";
import { HOST_MEMBER_ID, MEMBER_ID_PATTERN, SOUND_NAME_PATTERN } from "./types.ts";
import type {
  AccessPolicy,
  ApprovalsConfig,
  ExtensionConfig,
  ExternalAccessMode,
  FilesystemAccess,
  FilesystemRule,
  LspConfig,
  LspServerConfig,
  NetworkMode,
  NetworkRule,
  NotificationConfig,
  SubagentExtensionConfig,
  SubagentExtensionInheritMode,
  TeamConfig,
  TeamMemberConfig,
} from "./types.ts";
export type {
  AccessPolicy,
  ApprovalsConfig,
  ExtensionConfig,
  ExternalAccessMode,
  FilesystemAccess,
  FilesystemRule,
  LspConfig,
  LspServerConfig,
  NetworkAccess,
  NetworkMode,
  NetworkRule,
  NotificationConfig,
  SubagentExtensionConfig,
  SubagentExtensionInheritMode,
  TeamConfig,
  TeamMemberConfig,
} from "./types.ts";

const object = (value: unknown, name: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
};

const exactKeys = (
  value: Record<string, unknown>,
  name: string,
  keys: readonly string[],
  optional: readonly string[] = [],
): void => {
  const allowed = new Set([...keys, ...optional]);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  const missing = keys.filter((key) => !Object.hasOwn(value, key));
  if (unknown.length === 0 && missing.length === 0) return;

  const details = [
    ...(unknown.length > 0 ? [`unknown ${unknown.map((key) => JSON.stringify(key)).join(", ")}`] : []),
    ...(missing.length > 0 ? [`missing ${missing.map((key) => JSON.stringify(key)).join(", ")}`] : []),
  ];
  throw new Error(`${name} has invalid keys: ${details.join("; ")}`);
};

const optionalSchema = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  return string(value, "$schema");
};

const sandboxConfig = (value: unknown): ExtensionConfig["sandbox"] => {
  const sandbox = value === undefined ? {} : object(value, "sandbox");
  exactKeys(sandbox, "sandbox", [], ["enabled", "network"]);
  if (sandbox.enabled !== undefined && typeof sandbox.enabled !== "boolean") {
    throw new Error("sandbox.enabled must be a boolean");
  }

  const network = sandbox.network === undefined ? {} : object(sandbox.network, "sandbox.network");
  exactKeys(
    network,
    "sandbox.network",
    [],
    ["mode", "rules", "strictAllowlist", "riskDomains", "allowUnixSockets", "allowLocalPorts", "allowLocalBinding"],
  );
  if (network.strictAllowlist !== undefined && typeof network.strictAllowlist !== "boolean") {
    throw new Error("sandbox.network.strictAllowlist must be a boolean");
  }
  if (network.mode !== undefined && network.mode !== "observe" && network.mode !== "strict") {
    throw new Error('sandbox.network.mode must be "observe" or "strict"');
  }
  if (network.mode !== undefined && network.strictAllowlist !== undefined && (network.mode === "strict") !== network.strictAllowlist) {
    throw new Error("sandbox.network.mode and sandbox.network.strictAllowlist cannot contradict each other");
  }
  if (network.allowLocalBinding !== undefined && typeof network.allowLocalBinding !== "boolean") {
    throw new Error("sandbox.network.allowLocalBinding must be a boolean");
  }
  const riskDomains = network.riskDomains === undefined
    ? undefined
    : Object.freeze(optionalStringArray(network.riskDomains, "sandbox.network.riskDomains").map((host, index) => {
        if (!validHost(host)) {
          throw new Error(`sandbox.network.riskDomains[${index}] must be a valid host pattern`);
        }
        return host;
      }));
  const allowUnixSockets = network.allowUnixSockets === undefined
    ? undefined
    : Object.freeze(optionalStringArray(network.allowUnixSockets, "sandbox.network.allowUnixSockets").map((socketPath, index) => {
        if (
          (!socketPath.startsWith("/") && !socketPath.startsWith("~/")) ||
          socketPath.split("/").includes("..") ||
          /[*?[\]{}]/.test(socketPath)
        ) {
          throw new Error(`sandbox.network.allowUnixSockets[${index}] must be an absolute or ~/ literal path`);
        }
        return socketPath;
      }));
  const allowLocalPorts = network.allowLocalPorts === undefined
    ? undefined
    : (() => {
        if (!Array.isArray(network.allowLocalPorts)) {
          throw new Error("sandbox.network.allowLocalPorts must be an array");
        }
        return Object.freeze(network.allowLocalPorts.map((port, index) => {
          if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`sandbox.network.allowLocalPorts[${index}] must be a valid port`);
          }
          return port;
        }));
      })();

  const rules = network.rules === undefined ? Object.freeze([]) : networkRules(network.rules);
  const strictAllowlist = network.strictAllowlist ?? (network.mode === "strict");
  const mode: NetworkMode = network.mode ?? (strictAllowlist ? "strict" : "observe");
  return Object.freeze({
    enabled: sandbox.enabled ?? true,
    network: Object.freeze({
      mode,
      rules,
      strictAllowlist,
      ...(riskDomains === undefined ? {} : { riskDomains }),
      ...(allowUnixSockets === undefined ? {} : { allowUnixSockets }),
      ...(allowLocalPorts === undefined ? {} : { allowLocalPorts }),
      ...(network.allowLocalBinding === undefined ? {} : { allowLocalBinding: network.allowLocalBinding }),
    }),
  });
};

const version = (value: unknown): 1 => {
  if (value !== 1) {
    throw new Error("version must be 1");
  }
  return 1;
};

const string = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} must be a nonempty string`);
  }
  return value;
};

const filesystemRule = (value: unknown, index: number): FilesystemRule => {
  const rule = object(value, `filesystem.rules[${index}]`);
  exactKeys(rule, `filesystem.rules[${index}]`, ["path", "access"], ["follow", "source"]);
  const access = string(rule.access, `filesystem.rules[${index}].access`);
  if (access !== "deny" && access !== "read-only" && access !== "read-write") {
    throw new Error(`filesystem.rules[${index}].access is invalid`);
  }
  const path = string(rule.path, `filesystem.rules[${index}].path`);
  if (!validFilesystemSelector(path)) {
    throw new Error(`filesystem.rules[${index}].path is invalid`);
  }
  if (rule.follow !== undefined && typeof rule.follow !== "boolean") {
    throw new Error(`filesystem.rules[${index}].follow must be a boolean`);
  }
  if (rule.source !== undefined && rule.source !== "policy" && rule.source !== "approval") {
    throw new Error(`filesystem.rules[${index}].source is invalid`);
  }
  return Object.freeze({
    path,
    access,
    ...(rule.follow === undefined ? {} : { follow: rule.follow }),
    ...(rule.source === undefined ? {} : { source: rule.source }),
  });
};

const validDnsName = (host: string): boolean =>
  host.length <= 253 && host.split(".").every((label) =>
    label.length > 0 &&
    label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
  );

const validPort = (port: string): boolean =>
  /^(?:[1-9][0-9]{0,4})$/.test(port) && Number(port) <= 65_535;

const validHost = (host: string): boolean => {
  if (host.startsWith("[")) {
    const close = host.indexOf("]");
    if (close === -1) return false;

    const inner = host.slice(1, close);
    if (isIP(inner) !== 6) return false;

    const rest = host.slice(close + 1);
    return rest === "" || (rest.startsWith(":") && validPort(rest.slice(1)));
  }

  const firstColon = host.indexOf(":");
  const lastColon = host.lastIndexOf(":");
  if (firstColon !== -1 && firstColon !== lastColon) {
    return false;
  }

  const name = firstColon === -1 ? host : host.slice(0, firstColon);
  const port = firstColon === -1 ? undefined : host.slice(firstColon + 1);
  if (port !== undefined && !validPort(port)) return false;

  if (isIP(name) === 4) return true;
  if (name.startsWith("*.")) {
    const base = name.slice(2);
    return isIP(base) === 0 && validDnsName(base);
  }
  return validDnsName(name);
};

const networkRule = (value: unknown, index: number): NetworkRule => {
  const rule = object(value, `sandbox.network.rules[${index}]`);
  exactKeys(rule, `sandbox.network.rules[${index}]`, ["host", "access"]);
  const host = string(rule.host, `sandbox.network.rules[${index}].host`).toLowerCase();
  if (!validHost(host)) {
    throw new Error(`sandbox.network.rules[${index}].host is invalid`);
  }
  const access = string(rule.access, `sandbox.network.rules[${index}].access`);
  if (access !== "allow" && access !== "deny") {
    throw new Error(`sandbox.network.rules[${index}].access is invalid`);
  }
  return Object.freeze({ host, access });
};

const filesystemRules = (
  value: unknown,
): readonly FilesystemRule[] => {
  if (!Array.isArray(value)) {
    throw new Error("filesystem.rules must be an array");
  }
  const parsed = value.map(filesystemRule);
  const selectors = new Set<string>();
  for (const rule of parsed) {
    if (selectors.has(rule.path)) {
      throw new Error(`filesystem.rules contains duplicate path ${rule.path}`);
    }
    selectors.add(rule.path);
  }
  return Object.freeze(parsed);
};

const networkRules = (value: unknown): readonly NetworkRule[] => {
  if (!Array.isArray(value)) {
    throw new Error("sandbox.network.rules must be an array");
  }
  return Object.freeze(value.map(networkRule));
};

const nonemptyStringArray = (value: unknown, name: string): readonly string[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${name} must be a nonempty array`);
  }
  return Object.freeze(value.map((entry, index) => string(entry, `${name}[${index}]`)));
};

const MAX_IDLE_TIMEOUT_MINUTES = Math.floor(2_147_483_647 / 60_000);

const lspConfig = (value: unknown): LspConfig => {
  const lsp = object(value, "lsp");
  exactKeys(lsp, "lsp", ["servers"], ["idleTimeoutMinutes"]);
  if (!Array.isArray(lsp.servers)) throw new Error("lsp.servers must be an array");
  const idleTimeoutMinutes = lsp.idleTimeoutMinutes === undefined ? 15 : lsp.idleTimeoutMinutes;
  if (
    typeof idleTimeoutMinutes !== "number" ||
    !Number.isFinite(idleTimeoutMinutes) ||
    idleTimeoutMinutes < 0 ||
    idleTimeoutMinutes > MAX_IDLE_TIMEOUT_MINUTES
  ) {
    throw new Error(`lsp.idleTimeoutMinutes must be between 0 and ${MAX_IDLE_TIMEOUT_MINUTES}`);
  }

  const ownedExtensions = new Set<string>();
  const servers = lsp.servers.map((value, index): LspServerConfig => {
    const name = `lsp.servers[${index}]`;
    const server = object(value, name);
    exactKeys(server, name, ["extensions", "languageIds", "command"]);
    const extensions = nonemptyStringArray(server.extensions, `${name}.extensions`);
    for (const extension of extensions) {
      if (!/^\.[^./\\]+$/.test(extension)) {
        throw new Error(`${name}.extensions contains invalid extension ${extension}`);
      }
      if (ownedExtensions.has(extension)) {
        throw new Error(`lsp.servers contains duplicate extension ${extension}`);
      }
      ownedExtensions.add(extension);
    }

    const languageIdsValue = object(server.languageIds, `${name}.languageIds`);
    exactKeys(languageIdsValue, `${name}.languageIds`, extensions);
    const languageIds = Object.freeze(Object.fromEntries(
      extensions.map((extension) => [
        extension,
        string(languageIdsValue[extension], `${name}.languageIds[${JSON.stringify(extension)}]`),
      ]),
    ));

    return Object.freeze({
      extensions,
      languageIds,
      command: nonemptyStringArray(server.command, `${name}.command`),
    });
  });

  return Object.freeze({
    servers: Object.freeze(servers),
    idleTimeoutMinutes,
  });
};

const optionalStringArray = (value: unknown, name: string): readonly string[] => {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array`);
  }
  return Object.freeze(value.map((entry, index) => string(entry, `${name}[${index}]`)));
};

const VALID_INHERIT_MODES = new Set<SubagentExtensionInheritMode>(["none", "user", "all"]);
const MAX_STALL_TIMEOUT_SECONDS = 86_400;

const subagentsConfig = (value: unknown): SubagentExtensionConfig => {
  const subagents = object(value, "subagents");
  exactKeys(subagents, "subagents", [], ["inheritExtensions", "extensionPaths", "excludeExtensions", "stallTimeoutSeconds"]);

  let inheritExtensions: SubagentExtensionInheritMode | undefined;
  if (subagents.inheritExtensions !== undefined) {
    const mode = string(subagents.inheritExtensions, "subagents.inheritExtensions") as SubagentExtensionInheritMode;
    if (!VALID_INHERIT_MODES.has(mode)) {
      throw new Error("subagents.inheritExtensions must be one of none, user, all");
    }
    inheritExtensions = mode;
  }

  let stallTimeoutSeconds: number | undefined;
  if (subagents.stallTimeoutSeconds !== undefined) {
    if (
      typeof subagents.stallTimeoutSeconds !== "number" ||
      !Number.isFinite(subagents.stallTimeoutSeconds) ||
      subagents.stallTimeoutSeconds < 1 ||
      subagents.stallTimeoutSeconds > MAX_STALL_TIMEOUT_SECONDS
    ) {
      throw new Error(`subagents.stallTimeoutSeconds must be between 1 and ${MAX_STALL_TIMEOUT_SECONDS}`);
    }
    stallTimeoutSeconds = subagents.stallTimeoutSeconds;
  }

  return Object.freeze({
    ...(inheritExtensions === undefined ? {} : { inheritExtensions }),
    ...(subagents.extensionPaths === undefined
      ? {}
      : { extensionPaths: optionalStringArray(subagents.extensionPaths, "subagents.extensionPaths") }),
    ...(subagents.excludeExtensions === undefined
      ? {}
      : { excludeExtensions: optionalStringArray(subagents.excludeExtensions, "subagents.excludeExtensions") }),
    ...(stallTimeoutSeconds === undefined ? {} : { stallTimeoutSeconds }),
  });
};

const firecrawlConfig = (value: unknown): NonNullable<ExtensionConfig["firecrawl"]> => {
  const firecrawl = object(value, "firecrawl");
  exactKeys(firecrawl, "firecrawl", [], ["apiKey"]);
  if (firecrawl.apiKey === undefined) return Object.freeze({});

  const label = "firecrawl.apiKey";
  const ref = object(firecrawl.apiKey, label);
  if (ref.source === "env") {
    exactKeys(ref, label, ["source", "name"]);
    const name = string(ref.name, `${label}.name`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${label}.name is invalid`);
    return Object.freeze({ apiKey: Object.freeze({ source: "env" as const, name }) });
  }
  if (ref.source === "keychain") {
    exactKeys(ref, label, ["source", "service"]);
    const service = string(ref.service, `${label}.service`);
    if (!/\S/.test(service)) throw new Error(`${label}.service is invalid`);
    return Object.freeze({ apiKey: Object.freeze({ source: "keychain" as const, service }) });
  }
  throw new Error(`${label}.source is invalid`);
};

const externalAccessMode = (value: unknown, name: string): ExternalAccessMode | undefined => {
  if (value === undefined) return undefined;
  if (value !== "ask" && value !== "deny") {
    throw new Error(`${name} must be "ask" or "deny"`);
  }
  return value;
};

const teamsConfig = (value: unknown): Readonly<Record<string, TeamConfig>> => {
  const teams = object(value, "teams");
  const result: Record<string, TeamConfig> = {};
  for (const [teamId, rawTeam] of Object.entries(teams)) {
    const teamName = `teams.${teamId}`;
    if (!MEMBER_ID_PATTERN.test(teamId)) {
      throw new Error(`${teamName} has invalid team ID "${teamId}"`);
    }
    const teamObj = object(rawTeam, teamName);
    exactKeys(teamObj, teamName, ["members"]);
    const rawMembers = object(teamObj.members, `${teamName}.members`);
    const memberEntries = Object.entries(rawMembers);
    if (memberEntries.length === 0) {
      throw new Error(`${teamName}.members must contain at least one member`);
    }
    const members: Record<string, TeamMemberConfig> = {};
    for (const [alias, rawMember] of memberEntries) {
      const memberName = `${teamName}.members.${alias}`;
      if (alias === HOST_MEMBER_ID) {
        throw new Error(`${memberName} cannot use reserved alias "${HOST_MEMBER_ID}"`);
      }
      if (!MEMBER_ID_PATTERN.test(alias)) {
        throw new Error(`${memberName} has invalid member alias "${alias}"`);
      }
      const memberObj = object(rawMember, memberName);
      exactKeys(memberObj, memberName, ["agent"], ["role"]);
      const agent = string(memberObj.agent, `${memberName}.agent`);
      if (!agent.trim()) {
        throw new Error(`${memberName}.agent must not be blank`);
      }
      const role = memberObj.role === undefined ? undefined : string(memberObj.role, `${memberName}.role`);
      if (role !== undefined && !role.trim()) {
        throw new Error(`${memberName}.role must not be blank`);
      }
      if (role !== undefined && role.trim() === HOST_MEMBER_ID) {
        throw new Error(`${memberName}.role cannot use reserved role "${HOST_MEMBER_ID}"`);
      }
      if (role !== undefined && !MEMBER_ID_PATTERN.test(role)) {
        throw new Error(`${memberName}.role has invalid role "${role}"`);
      }
      members[alias] = Object.freeze({
        agent,
        ...(role === undefined ? {} : { role }),
      });
    }
    result[teamId] = Object.freeze({ members: Object.freeze(members) });
  }
  return Object.freeze(result);
};

const MAX_APPROVAL_TIMEOUT_SECONDS = Math.floor(2_147_483_647 / 1000);

const approvalsConfig = (value: unknown): ApprovalsConfig => {
  const approvals = object(value, "approvals");
  exactKeys(approvals, "approvals", [], ["timeoutSeconds"]);
  let timeoutSeconds: number | undefined;
  if (approvals.timeoutSeconds !== undefined) {
    if (
      typeof approvals.timeoutSeconds !== "number" ||
      !Number.isFinite(approvals.timeoutSeconds) ||
      approvals.timeoutSeconds < 0 ||
      approvals.timeoutSeconds > MAX_APPROVAL_TIMEOUT_SECONDS
    ) {
      throw new Error(`approvals.timeoutSeconds must be between 0 and ${MAX_APPROVAL_TIMEOUT_SECONDS}`);
    }
    timeoutSeconds = approvals.timeoutSeconds;
  }
  return Object.freeze({
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
  });
};

const notificationsConfig = (value: unknown): NotificationConfig => {
  const notifications = object(value, "notifications");
  exactKeys(notifications, "notifications", [], ["enabled", "onAgentSettled", "sound"]);
  if (notifications.enabled !== undefined && typeof notifications.enabled !== "boolean") {
    throw new Error("notifications.enabled must be a boolean");
  }
  if (notifications.onAgentSettled !== undefined && typeof notifications.onAgentSettled !== "boolean") {
    throw new Error("notifications.onAgentSettled must be a boolean");
  }
  let sound: string | undefined;
  if (notifications.sound !== undefined) {
    const rawSound = string(notifications.sound, "notifications.sound");
    if (!SOUND_NAME_PATTERN.test(rawSound)) {
      throw new Error(
        "notifications.sound must be 1 to 64 characters starting with a letter or digit, containing only letters, digits, '.', '_', or '-'",
      );
    }
    sound = rawSound;
  }
  return Object.freeze({
    ...(notifications.enabled === undefined ? {} : { enabled: notifications.enabled }),
    ...(notifications.onAgentSettled === undefined ? {} : { onAgentSettled: notifications.onAgentSettled }),
    ...(sound === undefined ? {} : { sound }),
  });
};

export const parseExtensionConfig = (value: unknown): ExtensionConfig => {
  try {
    const root = object(value, "config");
    exactKeys(
      root,
      "config",
      ["version", "filesystem"],
      ["$schema", "sandbox", "lsp", "subagents", "teams", "approvals", "notifications", "firecrawl"],
    );
    const filesystem = object(root.filesystem, "filesystem");
    exactKeys(filesystem, "filesystem", ["rules"], ["externalRead", "externalWrite"]);
    const externalRead = externalAccessMode(filesystem.externalRead, "filesystem.externalRead");
    const externalWrite = externalAccessMode(filesystem.externalWrite, "filesystem.externalWrite");

    const policy: AccessPolicy = {
      filesystem: {
        rules: filesystemRules(filesystem.rules),
        ...(externalRead === undefined ? {} : { externalRead }),
        ...(externalWrite === undefined ? {} : { externalWrite }),
      },
      sandbox: sandboxConfig(root.sandbox),
    };

    Object.freeze(policy.filesystem);
    const schema = optionalSchema(root.$schema);
    return Object.freeze({
      ...(schema === undefined ? {} : { $schema: schema }),
      version: version(root.version),
      ...policy,
      ...(root.lsp === undefined ? {} : { lsp: lspConfig(root.lsp) }),
      ...(root.subagents === undefined ? {} : { subagents: subagentsConfig(root.subagents) }),
      ...(root.teams === undefined ? {} : { teams: teamsConfig(root.teams) }),
      ...(root.approvals === undefined ? {} : { approvals: approvalsConfig(root.approvals) }),
      ...(root.notifications === undefined ? {} : { notifications: notificationsConfig(root.notifications) }),
      ...(root.firecrawl === undefined ? {} : { firecrawl: firecrawlConfig(root.firecrawl) }),
    });
  } catch (error) {
    throw new Error(
      `Invalid policy configuration: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};
