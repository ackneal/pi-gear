export type FilesystemAccess = "deny" | "read-only" | "read-write";
export type ExternalAccessMode = "ask" | "deny";
export type NetworkAccess = "allow" | "deny";
export type NetworkMode = "observe" | "strict";

export interface FilesystemRule {
  readonly path: string;
  readonly access: FilesystemAccess;
  /** When true, the rule's access also applies to the symlink-resolved target of a matching path. */
  readonly follow?: boolean;
  /** Distinguishes interactive approval grants from explicit policy restrictions. */
  readonly source?: "policy" | "approval";
}

export interface NetworkRule {
  readonly host: string;
  readonly access: NetworkAccess;
}

export interface AccessPolicy {
  readonly filesystem: {
    readonly rules: readonly FilesystemRule[];
    readonly externalRead?: ExternalAccessMode;
    readonly externalWrite?: ExternalAccessMode;
  };
  readonly sandbox: {
    readonly enabled: boolean;
    readonly network: {
      readonly mode?: NetworkMode;
      readonly rules: readonly NetworkRule[];
      readonly strictAllowlist: boolean;
      readonly riskDomains?: readonly string[];
      readonly allowUnixSockets?: readonly string[];
      readonly allowLocalPorts?: readonly number[];
      readonly allowLocalBinding?: boolean;
    };
  };
}

export interface LspServerConfig {
  readonly extensions: readonly string[];
  readonly languageIds: Readonly<Record<string, string>>;
  readonly command: readonly string[];
}

export interface LspConfig {
  readonly servers: readonly LspServerConfig[];
  readonly idleTimeoutMinutes?: number;
}

export type SubagentExtensionInheritMode = "none" | "user" | "all";

export interface SubagentExtensionConfig {
  readonly inheritExtensions?: SubagentExtensionInheritMode;
  readonly extensionPaths?: readonly string[];
  readonly excludeExtensions?: readonly string[];
  readonly stallTimeoutSeconds?: number;
}

export type SecretSource =
  | { readonly source: "env"; readonly name: string }
  | { readonly source: "keychain"; readonly service: string };

export interface FrozenSandboxModes {
  readonly enabled: boolean;
  readonly networkMode: NetworkMode;
  readonly externalRead: ExternalAccessMode;
  readonly externalWrite: ExternalAccessMode;
}

export const HOST_MEMBER_ID = "coordinator";
export const MEMBER_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export interface TeamMemberConfig {
  readonly agent: string;
  readonly role?: string;
}

export interface TeamConfig {
  readonly members: Readonly<Record<string, TeamMemberConfig>>;
}

export interface ApprovalsConfig {
  /** Timeout for interactive approval dialogs in seconds. 0 waits indefinitely until response, Esc, or shutdown. */
  readonly timeoutSeconds?: number;
}

export const SOUND_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface NotificationConfig {
  /** Enable macOS desktop notifications via optional system terminal-notifier. */
  readonly enabled?: boolean;
  /** Notify when an agent run settles while the host window is not frontmost. */
  readonly onAgentSettled?: boolean;
  /** Optional sound name from /System/Library/Sounds or "default". */
  readonly sound?: string;
}

export interface ExtensionConfig extends AccessPolicy {
  readonly firecrawl?: { readonly apiKey?: SecretSource };
  readonly $schema?: string;
  readonly version: 1;
  readonly lsp?: LspConfig;
  readonly subagents?: SubagentExtensionConfig;
  readonly teams?: Readonly<Record<string, TeamConfig>>;
  readonly approvals?: ApprovalsConfig;
  readonly notifications?: NotificationConfig;
}
