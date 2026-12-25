import { SandboxManager, type NetworkHostPattern, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { BashOperations, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { evaluateNetwork } from "../policy/network.ts";
import { canonicalizeWorkspace, type CanonicalWorkspace } from "../filesystem/paths.ts";
import { appendAllowedNetworkHost, loadExtensionConfig, type AccessPolicy, type ExtensionConfig, type FilesystemRule } from "../../config/index.ts";
import { networkKey, SessionApprovals } from "./approvals.ts";
import { createEffectiveSandboxConfig, resolveRuntimeTempDir } from "./config.ts";
import { createSandboxedBashOperations } from "./spawn.ts";
import { CONFIRMATION_TIMEOUT_MS, ConfirmationQueue } from "../confirmation-queue.ts";

export interface SandboxManagerLike {
  isSandboxingEnabled(): boolean;
  isSupportedPlatform(): boolean;
  checkDependenciesAsync(): Promise<{ readonly errors: readonly string[] }>;
  initialize(
    config: SandboxRuntimeConfig,
    ask: (request: NetworkHostPattern) => Promise<boolean>,
    enableLogMonitor?: boolean,
  ): Promise<void>;
  reset(): Promise<void>;
}

type SandboxState =
  | { readonly kind: "starting" }
  | {
      readonly kind: "ready";
      readonly workspace: CanonicalWorkspace;
      readonly config: SandboxRuntimeConfig;
    }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "stopped" };

export interface SandboxStatus {
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly workspace: string;
  readonly reason: string | undefined;
  readonly network: { allowedDomains: readonly string[]; deniedDomains: readonly string[]; strictAllowlist: boolean } | undefined;
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

export interface ChildSandboxSessionOptions {
  readonly cwd?: string;
  readonly sessionTempDir?: string;
  readonly readOnly?: boolean;
  readonly getEffectiveFilesystemRules?: ((baseRules: readonly FilesystemRule[]) => readonly FilesystemRule[]) | undefined;
}

export interface ChildSandboxSession {
  readonly operations: BashOperations;
  status(): SandboxStatus;
}

interface EffectiveConfigCache {
  readonly configVersion: ExtensionConfig;
  readonly sessionRulesSignature: string;
  readonly effectiveSandboxConfig: SandboxRuntimeConfig;
}

export class SandboxController {
  private readonly manager: SandboxManagerLike;
  private readonly loadConfig: typeof loadExtensionConfig;
  private readonly confirmationQueue: ConfirmationQueue;
  private readonly getEffectiveFilesystemRules?: ((baseRules: readonly FilesystemRule[]) => readonly FilesystemRule[]) | undefined;
  private readonly sessionTempDir?: string;
  private readonly readOnly: boolean;

  constructor(
    manager: SandboxManagerLike = SandboxManager,
    loadConfig: typeof loadExtensionConfig = loadExtensionConfig,
    confirmationQueue: ConfirmationQueue = new ConfirmationQueue(),
    getEffectiveFilesystemRules?: ((baseRules: readonly FilesystemRule[]) => readonly FilesystemRule[]) | undefined,
    options: { readonly sessionTempDir?: string; readonly readOnly?: boolean } = {},
  ) {
    this.manager = manager;
    this.loadConfig = loadConfig;
    this.confirmationQueue = confirmationQueue;
    this.getEffectiveFilesystemRules = getEffectiveFilesystemRules;
    this.sessionTempDir = options.sessionTempDir;
    this.readOnly = options.readOnly ?? false;
  }

  private state: SandboxState = { kind: "starting" };
  private generation = 0;
  private approvals: SessionApprovals | undefined;
  private lifecycle: Promise<void> = Promise.resolve();
  private tempDirPath: string | undefined;
  private effectiveCache: EffectiveConfigCache | undefined;

  readonly operations: BashOperations = createSandboxedBashOperations({
    isAvailable: () => this.state.kind === "ready",
    unavailableReason: () => this.state.kind === "unavailable" ? this.state.reason : this.state.kind,
    onCleanupFailure: () => {
      this.state = { kind: "unavailable", reason: "sandbox command cleanup failed" };
    },
    onExecutionPrevented: (command, reason) => this.approvals?.notifyExecutionPrevented(command, reason),
    customConfigFor: () => this.sessionConfig(),
  });

  forChildSession(options: ChildSandboxSessionOptions = {}): ChildSandboxSession {
    return {
      operations: createSandboxedBashOperations({
        isAvailable: () => this.state.kind === "ready",
        unavailableReason: () => this.state.kind === "unavailable" ? this.state.reason : this.state.kind,
        onCleanupFailure: () => {
          this.state = { kind: "unavailable", reason: "sandbox command cleanup failed" };
        },
        onExecutionPrevented: (command, reason) => this.approvals?.notifyExecutionPrevented(command, reason),
        customConfigFor: () => this.sessionConfig(options),
      }),
      status: () => this.status(),
    };
  }

  start(ctx: ExtensionContext): Promise<void> {
    return this.enqueue(() => this.startCurrent(ctx));
  }

  shutdown(): Promise<void> {
    return this.enqueue(() => this.shutdownCurrent());
  }

  private async startCurrent(ctx: ExtensionContext): Promise<void> {
    const generation = ++this.generation;
    this.approvals?.clear();
    this.approvals = undefined;
    this.effectiveCache = undefined;
    this.state = { kind: "starting" };
    let approvals: SessionApprovals | undefined;
    let initializationAttempted = false;
    try {
      if (this.manager.isSandboxingEnabled()) await this.manager.reset();
      if (process.platform !== "darwin" || !this.manager.isSupportedPlatform()) {
        throw new Error(`platform ${process.platform} is unsupported`);
      }
      const [extensionConfig, workspace, tempDir] = await Promise.all([
        this.loadConfig(),
        canonicalizeWorkspace(ctx.cwd),
        resolveRuntimeTempDir(),
      ]);
      if (tempDir.warning !== undefined && ctx.hasUI) ctx.ui.notify(tempDir.warning, "warning");
      let currentPolicy: AccessPolicy = extensionConfig;
      const dependencies = await this.manager.checkDependenciesAsync();
      if (dependencies.errors.length > 0) throw new Error(dependencies.errors.join("; "));
      const effectiveTempDir = this.sessionTempDir ?? tempDir.path;
      this.tempDirPath = effectiveTempDir;
      const config = await createEffectiveSandboxConfig(workspace.canonicalRoot, currentPolicy, {
        tempDir: effectiveTempDir,
        readOnly: this.readOnly,
      });

      const currentApprovals = new SessionApprovals({
        hasUI: ctx.hasUI,
        promptNetwork: (request) => this.confirmationQueue.prompt(async (signal) => {
          const key = networkKey(request);
          const choice = await ctx.ui.select(
            `Allow bash to connect to ${key}?`,
            ["Allow once", "Always allow", "Deny"],
            { timeout: CONFIRMATION_TIMEOUT_MS, signal },
          );
          if (choice === "Always allow") return "always";
          if (choice === "Allow once") return "once";
          return "deny";
        }, "deny"),
        notify: (message, level) => ctx.ui.notify(message, level),
        persistAllowedHost: async (host) => {
          const updated = await appendAllowedNetworkHost(host);
          currentPolicy = updated;
          if (this.state.kind === "ready") {
            const allowed = new Set([...(this.state.config.network.allowedDomains ?? []), host]);
            this.state = {
              ...this.state,
              config: {
                ...this.state.config,
                network: {
                  ...this.state.config.network,
                  allowedDomains: [...allowed],
                },
              },
            };
          }
        },
      }, () => this.generation === generation && this.approvals === currentApprovals);
      approvals = currentApprovals;
      this.approvals = approvals;

      initializationAttempted = true;
      await this.manager.initialize(config, async (request: NetworkHostPattern) => {
        if (this.generation !== generation || this.approvals !== currentApprovals) return false;
        const decision = evaluateNetwork(currentPolicy, request.host, request.port);
        if (decision === "deny") return false;
        if (decision === "allow") return true;
        return currentApprovals.requestNetwork(request);
      }, true);
      if (this.generation !== generation || this.approvals !== approvals) { await this.manager.reset(); return; }
      this.state = { kind: "ready", workspace, config };
    } catch (error) {
      let reason = errorMessage(error);
      if (
        (initializationAttempted || this.manager.isSandboxingEnabled())
        && this.generation === generation
        && this.approvals === approvals
      ) {
        try {
          await this.manager.reset();
        } catch (resetError) {
          reason += `; sandbox reset failed: ${errorMessage(resetError)}`;
        }
      }
      if (this.generation === generation && this.approvals === approvals) {
        this.state = { kind: "unavailable", reason };
        if (ctx.hasUI) {
          ctx.ui.notify(
            `Sandbox unavailable: ${reason}\nBash and user_bash will not execute. No host fallback occurred.`,
            "warning",
          );
        }
      }
    }
  }

  private async shutdownCurrent(): Promise<void> {
    ++this.generation;
    this.approvals?.clear();
    this.approvals = undefined;
    this.effectiveCache = undefined;
    if (this.state.kind === "ready" || this.manager.isSandboxingEnabled()) {
      try { await this.manager.reset(); } catch { /* Bash remains unavailable after cleanup failure. */ }
    }
    this.state = { kind: "stopped" };
  }

  status(): SandboxStatus {
    return this.state.kind === "ready"
      ? {
          configured: true,
          enabled: true,
          workspace: this.state.workspace.canonicalRoot,
          reason: undefined,
          network: {
            allowedDomains: this.state.config.network.allowedDomains ?? [],
            deniedDomains: this.state.config.network.deniedDomains ?? [],
            strictAllowlist: this.state.config.network.strictAllowlist ?? false,
          },
        }
      : { configured: true, enabled: false, workspace: "unavailable", reason: this.state.kind === "unavailable" ? this.state.reason : this.state.kind, network: undefined };
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const current = this.lifecycle.then(operation);
    this.lifecycle = current.catch(() => undefined);
    return current;
  }

  private async sessionConfig(overrides?: ChildSandboxSessionOptions): Promise<SandboxRuntimeConfig> {
    if (this.state.kind !== "ready" || this.approvals === undefined) {
      const reason = this.state.kind === "unavailable" ? this.state.reason : this.state.kind;
      throw new Error(`Sandbox unavailable: ${reason}`);
    }

    const rulesProvider = overrides?.getEffectiveFilesystemRules ?? this.getEffectiveFilesystemRules;
    const targetCwd = overrides?.cwd ?? this.state.workspace.canonicalRoot;
    const targetTempDir = overrides?.sessionTempDir ?? this.tempDirPath;
    const targetReadOnly = overrides?.readOnly ?? this.readOnly;

    if (!rulesProvider && overrides === undefined) {
      return this.state.config;
    }

    const currentConfig = await this.loadConfig();
    const effectiveRules = rulesProvider ? rulesProvider(currentConfig.filesystem.rules) : currentConfig.filesystem.rules;
    const sessionRulesSignature = `${targetCwd}|${targetTempDir ?? ""}|${targetReadOnly}|` +
      effectiveRules.map((r) => `${r.path}:${r.access}:${r.follow ?? false}`).join(";");

    if (
      overrides === undefined &&
      this.effectiveCache !== undefined &&
      this.effectiveCache.configVersion === currentConfig &&
      this.effectiveCache.sessionRulesSignature === sessionRulesSignature
    ) {
      return this.effectiveCache.effectiveSandboxConfig;
    }

    const workspace = overrides?.cwd !== undefined
      ? (await canonicalizeWorkspace(targetCwd)).canonicalRoot
      : this.state.workspace.canonicalRoot;

    const dynamicPolicy: AccessPolicy = {
      ...currentConfig,
      filesystem: {
        ...currentConfig.filesystem,
        rules: effectiveRules,
      },
    };

    const effectiveSandboxConfig = await createEffectiveSandboxConfig(
      workspace,
      dynamicPolicy,
      { tempDir: targetTempDir, readOnly: targetReadOnly },
    );

    const mergedConfig: SandboxRuntimeConfig = {
      ...effectiveSandboxConfig,
      network: this.state.config.network,
    };

    if (overrides === undefined) {
      this.effectiveCache = {
        configVersion: currentConfig,
        sessionRulesSignature,
        effectiveSandboxConfig: mergedConfig,
      };
    }

    return mergedConfig;
  }
}
