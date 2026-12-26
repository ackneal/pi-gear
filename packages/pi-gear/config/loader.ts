import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { parseExtensionConfig } from "./parse.ts";
import type { ExtensionConfig, FilesystemRule, FrozenSandboxModes } from "./types.ts";

const runtimeFilesystemDefaults: readonly FilesystemRule[] = Object.freeze([
  Object.freeze({ path: join(getAgentDir(), "skills"), access: "read-only", follow: true }),
  Object.freeze({ path: join(getAgentDir(), "auth.json"), access: "deny" }),
  Object.freeze({ path: join(getAgentDir(), "settings.json"), access: "deny" }),
  Object.freeze({ path: join(getAgentDir(), "gear", "config.json"), access: "deny" }),
  Object.freeze({ path: join(getAgentDir(), "extensions"), access: "deny" }),
]);

const withRuntimeDefaults = (config: ExtensionConfig): ExtensionConfig => {
  const configuredPaths = new Set(config.filesystem.rules.map((rule) => normalizeFilesystemRulePath(rule.path)));
  const defaults = runtimeFilesystemDefaults.filter((rule) => !configuredPaths.has(normalizeFilesystemRulePath(rule.path)));
  if (defaults.length === 0) return config;

  const filesystem = Object.freeze({
    ...config.filesystem,
    rules: Object.freeze([...defaults, ...config.filesystem.rules]),
  });
  return Object.freeze({ ...config, filesystem });
};

export const extractFrozenSandboxModes = (config: ExtensionConfig): FrozenSandboxModes =>
  Object.freeze({
    enabled: config.sandbox.enabled,
    networkMode: config.sandbox.network.mode ?? (config.sandbox.network.strictAllowlist ? "strict" : "observe"),
    externalRead: config.filesystem.externalRead ?? "ask",
    externalWrite: config.filesystem.externalWrite ?? "ask",
  });

const bundledConfigUrl = new URL("../config.json", import.meta.url);
export const getGlobalConfigPath = (agentDir = getAgentDir()): string => join(agentDir, "gear", "config.json");

const readConfig = async (): Promise<string> => {
  try {
    return await readFile(getGlobalConfigPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return readFile(bundledConfigUrl, "utf8");
  }
};

const readRawConfig = async (): Promise<Record<string, unknown>> =>
  JSON.parse(await readConfig()) as Record<string, unknown>;

let cachedConfig: Promise<ExtensionConfig> | undefined;

export const loadExtensionConfig = async (): Promise<ExtensionConfig> => {
  if (cachedConfig !== undefined) return cachedConfig;

  let pending: Promise<ExtensionConfig>;
  pending = readRawConfig()
    .then((raw) => withRuntimeDefaults(parseExtensionConfig(raw)))
    .catch((error: unknown) => {
      if (cachedConfig === pending) cachedConfig = undefined;
      throw new Error(`Unable to load policy configuration: ${error instanceof Error ? error.message : String(error)}`);
    });
  cachedConfig = pending;
  return pending;
};

const writeAtomicConfig = async (configPath: string, updatedRaw: Record<string, unknown>): Promise<ExtensionConfig> => {
  const updated = withRuntimeDefaults(parseExtensionConfig(updatedRaw));
  const serialized = `${JSON.stringify(updatedRaw, null, 2)}\n`;
  await mkdir(dirname(configPath), { recursive: true });
  const temporary = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serialized, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, configPath);
  } finally {
    await rm(temporary, { force: true });
  }

  cachedConfig = Promise.resolve(updated);
  return updated;
};

export const normalizeFilesystemRulePath = (targetPath: string, home: string = homedir()): string => {
  const resolvedHome = resolve(home);
  if (targetPath === "~" || targetPath.startsWith("~/")) return targetPath;
  if (targetPath === resolvedHome) return "~";
  if (targetPath.startsWith(`${resolvedHome}/`)) return `~/${targetPath.slice(resolvedHome.length + 1)}`;
  return targetPath;
};

export interface SandboxModeUpdate {
  readonly enabled?: boolean;
  readonly networkMode?: "observe" | "strict";
  readonly externalRead?: "ask" | "deny";
  readonly externalWrite?: "ask" | "deny";
}

export const updateSandboxModes = async (
  update: SandboxModeUpdate,
  _options: { home?: string } = {},
): Promise<ExtensionConfig> => {
  const configPath = getGlobalConfigPath();

  return withFileMutationQueue(configPath, async () => {
    const raw = await readRawConfig();
    const sandbox = (raw.sandbox ?? {}) as Record<string, unknown>;
    const network = (sandbox.network ?? {}) as Record<string, unknown>;
    const filesystem = (raw.filesystem ?? {}) as Record<string, unknown>;

    const nextNetwork = {
      ...network,
      ...(update.networkMode === undefined
        ? {}
        : { mode: update.networkMode, strictAllowlist: update.networkMode === "strict" }),
    };
    const nextSandbox = {
      ...sandbox,
      ...(update.enabled === undefined ? {} : { enabled: update.enabled }),
      network: nextNetwork,
    };
    const nextFilesystem = {
      ...filesystem,
      ...(update.externalRead === undefined ? {} : { externalRead: update.externalRead }),
      ...(update.externalWrite === undefined ? {} : { externalWrite: update.externalWrite }),
    };

    const updatedRaw = {
      ...raw,
      sandbox: nextSandbox,
      filesystem: nextFilesystem,
    };

    return writeAtomicConfig(configPath, updatedRaw);
  });
};

const canonicalAliasPath = (targetPath: string, home: string = homedir()): string => {
  const expanded = targetPath === "~"
    ? resolve(home)
    : targetPath.startsWith("~/")
      ? join(resolve(home), targetPath.slice(2))
      : targetPath;
  if (process.platform === "darwin") {
    if (expanded === "/tmp" || expanded.startsWith("/tmp/")) return `/private${expanded}`;
    if (expanded === "/var" || expanded.startsWith("/var/")) return `/private${expanded}`;
  }
  return expanded;
};

const stripTrailingGlob = (path: string): string => path.endsWith("/**") ? path.slice(0, -3) : path;

const pathsOverlap = (a: string, b: string): boolean => {
  const baseA = stripTrailingGlob(a);
  const baseB = stripTrailingGlob(b);
  if (baseA === baseB) return true;
  if (a.endsWith("/**") && baseB.startsWith(`${baseA}/`)) return true;
  if (b.endsWith("/**") && baseA.startsWith(`${baseB}/`)) return true;
  if (!a.includes("*") && baseB.startsWith(`${baseA}/`)) return true;
  if (!b.includes("*") && baseA.startsWith(`${baseB}/`)) return true;
  return false;
};

export const appendAllowedFilesystemRule = async (
  rule: FilesystemRule,
  options: { home?: string } = {},
): Promise<ExtensionConfig> => {
  const normalizedPath = normalizeFilesystemRulePath(rule.path, options.home);
  const candidateCanonical = canonicalAliasPath(normalizedPath, options.home);
  const configPath = getGlobalConfigPath();

  return withFileMutationQueue(configPath, async () => {
    const raw = await readRawConfig();
    const filesystem = (raw.filesystem ?? {}) as Record<string, unknown>;
    const existingRules = Array.isArray(filesystem.rules)
      ? filesystem.rules as Array<{ path?: string; access?: string; follow?: boolean; source?: string }>
      : [];
    const effectiveExistingRules = [...runtimeFilesystemDefaults, ...existingRules];

    const existing = effectiveExistingRules.find((r) =>
      r?.path !== undefined && (
        normalizeFilesystemRulePath(r.path, options.home) === normalizedPath ||
        canonicalAliasPath(r.path, options.home) === candidateCanonical
      )
    );
    if (existing?.access === "deny") {
      throw new Error(`Cannot override explicit deny rule for ${normalizedPath}`);
    }
    if (existing?.access === "read-only" && existing.source !== "approval" && rule.source === "approval") {
      throw new Error(`Cannot override explicit read-only restriction for ${normalizedPath}`);
    }
    if (rule.source === "approval") {
      const overlappingDeny = effectiveExistingRules.find((r) =>
        r?.path !== undefined &&
        r.access === "deny" &&
        !r.path.startsWith("**/") &&
        pathsOverlap(canonicalAliasPath(r.path, options.home), candidateCanonical)
      );
      if (overlappingDeny !== undefined) {
        throw new Error(`Cannot override explicit deny rule ${overlappingDeny.path} with ${normalizedPath}`);
      }
    }
    const access = existing?.access === "read-write" || rule.access === "read-write"
      ? "read-write"
      : rule.access;

    const filtered = existingRules.filter((r) =>
      r?.path === undefined || (
        normalizeFilesystemRulePath(r.path, options.home) !== normalizedPath &&
        canonicalAliasPath(r.path, options.home) !== candidateCanonical
      )
    );
    const updatedRule = { ...rule, path: normalizedPath, access };
    const updatedRaw = {
      ...raw,
      filesystem: {
        ...filesystem,
        rules: [...filtered, updatedRule],
      },
    };

    return writeAtomicConfig(configPath, updatedRaw);
  });
};
