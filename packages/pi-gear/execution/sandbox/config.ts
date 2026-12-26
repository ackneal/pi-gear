import { execFile } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { matchesFilesystemSelector, selectorPath } from "../policy/filesystem.ts";
import { effectiveNetworkMode } from "../policy/network.ts";
import { canonicalizeResolvedPath } from "../filesystem/paths.ts";
import type { AccessPolicy, FilesystemRule } from "../../config/types.ts";

export const validateRuntimePath = (path: string, source: string): string => {
  if (/[*?\[\]]/.test(path)) throw new Error(`${source} contains Sandbox Runtime glob metacharacters`);
  return path;
};

/** macOS aliases /tmp -> /private/tmp and /var -> /private/var; canonicalize before policy building so the alias cannot bypass rules. */
export const normalizeTempAlias = (path: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "darwin" && (path === "/tmp" || path.startsWith("/tmp/") || path === "/var" || path.startsWith("/var/"))
    ? `/private${path}`
    : path;

const normalizedSelectorPath = (selector: string, workspace: string): string =>
  normalizeTempAlias(selectorPath(selector, workspace));

export interface RuntimeTempDir {
  readonly path?: string;
  readonly warning?: string;
}

/** Supplies the raw OS temp directory spelling; the platform default is preferred over trusting $TMPDIR. */
export type TempDirSource = () => Promise<string | undefined>;

// confstr(_CS_DARWIN_USER_TEMP_DIR): the OS's own per-user temp directory,
// invoked by absolute path so a manipulated PATH cannot substitute the binary.
const getconfTempDirSource: TempDirSource = async () => {
  const { stdout } = await promisify(execFile)("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"]);
  return stdout.trim();
};

export interface RuntimeTempOptions {
  readonly platform?: NodeJS.Platform;
  readonly source?: TempDirSource;
}

/**
 * Validates the OS temp directory as the implicit writable root. Failures
 * degrade to a warning, never a sandbox startup failure.
 */
export const resolveRuntimeTempDir = async (options: RuntimeTempOptions = {}): Promise<RuntimeTempDir> => {
  const platform = options.platform ?? process.platform;
  // Only darwin gets an implicit temp exception; other platforms opt in via config.
  const source = options.source ?? (platform === "darwin" ? getconfTempDirSource : async () => undefined);

  let raw: string | undefined;
  try {
    // Trim surrounding whitespace and getconf's trailing slash for clean prefix checks.
    raw = (await source())?.trim().replace(/\/+$/, "");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { warning: `Ignoring temp directory: ${reason}` };
  }
  if (!raw) return {};
  if (!isAbsolute(raw)) return { warning: `Ignoring temp directory (${raw}): not an absolute path` };
  try {
    const canonical = await realpath(normalizeTempAlias(raw, platform));
    if (!(await stat(canonical)).isDirectory()) {
      return { warning: `Ignoring temp directory (${raw}): not a directory` };
    }
    return { path: canonical };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { warning: `Ignoring temp directory (${raw}): ${reason}` };
  }
};

export interface RuntimeWritePaths {
  /** Validated session-private temp directory; an implementation detail, never written back to config. */
  readonly tempDir?: string | undefined;
  /** Restricts sandboxed Bash writes to session scratch only (e.g. read-only reviewer role). */
  readonly readOnly?: boolean | undefined;
}

const SYSTEM_TOOLCHAIN_READ_DEFAULTS: readonly string[] = [
  "/bin",
  "/sbin",
  "/usr",
  "/System",
  "/Library",
  "/dev",
  // macOS /var is a symlink to private/var; xcode-select/git needs metadata access on /var to resolve /var/select/developer_dir.
  "/var",
  "/private/var/db",
  "/private/var/select",
  "/var/select",
  "/private/etc",
  "/etc",
  "/opt/homebrew",
  "/usr/local",
];

const isSafeToolchainRoot = (candidate: string, home: string): boolean =>
  candidate !== "/" && candidate !== home && !home.startsWith(`${candidate}/`);

const addSymlinkChain = (startPath: string, addIfSafe: (raw: string) => void): void => {
  let current = startPath;
  for (let hop = 0; hop < 8; hop += 1) {
    try {
      if (!lstatSync(current).isSymbolicLink()) break;
      addIfSafe(current);
      const linkTarget = readlinkSync(current);
      current = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(current), linkTarget);
    } catch {
      break;
    }
  }
};

const runtimeToolchainReadPaths = (): string[] => {
  const paths = new Set<string>();
  const home = normalizeTempAlias(resolve(homedir()));
  const addIfSafe = (raw: string): void => {
    const normalized = normalizeTempAlias(resolve(raw));
    if (isSafeToolchainRoot(normalized, home)) {
      paths.add(normalized);
    }
  };

  try {
    addIfSafe(dirname(dirname(realpathSync(process.execPath))));
  } catch {
    // Ignore unresolvable process.execPath.
  }

  const developerDir = "/var/select/developer_dir";
  try {
    addSymlinkChain(developerDir, addIfSafe);
    const resolvedDevDir = normalizeTempAlias(realpathSync(developerDir));
    const appRoot = resolvedDevDir.endsWith("/Contents/Developer")
      ? resolvedDevDir.slice(0, -"/Contents/Developer".length)
      : resolvedDevDir;
    addIfSafe(appRoot);
  } catch {
    // Ignore when Xcode / Command Line Tools developer_dir is absent.
  }

  const pathEntries = (process.env.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0 && isAbsolute(entry));
  for (const bin of ["node", "bun"] as const) {
    for (const dir of pathEntries) {
      const candidateBin = join(dir, bin);
      if (!existsSync(candidateBin)) continue;

      addIfSafe(dir);
      addSymlinkChain(candidateBin, addIfSafe);
      addSymlinkChain(dir, addIfSafe);
      addSymlinkChain(dirname(dir), addIfSafe);
      try {
        const realBin = realpathSync(candidateBin);
        addIfSafe(bin === "node" ? dirname(dirname(realBin)) : dirname(realBin));
      } catch {
        // Ignore broken PATH symlinks.
      }
      break;
    }
  }

  // Exact non-secret Git/SSH metadata files needed for git status/commit/push under denyRead: ["/"].
  for (const rel of [".gitconfig", ".ssh/known_hosts", ".ssh/config"] as const) {
    const candidate = join(home, rel);
    try {
      if (existsSync(candidate)) {
        addIfSafe(candidate);
        addIfSafe(realpathSync(candidate));
      }
    } catch {
      // Ignore unreadable metadata files.
    }
  }

  return [...paths];
};

const rootBasePath = (selector: string): string =>
  selector.endsWith("/**") ? selector.slice(0, -3) : selector;

const entryPath = (entry: string | { readonly path: string; readonly literal: true }): string =>
  typeof entry === "string" ? entry : entry.path;

const isCoveredByExplicitDeny = (
  candidate: string | { readonly path: string; readonly literal: true },
  denies: readonly (string | { readonly path: string; readonly literal: true })[],
): boolean => {
  const baseCandidate = rootBasePath(entryPath(candidate));
  const rootRelative = baseCandidate.replace(/^\/+/, "");
  return denies.some((deny) => {
    const denyStr = entryPath(deny);
    if (denyStr === "/") return false;
    if (denyStr.includes("*")) {
      return denyStr.startsWith("**/")
        ? matchesFilesystemSelector(denyStr, rootRelative)
        : matchesFilesystemSelector(denyStr, baseCandidate);
    }
    const baseDeny = rootBasePath(denyStr);
    return baseCandidate === baseDeny || baseCandidate.startsWith(`${baseDeny}/`);
  });
};

const protectedRootPatterns = (
  rules: readonly FilesystemRule[],
  grantedRoots: readonly string[],
): string[] => {
  const wildcardDenies = rules.filter((rule) => rule.access === "deny" && rule.path.startsWith("**/"));
  if (wildcardDenies.length === 0) return [];
  const patterns: string[] = [];
  for (const root of grantedRoots) {
    const cleanRoot = rootBasePath(root).replace(/\/+$/, "");
    if (!cleanRoot || cleanRoot.includes("*")) continue;
    for (const rule of wildcardDenies) {
      patterns.push(`${cleanRoot}/${rule.path}`);
    }
  }
  return patterns;
};

const activeSshAuthSockets = (sshAuthSock: string | undefined = process.env.SSH_AUTH_SOCK): readonly string[] => {
  if (!sshAuthSock || !isAbsolute(sshAuthSock) || /[*?\[\]]/.test(sshAuthSock)) return [];
  try {
    if (!statSync(sshAuthSock).isSocket()) return [];
    const canonical = normalizeTempAlias(realpathSync(sshAuthSock));
    if (/[*?\[\]]/.test(canonical)) return [];
    return [...new Set([sshAuthSock, normalizeTempAlias(sshAuthSock), canonical])];
  } catch {
    return [];
  }
};

export const createSandboxConfig = (workspaceRoot: string, policy: AccessPolicy, runtime: RuntimeWritePaths = {}): SandboxRuntimeConfig => {
  const rawWorkspace = validateRuntimePath(workspaceRoot, "workspace root");
  if (!isAbsolute(rawWorkspace)) throw new Error("workspace root must be absolute");
  const workspace = normalizeTempAlias(rawWorkspace);
  const explicitDenyRead = policy.filesystem.rules
    .filter((rule) => rule.access === "deny")
    .map((rule) => normalizedSelectorPath(rule.path, workspace));
  // Approval-derived read-only grants do not restrict narrower write grants.
  const explicitDenyWrite = policy.filesystem.rules
    .filter((rule) => rule.access === "deny" || (rule.access === "read-only" && rule.source !== "approval"))
    .map((rule) => normalizedSelectorPath(rule.path, workspace));
  const grantedReadRules = policy.filesystem.rules
    .filter((rule) => rule.access === "read-only" || rule.access === "read-write")
    .map((rule) => rootBasePath(normalizedSelectorPath(rule.path, workspace)));
  const grantedWriteRules = runtime.readOnly
    ? []
    : policy.filesystem.rules
        .filter((rule) => rule.access === "read-write")
        .map((rule) => normalizedSelectorPath(rule.path, workspace));
  const grantedRoots = [...new Set([workspace, ...grantedReadRules])];
  const protectedPatterns = protectedRootPatterns(policy.filesystem.rules, grantedRoots);

  const wildcardDenyRead = policy.filesystem.rules
    .filter((rule) => rule.access === "deny" && rule.path.startsWith("**/"))
    .map((rule) => rule.path);
  const wildcardDenyWrite = policy.filesystem.rules
    .filter((rule) => (rule.access === "deny" || (rule.access === "read-only" && rule.source !== "approval")) && rule.path.startsWith("**/"))
    .map((rule) => rule.path);
  const denyReadMatchers = [...explicitDenyRead, ...wildcardDenyRead];
  const denyWriteMatchers = [...explicitDenyWrite, ...wildcardDenyWrite];

  const toolchainReads = runtimeToolchainReadPaths();
  const allowRead = [...new Set([
    ...SYSTEM_TOOLCHAIN_READ_DEFAULTS,
    ...toolchainReads,
    workspace,
    ...(runtime.tempDir !== undefined ? [validateRuntimePath(runtime.tempDir, "TMPDIR")] : []),
    ...grantedReadRules,
  ])].filter((entry) => !isCoveredByExplicitDeny(entry, denyReadMatchers));
  const allowWrite = [...new Set([
    ...(runtime.readOnly ? [] : [workspace]),
    ...(runtime.tempDir !== undefined ? [validateRuntimePath(runtime.tempDir, "TMPDIR")] : []),
    ...grantedWriteRules,
  ])].filter((entry) => !isCoveredByExplicitDeny(entry, denyWriteMatchers));
  const denyRead = [...new Set(["/", ...explicitDenyRead, ...protectedPatterns])];
  const denyWrite = [...new Set([
    ...(runtime.readOnly ? [workspace] : []),
    ...explicitDenyWrite,
    ...protectedPatterns,
    selectorPath("~/.npm/_logs", workspace),
    selectorPath("~/.claude/debug", workspace),
    "/tmp/claude",
    "/private/tmp/claude",
  ])];
  const networkMode = effectiveNetworkMode(policy);
  const allowedDomains = networkMode === "strict"
    ? policy.sandbox.network.rules.filter((rule) => rule.access === "allow").map((rule) => rule.host)
    : [];
  const deniedDomains = policy.sandbox.network.rules.filter((rule) => rule.access === "deny").map((rule) => rule.host);
  const unixSockets = [...new Set([
    ...(policy.sandbox.network.allowUnixSockets ?? []),
    ...activeSshAuthSockets(),
  ])];
  return {
    filesystem: {
      allowRead,
      allowWrite,
      denyRead,
      denyWrite,
    },
    network: {
      allowedDomains,
      deniedDomains,
      strictAllowlist: networkMode === "strict",
      ...(unixSockets.length > 0 ? { allowUnixSockets: unixSockets } : {}),
      ...(policy.sandbox.network.allowLocalPorts !== undefined
        ? { allowLocalPorts: [...policy.sandbox.network.allowLocalPorts] }
        : {}),
      ...(policy.sandbox.network.allowLocalBinding !== undefined
        ? { allowLocalBinding: policy.sandbox.network.allowLocalBinding }
        : {}),
    },
    enableWeakerNetworkIsolation: false,
  };
};

const canonicalizeFollowPath = async (selector: string, workspace: string): Promise<string> => {
  const path = selectorPath(selector, workspace);
  const wildcardIndex = path.search(/[*?\[]/);
  if (wildcardIndex < 0) return canonicalizeResolvedPath(path, workspace);

  const prefixEnd = path.lastIndexOf("/", wildcardIndex);
  const prefix = prefixEnd <= 0 ? "/" : path.slice(0, prefixEnd);
  return `${await canonicalizeResolvedPath(prefix, workspace)}${path.slice(prefixEnd)}`;
};

const followedPolicyPaths = async (
  workspace: string,
  policy: AccessPolicy,
): Promise<ReadonlyMap<AccessPolicy["filesystem"]["rules"][number], string>> => {
  const followed = policy.filesystem.rules.filter((rule) => rule.follow);
  const paths = await Promise.all(followed.map(async (rule) => [
    rule,
    await canonicalizeFollowPath(rule.path, workspace),
  ] as const));
  return new Map(paths);
};

const hasWorkspaceRelativeDeny = (rules: readonly FilesystemRule[]): boolean =>
  rules.some((rule) => rule.access === "deny" && !rule.path.startsWith("/") && !rule.path.startsWith("~/"));

const deniedWorkspaceFiles = async (workspace: string, policy: AccessPolicy): Promise<readonly string[]> => {
  if (!hasWorkspaceRelativeDeny(policy.filesystem.rules)) return [];

  const denied: string[] = [];
  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = relativeDirectory === "" ? entry.name : `${relativeDirectory}/${entry.name}`;
      const absolutePath = join(directory, entry.name);
      if (policy.filesystem.rules.some((rule) => rule.access === "deny" && !rule.path.startsWith("/") && !rule.path.startsWith("~/") && matchesFilesystemSelector(rule.path, relativePath))) denied.push(absolutePath);
      if (entry.isDirectory() && !entry.isSymbolicLink()) await visit(absolutePath, relativePath);
    }
  };
  await visit(workspace, "");
  return denied;
};

export const createEffectiveSandboxConfig = async (workspaceRoot: string, policy: AccessPolicy, runtime: RuntimeWritePaths = {}): Promise<SandboxRuntimeConfig> => {
  const config = createSandboxConfig(workspaceRoot, policy, runtime);
  const [deniedFiles, followedPaths] = await Promise.all([
    deniedWorkspaceFiles(workspaceRoot, policy),
    followedPolicyPaths(workspaceRoot, policy),
  ]);
  const followedRules = [...followedPaths.entries()];

  const followedAllowRead = followedRules
    .filter(([rule]) => rule.access === "read-only" || rule.access === "read-write")
    .map(([, path]) => rootBasePath(path));
  const followedAllowWrite = runtime.readOnly
    ? []
    : followedRules
        .filter(([rule]) => rule.access === "read-write")
        .map(([, path]) => path);
  const followedProtected = protectedRootPatterns(policy.filesystem.rules, followedAllowRead);
  const followedDenyRead = followedRules
    .filter(([rule]) => rule.access === "deny")
    .map(([, path]) => path);
  const followedDenyWrite = followedRules
    .filter(([rule]) => rule.access === "deny" || (rule.access === "read-only" && rule.source !== "approval"))
    .map(([, path]) => path);
  const explicitPolicyDenyRead = [
    ...policy.filesystem.rules
      .filter((rule) => rule.access === "deny")
      .map((rule) => normalizedSelectorPath(rule.path, normalizeTempAlias(workspaceRoot))),
    ...policy.filesystem.rules
      .filter((rule) => rule.access === "deny" && rule.path.startsWith("**/"))
      .map((rule) => rule.path),
    ...followedDenyRead,
  ];
  const explicitPolicyDenyWrite = [
    ...policy.filesystem.rules
      .filter((rule) => rule.access === "deny" || (rule.access === "read-only" && rule.source !== "approval"))
      .map((rule) => normalizedSelectorPath(rule.path, normalizeTempAlias(workspaceRoot))),
    ...policy.filesystem.rules
      .filter((rule) => (rule.access === "deny" || (rule.access === "read-only" && rule.source !== "approval")) && rule.path.startsWith("**/"))
      .map((rule) => rule.path),
    ...followedDenyWrite,
  ];

  return {
    ...config,
    filesystem: {
      ...config.filesystem,
      allowRead: [...new Set([
        ...(config.filesystem.allowRead ?? []),
        ...followedAllowRead,
      ])].filter((entry) => !isCoveredByExplicitDeny(entry, explicitPolicyDenyRead)),
      allowWrite: [...new Set([
        ...(config.filesystem.allowWrite ?? []),
        ...followedAllowWrite,
      ])].filter((entry) => !isCoveredByExplicitDeny(entry, explicitPolicyDenyWrite)),
      denyRead: [...new Set([
        ...(config.filesystem.denyRead ?? []),
        ...deniedFiles,
        ...followedProtected,
        ...followedDenyRead,
      ])],
      denyWrite: [...new Set([
        ...(config.filesystem.denyWrite ?? []),
        ...followedProtected,
        ...followedDenyWrite,
      ])],
    },
  };
};
