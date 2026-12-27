import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  appendAllowedFilesystemRule,
  loadExtensionConfig,
  type AccessPolicy,
  type FilesystemAccess as FilesystemRuleAccess,
  type FilesystemRule,
  type FrozenSandboxModes,
} from "../../config/index.ts";
import { realpath } from "node:fs/promises";
import { ConfirmationQueue } from "../confirmation-queue.ts";
import { normalizeTempAlias } from "../sandbox/config.ts";
import {
  evaluateFilesystemDetailed,
  followFallbackAccess,
  mostRestrictiveFilesystemDecision,
  type FilesystemDecision,
  type FilesystemOperation,
} from "../policy/filesystem.ts";
import {
  canonicalizeWorkspace,
  normalizeToolPath,
  resolveAccessTarget,
  selectReadPath,
  type CanonicalWorkspace,
} from "./paths.ts";
import { detectProjectRoot } from "./project.ts";
import { promptFilesystemAccess, type FilesystemPromptChoice } from "./prompt.ts";

export interface FilesystemAuthorization {
  readonly path: string;
  readonly canonicalPath: string;
  readonly withinWorkspace: boolean;
  readonly decision: FilesystemDecision;
}

export interface SessionFilesystemApproval {
  readonly pattern: string;
  readonly access: FilesystemRuleAccess;
}

export const formatUnapprovedAskReason = (options: {
  readonly nested: boolean;
  readonly hasUI: boolean;
}): string => {
  if (options.nested) {
    return "Nested tool calls cannot prompt for outside-workspace access; use a direct tool call or approve the resource first.";
  }
  if (!options.hasUI) {
    return "Outside-workspace access requires interactive UI confirmation.";
  }
  return "Outside-workspace access was denied.";
};

const GLOB_METACHAR_PATTERN = /[*?[\]{}]/;

export interface FilesystemAccessOptions {
  readonly sessionTempDir?: string | undefined;
  readonly frozenModes?: FrozenSandboxModes | undefined;
  readonly loadConfig?: () => Promise<AccessPolicy>;
  readonly confirmationQueue?: ConfirmationQueue;
  readonly persistRule?: (rule: FilesystemRule) => Promise<void>;
}

interface PendingPrompt {
  readonly controller: AbortController;
  readonly promise: Promise<FilesystemAuthorization>;
  callers: number;
}

const awaitWithSignal = (
  promise: Promise<FilesystemAuthorization>,
  fallback: FilesystemAuthorization,
  release: () => void,
  signal?: AbortSignal,
): Promise<FilesystemAuthorization> => {
  if (signal?.aborted) {
    release();
    return Promise.resolve(fallback);
  }
  if (signal === undefined) return promise.finally(release);

  return new Promise<FilesystemAuthorization>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      release();
      resolve(fallback);
    };

    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (result) => { signal.removeEventListener("abort", onAbort); release(); resolve(result); },
      (error) => { signal.removeEventListener("abort", onAbort); release(); reject(error); },
    );
  });
};

export class FilesystemAccess {
  readonly cwd: string;
  readonly sessionApprovals: SessionFilesystemApproval[] = [];
  private readonly options: FilesystemAccessOptions;
  private readonly workspace: Promise<CanonicalWorkspace>;
  private tempPrefixes: Promise<readonly string[]> | undefined;
  private readonly confirmationQueue: ConfirmationQueue;
  private readonly pendingPrompts = new Map<string, PendingPrompt>();
  private generation = 0;

  constructor(cwd: string, options: FilesystemAccessOptions = {}) {
    this.cwd = cwd;
    this.options = options;
    this.workspace = canonicalizeWorkspace(cwd);
    this.confirmationQueue = options.confirmationQueue ?? new ConfirmationQueue();
  }

  async authorize(path: string, operation: FilesystemOperation): Promise<FilesystemAuthorization> {
    const [config, workspace] = await Promise.all([
      (this.options.loadConfig ?? loadExtensionConfig)(),
      this.workspace,
    ]);
    const effectiveConfig: AccessPolicy = {
      ...config,
      filesystem: {
        ...config.filesystem,
        ...(this.options.frozenModes === undefined ? {} : {
          externalRead: this.options.frozenModes.externalRead,
          externalWrite: this.options.frozenModes.externalWrite,
        }),
        rules: this.getEffectiveRules(config.filesystem.rules, operation),
      },
    };
    const normalized = normalizeToolPath(path, workspace.cwd);
    const selected = operation === "read" ? await selectReadPath(normalized) : normalized;
    const target = await resolveAccessTarget(selected, workspace);
    const lexical = evaluateFilesystemDetailed(effectiveConfig, workspace.cwd, target.path, operation);
    const canonical = evaluateFilesystemDetailed(
      effectiveConfig,
      workspace.canonicalRoot,
      target.canonicalPath,
      operation,
      followFallbackAccess(effectiveConfig, workspace.cwd, target.path),
    );
    let decision = target.path !== target.canonicalPath && !lexical.explicitDeny && canonical.matchedRule && canonical.decision === "allow"
      ? "allow"
      : mostRestrictiveFilesystemDecision([lexical.decision, canonical.decision]);

    if (decision !== "allow" && !lexical.explicitDeny && !canonical.explicitDeny) {
      if (await this.withinRuntimeTemp(target)) {
        decision = "allow";
      }
    }

    return { ...target, decision };
  }

  async filter(paths: readonly string[], operation: FilesystemOperation = "read"): Promise<string[]> {
    const decisions = await Promise.all(paths.map(async (path) => {
      try {
        return { path, allowed: (await this.authorize(path, operation)).decision === "allow" };
      } catch {
        return { path, allowed: false };
      }
    }));
    return decisions.filter(({ allowed }) => allowed).map(({ path }) => path);
  }

  async permits(path: string, operation: FilesystemOperation = "read"): Promise<boolean> {
    return (await this.authorize(path, operation)).decision === "allow";
  }

  async request(
    path: string,
    operation: FilesystemOperation,
    label: string,
    ctx: ExtensionContext,
    signal?: AbortSignal,
    options?: { readonly allowPrompt?: boolean },
  ): Promise<FilesystemAuthorization> {
    const authorization = await this.authorize(path, operation);
    if (signal?.aborted) return { ...authorization, decision: authorization.decision === "deny" ? "deny" : "ask" };
    if (authorization.decision !== "ask") return authorization;
    if (options?.allowPrompt === false || !ctx.hasUI) return authorization;

    const key = `${authorization.path}:${operation}`;
    let prompt = this.pendingPrompts.get(key);
    if (prompt === undefined) {
      const controller = new AbortController();
      prompt = {
        controller,
        callers: 0,
        promise: this.promptAccess(authorization, operation, label, ctx, controller.signal).finally(() => {
          if (this.pendingPrompts.get(key) === prompt) this.pendingPrompts.delete(key);
        }),
      };
      this.pendingPrompts.set(key, prompt);
    }

    const shared = prompt;
    shared.callers++;
    let released = false;
    return awaitWithSignal(shared.promise, authorization, () => {
      if (released) return;
      released = true;
      if (--shared.callers === 0) {
        if (this.pendingPrompts.get(key) === shared) this.pendingPrompts.delete(key);
        shared.controller.abort();
      }
    }, signal);
  }

  private async promptAccess(
    authorization: FilesystemAuthorization,
    operation: FilesystemOperation,
    label: string,
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): Promise<FilesystemAuthorization> {
    const promptGeneration = this.generation;
    return this.confirmationQueue.prompt(async (queueSignal) => {
      if (queueSignal.aborted || this.generation !== promptGeneration) return authorization;
      const current = await this.authorize(authorization.path, operation);
      if (current.decision !== "ask") return current;

      const workspace = await this.workspace;
      const projectRoot = await detectProjectRoot(authorization.path, { boundary: workspace.canonicalRoot });
      const ruleAccess: FilesystemRuleAccess = operation === "read" ? "read-only" : "read-write";
      const projectPattern = projectRoot !== undefined ? `${projectRoot.replace(/\/+$/, "")}/**` : undefined;
      const canonicalProjectRoot = projectRoot !== undefined
        ? (await resolveAccessTarget(projectRoot, workspace)).canonicalPath
        : undefined;

      const choice = await promptFilesystemAccess({
        path: authorization.path,
        label,
        projectPattern,
        ctx,
        signal: queueSignal,
      });

      if (queueSignal.aborted || this.generation !== promptGeneration) return authorization;

      return this.handlePromptChoice(
        choice,
        authorization,
        label,
        ruleAccess,
        projectPattern,
        canonicalProjectRoot,
        ctx,
        () => !queueSignal.aborted && this.generation === promptGeneration,
      );
    }, authorization, signal);
  }

  private async handlePromptChoice(
    choice: FilesystemPromptChoice,
    authorization: FilesystemAuthorization,
    label: string,
    ruleAccess: FilesystemRuleAccess,
    projectPattern: string | undefined,
    expectedCanonicalProjectRoot: string | undefined,
    ctx: ExtensionContext,
    isCurrent: () => boolean,
  ): Promise<FilesystemAuthorization> {
    if (!isCurrent()) return authorization;

    const project = choice === "allow-project" || choice === "always-allow-project";
    if (choice === "deny" || project && projectPattern === undefined) {
      ctx.ui.notify(`User denied outside-workspace access: ${label} ${authorization.path}`, "warning");
      return authorization;
    }

    const operation: FilesystemOperation = ruleAccess === "read-only" ? "read" : "write";
    const current = await this.authorize(authorization.path, operation);
    if (!isCurrent()) return authorization;
    if (current.decision === "deny") {
      if (ctx.hasUI) ctx.ui.notify(`Access is not permitted: ${label} ${authorization.path}`, "warning");
      return current;
    }
    if (current.decision === "allow") return current;

    const pattern = project ? projectPattern! : authorization.path;
    const rawTarget = project ? pattern.slice(0, -3) : pattern;
    const target = await resolveAccessTarget(rawTarget, await this.workspace);
    if (!isCurrent()) return authorization;
    const expectedCanonical = project ? expectedCanonicalProjectRoot : authorization.canonicalPath;
    if (expectedCanonical !== undefined && target.canonicalPath !== expectedCanonical) {
      if (ctx.hasUI) ctx.ui.notify(`Target changed before approval; please re-request access: ${authorization.path}`, "warning");
      return authorization;
    }

    const isSymlink = normalizeTempAlias(target.path) !== target.canonicalPath;
    const canonicalPattern = project ? `${target.canonicalPath}/**` : target.canonicalPath;
    const approvedPattern = isSymlink ? canonicalPattern : pattern;

    const permanent = choice === "always-allow-file" || choice === "always-allow-project";
    const hasGlobChars = GLOB_METACHAR_PATTERN.test(target.canonicalPath) || (!isSymlink && GLOB_METACHAR_PATTERN.test(rawTarget));
    if (permanent && hasGlobChars) {
      if (ctx.hasUI) ctx.ui.notify(`Cannot permanently approve path containing wildcard characters: ${target.canonicalPath}`, "warning");
      return authorization;
    }

    if (permanent) {
      const persisted = await this.persistRule({
        path: approvedPattern,
        access: ruleAccess,
        source: "approval",
      }, ctx);
      if (!persisted || !isCurrent()) return authorization;
    }

    // Keep alias spellings and glob metacharacters out of session approvals so rules cannot widen unexpectedly.
    if (!isSymlink && !GLOB_METACHAR_PATTERN.test(rawTarget)) this.addSessionApproval(pattern, ruleAccess);
    if (!GLOB_METACHAR_PATTERN.test(target.canonicalPath)) this.addSessionApproval(canonicalPattern, ruleAccess);
    ctx.ui.notify(
      `User ${permanent ? "permanently approved" : "approved"} outside-workspace${project ? " project" : ""} access: ${label} ${approvedPattern}`,
      "info",
    );
    return project ? this.authorize(authorization.path, operation)
      : { ...authorization, decision: "allow" };
  }

  private addSessionApproval(pattern: string, access: FilesystemRuleAccess): void {
    const existingIndex = this.sessionApprovals.findIndex((approval) => approval.pattern === pattern);
    if (existingIndex >= 0) {
      const existing = this.sessionApprovals[existingIndex];
      const mergedAccess: FilesystemRuleAccess = existing?.access === "read-write" || access === "read-write"
        ? "read-write"
        : access;
      this.sessionApprovals[existingIndex] = { pattern, access: mergedAccess };
      return;
    }

    this.sessionApprovals.push({ pattern, access });
  }

  private async persistRule(rule: FilesystemRule, ctx: ExtensionContext): Promise<boolean> {
    try {
      if (this.options.persistRule) {
        await this.options.persistRule(rule);
      } else {
        await appendAllowedFilesystemRule(rule);
      }
      return true;
    } catch (error) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Failed to persist filesystem access to config: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }
      return false;
    }
  }

  private async withinRuntimeTemp(target: { readonly canonicalPath: string }): Promise<boolean> {
    if (this.tempPrefixes === undefined) {
      const candidate = this.options.sessionTempDir;
      this.tempPrefixes = candidate === undefined
        ? Promise.resolve([])
        : realpath(candidate).then((canonical) => [canonical], () => []);
    }
    const prefixes = await this.tempPrefixes;
    return prefixes.some((prefix) =>
      target.canonicalPath === prefix || target.canonicalPath.startsWith(`${prefix}/`));
  }

  getEffectiveRules(
    baseRules: readonly FilesystemRule[] = [],
    operation?: FilesystemOperation,
  ): readonly FilesystemRule[] {
    const rules = [...baseRules];
    for (const approval of this.sessionApprovals) {
      // A read approval does not deny a later request to approve writes.
      if (operation === "write" && approval.access === "read-only") continue;
      const existingIndex = rules.findIndex((r) => r.path === approval.pattern);
      if (existingIndex >= 0) {
        const existing = rules[existingIndex]!;
        // Explicit deny and explicit policy read-only restrictions must always take precedence over session approval.
        if (existing.access === "deny") continue;
        if (existing.access === "read-only" && existing.source !== "approval") continue;

        const access: FilesystemRuleAccess = existing.access === "read-write" || approval.access === "read-write"
          ? "read-write"
          : approval.access;
        rules[existingIndex] = { ...existing, path: existing.path, access, source: "approval" };
      } else {
        rules.push({ path: approval.pattern, access: approval.access, source: "approval" });
      }
    }
    return rules;
  }

  clear(): void {
    ++this.generation;
    this.sessionApprovals.length = 0;
    for (const prompt of this.pendingPrompts.values()) prompt.controller.abort();
    this.pendingPrompts.clear();
  }
}
