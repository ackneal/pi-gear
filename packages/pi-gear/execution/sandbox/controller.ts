import { SandboxManager, type NetworkHostPattern, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { BashOperations, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { classifyNetworkRisk, evaluateNetwork, normalizeNetworkHost } from "../policy/network.ts";
import { canonicalizeWorkspace, type CanonicalWorkspace } from "../filesystem/paths.ts";
import { loadExtensionConfig, type AccessPolicy, type ExtensionConfig, type FilesystemRule, type FrozenSandboxModes, type NetworkMode } from "../../config/index.ts";
import { createEffectiveSandboxConfig, resolveRuntimeTempDir } from "./config.ts";
import { SecurityObserver, type SecurityObserverStats } from "./observer.ts";
import { createSandboxedBashOperations } from "./spawn.ts";
import { ConfirmationQueue } from "../confirmation-queue.ts";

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
      readonly networkMode: NetworkMode;
      readonly policyAllowedDomains: readonly string[];
      readonly monitorActive: boolean;
    }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "stopped" };

export interface SandboxStatus {
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly workspace: string;
  readonly reason: string | undefined;
  readonly network: { allowedDomains: readonly string[]; deniedDomains: readonly string[]; strictAllowlist: boolean } | undefined;
  readonly networkMode?: NetworkMode | undefined;
  readonly monitorActive?: boolean | undefined;
  readonly observer?: SecurityObserverStats | undefined;
  readonly sockets?: readonly string[] | undefined;
  readonly localPorts?: readonly number[] | undefined;
  readonly localBinding?: boolean | undefined;
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

export interface ChildSandboxSessionOptions {
  readonly cwd?: string | undefined;
  readonly sessionTempDir?: string | undefined;
  readonly readOnly?: boolean | (() => boolean) | undefined;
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

const resolveReadOnly = (value: boolean | (() => boolean) | undefined): boolean =>
  typeof value === "function" ? value() : (value ?? false);

const applyFrozenModes = (config: ExtensionConfig, frozenModes?: FrozenSandboxModes): ExtensionConfig => {
  if (frozenModes === undefined) return config;
  return {
    ...config,
    sandbox: {
      ...config.sandbox,
      enabled: frozenModes.enabled,
      network: {
        ...config.sandbox.network,
        mode: frozenModes.networkMode,
        strictAllowlist: frozenModes.networkMode === "strict",
      },
    },
    filesystem: {
      ...config.filesystem,
      externalRead: frozenModes.externalRead,
      externalWrite: frozenModes.externalWrite,
    },
  };
};

export class SandboxController {
  private readonly manager: SandboxManagerLike;
  private readonly loadConfig: typeof loadExtensionConfig;
  private readonly confirmationQueue: ConfirmationQueue;
  private readonly getEffectiveFilesystemRules?: ((baseRules: readonly FilesystemRule[]) => readonly FilesystemRule[]) | undefined;
  private readonly sessionTempDir?: string | undefined;
  private readonly readOnly: boolean | (() => boolean);
  private readonly frozenModes?: FrozenSandboxModes | undefined;

  constructor(
    manager: SandboxManagerLike = SandboxManager,
    loadConfig: typeof loadExtensionConfig = loadExtensionConfig,
    confirmationQueue: ConfirmationQueue = new ConfirmationQueue(),
    getEffectiveFilesystemRules?: ((baseRules: readonly FilesystemRule[]) => readonly FilesystemRule[]) | undefined,
    options: {
      readonly sessionTempDir?: string | undefined;
      readonly readOnly?: boolean | (() => boolean) | undefined;
      readonly frozenModes?: FrozenSandboxModes | undefined;
    } = {},
  ) {
    this.manager = manager;
    this.loadConfig = loadConfig;
    this.confirmationQueue = confirmationQueue;
    this.getEffectiveFilesystemRules = getEffectiveFilesystemRules;
    this.sessionTempDir = options.sessionTempDir;
    this.readOnly = options.readOnly ?? false;
    this.frozenModes = options.frozenModes;
  }

  private state: SandboxState = { kind: "starting" };
  private generation = 0;
  private readonly observer = new SecurityObserver();
  private lifecycle: Promise<void> = Promise.resolve();
  private tempDirPath: string | undefined;
  private effectiveCache: EffectiveConfigCache | undefined;

  readonly operations: BashOperations = createSandboxedBashOperations({
    isAvailable: () => this.state.kind === "ready",
    unavailableReason: () => this.state.kind === "unavailable" ? this.state.reason : this.state.kind,
    onCleanupFailure: () => {
      this.state = { kind: "unavailable", reason: "sandbox command cleanup failed" };
    },
    onExecutionPrevented: (command, reason) => {
      this.observer.record({
        workspace: this.state.kind === "ready" ? this.state.workspace.canonicalRoot : "unavailable",
        decision: "deny",
        source: "execution",
        reason: `${reason}: ${command.slice(0, 80)}`,
      });
    },
    customConfigFor: () => this.sessionConfig(),
    getGeneration: () => this.generation,
    getSessionTempDir: () => this.sessionTempDir ?? this.tempDirPath,
    allowSshAuthSock: () => this.state.kind === "ready" && (this.state.config.network.allowUnixSockets?.length ?? 0) > 0,
  });

  forChildSession(options: ChildSandboxSessionOptions = {}): ChildSandboxSession {
    return {
      operations: createSandboxedBashOperations({
        isAvailable: () => this.state.kind === "ready",
        unavailableReason: () => this.state.kind === "unavailable" ? this.state.reason : this.state.kind,
        onCleanupFailure: () => {
          this.state = { kind: "unavailable", reason: "sandbox command cleanup failed" };
        },
        onExecutionPrevented: (command, reason) => {
          this.observer.record({
            workspace: options.cwd ?? (this.state.kind === "ready" ? this.state.workspace.canonicalRoot : "unavailable"),
            decision: "deny",
            source: "execution",
            reason: `${reason}: ${command.slice(0, 80)}`,
          });
        },
        customConfigFor: () => this.sessionConfig(options),
        getGeneration: () => this.generation,
        getSessionTempDir: () => options.sessionTempDir ?? this.tempDirPath,
        allowSshAuthSock: () => this.state.kind === "ready" && (this.state.config.network.allowUnixSockets?.length ?? 0) > 0,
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
    this.observer.clear();
    this.effectiveCache = undefined;
    this.state = { kind: "starting" };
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
      const currentPolicy: AccessPolicy = applyFrozenModes(extensionConfig, this.frozenModes);
      const dependencies = await this.manager.checkDependenciesAsync();
      if (dependencies.errors.length > 0) throw new Error(dependencies.errors.join("; "));
      const effectiveTempDir = this.sessionTempDir ?? tempDir.path;
      this.tempDirPath = effectiveTempDir;
      const config = await createEffectiveSandboxConfig(workspace.canonicalRoot, currentPolicy, {
        tempDir: effectiveTempDir,
        readOnly: resolveReadOnly(this.readOnly),
      });

      initializationAttempted = true;
      await this.manager.initialize(config, async (request: NetworkHostPattern) => {
        if (this.generation !== generation) return false;
        const normalizedHost = normalizeNetworkHost(request.host);
        const decision = evaluateNetwork(currentPolicy, normalizedHost, request.port);
        const risk = classifyNetworkRisk(currentPolicy, normalizedHost, request.port);
        const allowed = decision === "allow";
        this.observer.record({
          workspace: workspace.canonicalRoot,
          destination: normalizedHost,
          port: request.port,
          decision: allowed ? "allow" : "deny",
          source: "callback",
          risk,
        });
        if (allowed && risk === "known-risk" && ctx.hasUI && this.observer.shouldAlertHost(normalizedHost)) {
          ctx.ui.notify(`Observed connection attempt to known-risk domain: ${normalizedHost}`, "warning");
        }
        return allowed;
      }, true);
      if (this.generation !== generation) { await this.manager.reset(); return; }
      const policyAllowedDomains = currentPolicy.sandbox.network.rules
        .filter((rule) => rule.access === "allow")
        .map((rule) => rule.host);
      this.state = {
        kind: "ready",
        workspace,
        config,
        networkMode: config.network.strictAllowlist ? "strict" : "observe",
        policyAllowedDomains,
        monitorActive: process.platform === "darwin",
      };
    } catch (error) {
      let reason = errorMessage(error);
      if (
        (initializationAttempted || this.manager.isSandboxingEnabled())
        && this.generation === generation
      ) {
        try {
          await this.manager.reset();
        } catch (resetError) {
          reason += `; sandbox reset failed: ${errorMessage(resetError)}`;
        }
      }
      if (this.generation === generation) {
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
    const shouldReset = this.state.kind === "ready" || this.manager.isSandboxingEnabled();
    ++this.generation;
    this.state = { kind: "stopped" };
    this.observer.clear();
    this.effectiveCache = undefined;
    if (shouldReset) {
      try { await this.manager.reset(); } catch { /* Bash remains unavailable after cleanup failure. */ }
    }
  }

  status(): SandboxStatus {
    return this.state.kind === "ready"
      ? {
          configured: true,
          enabled: true,
          workspace: this.state.workspace.canonicalRoot,
          reason: undefined,
          network: {
            allowedDomains: this.state.policyAllowedDomains,
            deniedDomains: this.state.config.network.deniedDomains ?? [],
            strictAllowlist: this.state.config.network.strictAllowlist ?? false,
          },
          networkMode: this.state.networkMode,
          monitorActive: this.state.monitorActive,
          observer: this.observer.stats(),
          sockets: this.state.config.network.allowUnixSockets,
          localPorts: this.state.config.network.allowLocalPorts,
          localBinding: this.state.config.network.allowLocalBinding,
        }
      : {
          configured: true,
          enabled: false,
          workspace: "unavailable",
          reason: this.state.kind === "unavailable" ? this.state.reason : this.state.kind,
          network: undefined,
          monitorActive: false,
          observer: this.observer.stats(),
        };
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const current = this.lifecycle.then(operation);
    this.lifecycle = current.catch(() => undefined);
    return current;
  }

  private async sessionConfig(overrides?: ChildSandboxSessionOptions): Promise<SandboxRuntimeConfig> {
    if (this.state.kind !== "ready") {
      const reason = this.state.kind === "unavailable" ? this.state.reason : this.state.kind;
      throw new Error(`Sandbox unavailable: ${reason}`);
    }

    const rulesProvider = overrides?.getEffectiveFilesystemRules ?? this.getEffectiveFilesystemRules;
    const targetCwd = overrides?.cwd ?? this.state.workspace.canonicalRoot;
    const targetTempDir = overrides?.sessionTempDir ?? this.tempDirPath;
    const targetReadOnly = overrides?.readOnly !== undefined
      ? resolveReadOnly(overrides.readOnly)
      : resolveReadOnly(this.readOnly);

    if (!rulesProvider && overrides === undefined) {
      return this.state.config;
    }

    const loadedConfig = await this.loadConfig();
    const currentConfig = applyFrozenModes(loadedConfig, this.frozenModes);
    const effectiveRules = rulesProvider ? rulesProvider(currentConfig.filesystem.rules) : currentConfig.filesystem.rules;
    const sessionRulesSignature = `${targetCwd}|${targetTempDir ?? ""}|${targetReadOnly}|` +
      effectiveRules.map((r) => `${r.path}:${r.access}:${r.follow ?? false}:${r.source ?? ""}`).join(";");

    if (
      overrides === undefined &&
      this.effectiveCache !== undefined &&
      this.effectiveCache.configVersion === loadedConfig &&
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
        configVersion: loadedConfig,
        sessionRulesSignature,
        effectiveSandboxConfig: mergedConfig,
      };
    }

    return mergedConfig;
  }
}
