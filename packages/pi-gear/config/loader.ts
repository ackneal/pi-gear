import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { parseExtensionConfig } from "./parse.ts";
import type { ExtensionConfig, FilesystemRule } from "./types.ts";

const runtimeFilesystemDefaults: readonly FilesystemRule[] = Object.freeze([
  Object.freeze({ path: join(getAgentDir(), "skills"), access: "read-only", follow: true }),
]);

const withRuntimeDefaults = (config: ExtensionConfig): ExtensionConfig => {
  const configuredPaths = new Set(config.filesystem.rules.map((rule) => rule.path));
  const defaults = runtimeFilesystemDefaults.filter((rule) => !configuredPaths.has(rule.path));
  if (defaults.length === 0) return config;

  const filesystem = Object.freeze({
    ...config.filesystem,
    rules: Object.freeze([...defaults, ...config.filesystem.rules]),
  });
  return Object.freeze({ ...config, filesystem });
};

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

export const appendAllowedFilesystemRule = async (
  rule: FilesystemRule,
  options: { home?: string } = {},
): Promise<ExtensionConfig> => {
  const normalizedPath = normalizeFilesystemRulePath(rule.path, options.home);
  const configPath = getGlobalConfigPath();

  return withFileMutationQueue(configPath, async () => {
    const raw = await readRawConfig();
    const filesystem = (raw.filesystem ?? {}) as Record<string, unknown>;
    const existingRules = Array.isArray(filesystem.rules)
      ? filesystem.rules as Array<{ path?: string; access?: string; follow?: boolean }>
      : [];

    const existing = existingRules.find((r) =>
      r?.path !== undefined && normalizeFilesystemRulePath(r.path, options.home) === normalizedPath
    );
    if (existing?.access === "deny") {
      throw new Error(`Cannot override explicit deny rule for ${normalizedPath}`);
    }
    if (existing?.access === "read-only" && (existing as { source?: string }).source !== "approval" && rule.source === "approval" && rule.access === "read-write") {
      throw new Error(`Cannot override explicit read-only restriction for ${normalizedPath}`);
    }
    const access = existing?.access === "read-write" || rule.access === "read-write"
      ? "read-write"
      : rule.access;

    const filtered = existingRules.filter((r) =>
      r?.path === undefined || normalizeFilesystemRulePath(r.path, options.home) !== normalizedPath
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
