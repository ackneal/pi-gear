import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import type { AccessPolicy, FilesystemAccess, FilesystemRule } from "../../config/index.ts";

export type FilesystemOperation = "read" | "write";
export type FilesystemDecision = "allow" | "ask" | "deny";

/** macOS aliases /tmp -> /private/tmp and /var -> /private/var; canonicalize so alias spellings cannot bypass policy rules. */
export const normalizeTempAlias = (path: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "darwin" && (path === "/tmp" || path.startsWith("/tmp/") || path === "/var" || path.startsWith("/var/"))
    ? `/private${path}`
    : path;

export const selectorPath = (selector: string, workspace: string): string =>
  selector === "~"
    ? homedir()
    : selector.startsWith("~/")
      ? join(homedir(), selector.slice(2))
      : selector.startsWith("/")
        ? selector
        : join(workspace, selector);

export const isHostSelector = (selector: string): boolean =>
  selector === "~" || selector.startsWith("~/") || selector.startsWith("/");

const globRegex = (pattern: string): RegExp => {
  let expression = "^";

  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character !== "*") {
      expression += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      continue;
    }
    if (pattern[index + 1] !== "*") {
      expression += "[^/]*";
      continue;
    }

    index += 1;
    if (pattern[index + 1] === "/") {
      index += 1;
      expression += "(?:.*/)?";
    } else if (index === pattern.length - 1 && pattern[index - 2] === "/") {
      expression = expression.slice(0, -1);
      expression += "(?:/.*)?";
    } else {
      expression += ".*";
    }
  }

  return new RegExp(`${expression}$`);
};

export const matchesFilesystemSelector = (selector: string, workspacePath: string): boolean =>
  globRegex(selector).test(workspacePath) ||
  (!selector.includes("*") && workspacePath.startsWith(`${selector}/`)) ||
  (selector.includes("*") && !selector.endsWith("/**") && globRegex(`${selector}/**`).test(workspacePath));

const relativeWorkspacePath = (workspaceRoot: string, path: string): string | undefined => {
  const candidate = relative(workspaceRoot, path);
  if (candidate === "" || candidate.startsWith(`..${sep}`) || candidate === "..") {
    return candidate === "" ? "" : undefined;
  }
  return candidate.split(sep).join("/");
};

const matchingRules = (
  policy: AccessPolicy,
  workspaceRoot: string,
  path: string,
  workspacePath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): FilesystemRule[] => {
  const rootRelativePath = path.replace(/^\/+/, "");
  const normalizedPath = normalizeTempAlias(path, platform);
  return policy.filesystem.rules.filter((rule) => isHostSelector(rule.path)
    ? matchesFilesystemSelector(selectorPath(rule.path, workspaceRoot), path)
      || matchesFilesystemSelector(normalizeTempAlias(selectorPath(rule.path, workspaceRoot), platform), normalizedPath)
    : (workspacePath !== undefined && matchesFilesystemSelector(rule.path, workspacePath))
      || (rule.access === "deny" && rule.path.startsWith("**/") && matchesFilesystemSelector(rule.path, rootRelativePath)));
};

const rank = (access: FilesystemAccess): number =>
  access === "deny" ? 3 : access === "read-only" ? 2 : 1;

export const decisionForAccess = (
  access: FilesystemAccess,
  operation: FilesystemOperation,
): FilesystemDecision => access === "deny" || (access === "read-only" && operation === "write")
  ? "deny"
  : "allow";

export interface FilesystemEvaluation {
  readonly decision: FilesystemDecision;
  readonly matchedRule: boolean;
  readonly explicitDeny: boolean;
}

export const evaluateFilesystemDetailed = (
  policy: AccessPolicy,
  workspaceRoot: string,
  path: string,
  operation: FilesystemOperation,
  followFallback?: FilesystemAccess,
  platform: NodeJS.Platform = process.platform,
): FilesystemEvaluation => {
  const workspacePath = relativeWorkspacePath(workspaceRoot, path);
  const withinWorkspace = workspacePath !== undefined;
  const matches = matchingRules(policy, workspaceRoot, path, workspacePath, platform);
  const externalMode = operation === "read"
    ? (policy.filesystem.externalRead ?? "ask")
    : (policy.filesystem.externalWrite ?? "ask");

  let access: FilesystemAccess | undefined = withinWorkspace ? "read-write" : undefined;
  let matchedRule = false;
  let explicitDeny = false;
  for (const rule of matches) {
    // An approval-derived read-only grant never restricts a narrower write grant or workspace write.
    if (operation === "write" && rule.access === "read-only" && rule.source === "approval") {
      continue;
    }
    matchedRule = true;
    if (rule.access === "deny") explicitDeny = true;
    const r = rank(rule.access);
    const currentRank = access === undefined ? 0 : rank(access);
    if (r > currentRank) {
      access = rule.access;
    }
  }

  if (access === undefined) {
    if (followFallback !== undefined) {
      const decision = decisionForAccess(followFallback, operation);
      return { decision, matchedRule: true, explicitDeny: followFallback === "deny" };
    }
    return { decision: externalMode, matchedRule: false, explicitDeny: false };
  }
  const decision = decisionForAccess(access, operation);
  return { decision, matchedRule, explicitDeny: explicitDeny || (decision === "deny" && matchedRule) };
};

export const evaluateFilesystem = (
  policy: AccessPolicy,
  workspaceRoot: string,
  path: string,
  operation: FilesystemOperation,
  followFallback?: FilesystemAccess,
): FilesystemDecision =>
  evaluateFilesystemDetailed(policy, workspaceRoot, path, operation, followFallback).decision;

/**
 * Most restrictive access among rules that opt into following symlinks
 * (`follow: true`) and match the given path. Used as the fallback access for
 * the symlink-resolved target, so explicit deny rules on the target still win.
 */
export const followFallbackAccess = (
  policy: AccessPolicy,
  workspaceRoot: string,
  path: string,
): FilesystemAccess | undefined => {
  const workspacePath = relativeWorkspacePath(workspaceRoot, path);
  let access: FilesystemAccess | undefined;
  for (const rule of matchingRules(policy, workspaceRoot, path, workspacePath)) {
    if (!rule.follow) continue;
    if (access === undefined || rank(rule.access) > rank(access)) access = rule.access;
  }
  return access;
};

export const mostRestrictiveFilesystemDecision = (
  decisions: readonly FilesystemDecision[],
): FilesystemDecision => decisions.includes("deny")
  ? "deny"
  : decisions.includes("ask")
    ? "ask"
    : "allow";
