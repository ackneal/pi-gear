import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { selectSubagentModel } from "./model-selector.ts";
import {
  canonicalSubagentId,
  FileModelSettingsStore,
  type SubagentId,
  type SubagentModelSetting,
} from "./model-settings.ts";
import type { ModelSelection } from "./types.ts";

export const DEFAULT_AGENT_IDS = ["gear:researcher", "gear:worker", "gear:reviewer"] as const;

export interface ModelResolutionResult {
  readonly selection: ModelSelection;
  readonly mode: "inherit" | "override";
  readonly source: "main" | "runtime" | "definition";
}

export interface SubagentSummary {
  id: SubagentId;
  mode: "inherit" | "override";
  source: "main" | "runtime" | "definition";
  modelSelection: ModelSelection;
  available: boolean;
  teamStatus?: "active" | "inactive" | "unassigned";
  agentExists?: boolean;
}

export interface ModelSettingsStore {
  load(): Promise<void>;
  error(): string | undefined;
  get(id: SubagentId): SubagentModelSetting | undefined;
  set(id: SubagentId, setting: SubagentModelSetting | undefined): Promise<void>;
}

export interface SubagentSettingsOptions {
  readonly getAgentIds?: () => readonly string[];
  readonly getAllAgentIds?: () => readonly string[];
  readonly describeAgent?: (agentId: string) => {
    readonly teamStatus: "active" | "inactive" | "unassigned";
    readonly exists: boolean;
  };
  readonly getPreferredModel?: (agentId: string) => string | undefined;
}

export interface SubagentSettings {
  resolve(id: SubagentId, ctx: ExtensionContext, preferredModel?: string): ModelSelection;
  resolveWithSource(id: SubagentId, ctx: ExtensionContext, preferredModel?: string): ModelResolutionResult;
  summaries(ctx: ExtensionContext): SubagentSummary[];
  settingsError(): string | undefined;
  configure(args: string, ctx: ExtensionCommandContext): Promise<void>;
}

function modelChoices(ctx: ExtensionCommandContext) {
  return ctx.scopedModels.length > 0
    ? [...ctx.scopedModels]
    : ctx.modelRegistry.getAvailable().map((model) => ({ model }));
}

async function selectOption<T extends string>(
  ctx: ExtensionCommandContext,
  title: string,
  options: readonly T[],
): Promise<T | undefined> {
  return await ctx.ui.select(title, [...options]) as T | undefined;
}

function mainModelSelection(ctx: ExtensionContext): ModelSelection {
  return {
    ...(ctx.model ? { model: `${ctx.model.provider}/${ctx.model.id}` } : {}),
    ...(ctx.thinkingLevel ? { thinkingLevel: ctx.thinkingLevel } : {}),
  };
}

function isModelAvailable(selection: ModelSelection, availableModels: readonly { provider: string; id: string }[]): boolean {
  if (!selection.model) return false;
  const slash = selection.model.indexOf("/");
  if (slash <= 0 || slash === selection.model.length - 1) {
    return false;
  }
  const provider = selection.model.slice(0, slash);
  const modelId = selection.model.slice(slash + 1);
  return availableModels.some((model) => model.provider === provider && model.id === modelId);
}

function resolveModelSelection(
  setting: SubagentModelSetting | undefined,
  preferredModel: string | undefined,
  ctx: ExtensionContext,
): ModelResolutionResult {
  if (setting?.mode === "override") {
    return {
      selection: { model: `${setting.provider}/${setting.model}`, thinkingLevel: setting.thinkingLevel },
      mode: "override",
      source: "runtime",
    };
  }
  if (setting?.mode === "inherit") {
    return {
      selection: mainModelSelection(ctx),
      mode: "inherit",
      source: "runtime",
    };
  }
  if (preferredModel) {
    return {
      selection: {
        model: preferredModel,
        ...(ctx.thinkingLevel ? { thinkingLevel: ctx.thinkingLevel } : {}),
      },
      mode: "override",
      source: "definition",
    };
  }
  return {
    selection: mainModelSelection(ctx),
    mode: "inherit",
    source: "main",
  };
}

async function selectSubagent(
  args: string,
  candidates: readonly string[],
  ctx: ExtensionCommandContext,
): Promise<SubagentId | undefined> {
  const requested = args.trim();
  if (requested) {
    if (candidates.includes(requested)) return requested;
    const legacy = canonicalSubagentId(requested);
    if (legacy !== requested && candidates.includes(legacy)) return legacy;
  }

  const selected = await selectOption(ctx, "Configure agent model", candidates);
  return selected && candidates.includes(selected) ? selected : undefined;
}

export function setupSubagentSettings(
  pi: ExtensionAPI,
  settingsStore: ModelSettingsStore = new FileModelSettingsStore(),
  options: SubagentSettingsOptions = {},
): SubagentSettings {
  pi.on("session_start", async () => settingsStore.load());

  const listCandidates = (): readonly string[] => {
    const ids = new Set<string>(DEFAULT_AGENT_IDS);
    for (const id of options.getAgentIds?.() ?? []) {
      ids.add(id);
    }
    return [...ids];
  };

  const listSummaryAgentIds = (): readonly string[] => {
    const ids = new Set<string>(listCandidates());
    for (const id of options.getAllAgentIds?.() ?? []) {
      ids.add(id);
    }
    return [...ids];
  };

  const resolveWithSource = (id: SubagentId, ctx: ExtensionContext, preferredModel?: string): ModelResolutionResult => {
    const effectivePreferred = preferredModel ?? options.getPreferredModel?.(id);
    return resolveModelSelection(settingsStore.get(id), effectivePreferred, ctx);
  };

  const resolve = (id: SubagentId, ctx: ExtensionContext, preferredModel?: string): ModelSelection =>
    resolveWithSource(id, ctx, preferredModel).selection;

  return {
    resolve,
    resolveWithSource,
    summaries(ctx) {
      const availableModels = ctx.modelRegistry.getAvailable();

      return listSummaryAgentIds().map((id) => {
        const setting = settingsStore.get(id);
        const preferred = options.getPreferredModel?.(id);
        const resolved = resolveModelSelection(setting, preferred, ctx);
        const info = options.describeAgent?.(id);

        return {
          id,
          mode: resolved.mode,
          source: resolved.source,
          modelSelection: resolved.selection,
          available: resolved.source === "main" || (resolved.source === "runtime" && resolved.mode === "inherit")
            ? ctx.model !== undefined
            : isModelAvailable(resolved.selection, availableModels),
          ...(info ? { teamStatus: info.teamStatus, agentExists: info.exists } : {}),
        };
      });
    },
    settingsError: () => settingsStore.error(),
    async configure(args, ctx) {
      const id = await selectSubagent(args, listCandidates(), ctx);
      if (!id) return;

      const action = await selectOption(ctx, `${id} model`, ["Inherit from main", "Choose model", "Use definition default"]);
      if (!action) return;

      try {
        if (action === "Use definition default") {
          await settingsStore.set(id, undefined);
          ctx.ui.notify(`${id} cleared; using definition default or main model`, "info");
          return;
        }

        let setting: SubagentModelSetting = { mode: "inherit" };
        if (action === "Choose model") {
          const selected = await selectSubagentModel(
            ctx,
            `Select ${id} model`,
            modelChoices(ctx),
            resolve(id, ctx).thinkingLevel ?? "off",
          );
          if (!selected) return;
          setting = {
            mode: "override",
            provider: selected.choice.model.provider,
            model: selected.choice.model.id,
            thinkingLevel: selected.thinkingLevel,
          };
        }

        await settingsStore.set(id, setting);
        ctx.ui.notify(`${id} ${setting.mode} saved as the default`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  };
}
