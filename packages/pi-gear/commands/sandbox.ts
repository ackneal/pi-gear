import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadExtensionConfig, updateSandboxModes, type SandboxModeUpdate } from "../config/loader.ts";
import type { ExtensionConfig } from "../config/index.ts";
import type { ExecutionServices } from "../execution/index.ts";
import { effectiveNetworkMode } from "../execution/policy/network.ts";

export interface SandboxCommandOptions {
  readonly startupConfig?: ExtensionConfig;
  readonly loadConfig?: typeof loadExtensionConfig;
  readonly saveModes?: typeof updateSandboxModes;
}

const formatEffectiveLine = (
  label: string,
  effectiveValue: string,
  configuredValue: string,
): string => effectiveValue === configuredValue
  ? `${label}: ${effectiveValue}`
  : `${label}: ${effectiveValue} (configured: ${configuredValue}, restart required)`;

export async function handleSandboxCommand(
  args: string,
  ctx: ExtensionCommandContext,
  execution: ExecutionServices,
  options: SandboxCommandOptions = {},
): Promise<void> {
  if (args.trim().length > 0) {
    if (ctx.hasUI) {
      ctx.ui.notify("/gear:sandbox does not accept arguments; run /gear:sandbox to open the settings menu.", "warning");
    }
    return;
  }
  if (!ctx.hasUI) return;

  const load = options.loadConfig ?? loadExtensionConfig;
  const save = options.saveModes ?? updateSandboxModes;
  const configured = await load();
  const effective = options.startupConfig ?? configured;

  const effEnabled = effective.sandbox.enabled ? "enabled" : "disabled";
  const cfgEnabled = configured.sandbox.enabled ? "enabled" : "disabled";
  const effNet = effectiveNetworkMode(effective);
  const cfgNet = effectiveNetworkMode(configured);
  const effRead = effective.filesystem.externalRead ?? "ask";
  const cfgRead = configured.filesystem.externalRead ?? "ask";
  const effWrite = effective.filesystem.externalWrite ?? "ask";
  const cfgWrite = configured.filesystem.externalWrite ?? "ask";

  const choice = await ctx.ui.select(
    "Sandbox settings (mode changes apply after restart):",
    [
      formatEffectiveLine("Sandbox", effEnabled, cfgEnabled),
      formatEffectiveLine("Network", effNet, cfgNet),
      formatEffectiveLine("External read", effRead, cfgRead),
      formatEffectiveLine("External write", effWrite, cfgWrite),
      "Authorize external path",
      "Close",
    ],
  );

  if (choice === undefined || choice === "Close") return;

  if (choice === "Authorize external path") {
    const target = await ctx.ui.input?.("Path to authorize for this session or permanently:");
    if (!target || target.trim().length === 0) return;
    const op = await ctx.ui.select("Access type:", ["read", "write", "Cancel"]);
    if (op !== "read" && op !== "write") return;
    const access = execution.filesystem.forWorkspace(ctx.cwd);
    const before = await access.authorize(target.trim(), op);
    if (before.decision === "allow") {
      ctx.ui.notify(`Path is already permitted for ${op}: ${before.path}`, "info");
      return;
    }
    if (before.decision === "deny") {
      ctx.ui.notify(`Access is blocked by policy or external ${op} deny mode: ${before.path}`, "warning");
      return;
    }
    await access.request(target.trim(), op, op, ctx);
    return;
  }

  let update: SandboxModeUpdate | undefined;
  let confirmPrompt: string | undefined;

  if (choice.startsWith("Sandbox:")) {
    const nextEnabled = cfgEnabled !== "enabled";
    if (!nextEnabled) {
      confirmPrompt = "Disable sandbox? Host Bash will lose OS sandbox protections and run directly on the host. This choice persists across restarts.";
    }
    update = { enabled: nextEnabled };
  } else if (choice.startsWith("Network:")) {
    const nextMode = cfgNet === "observe" ? "strict" : "observe";
    if (nextMode === "observe") {
      confirmPrompt = "Switch network mode from strict to observe? Unknown proxied destinations will be allowed automatically and logged.";
    }
    update = { networkMode: nextMode };
  } else if (choice.startsWith("External read:")) {
    const nextRead = cfgRead === "ask" ? "deny" : "ask";
    if (nextRead === "ask") {
      confirmPrompt = "Relax external read mode from deny to ask? Unapproved external reads will prompt for confirmation.";
    }
    update = { externalRead: nextRead };
  } else if (choice.startsWith("External write:")) {
    const nextWrite = cfgWrite === "ask" ? "deny" : "ask";
    if (nextWrite === "ask") {
      confirmPrompt = "Relax external write mode from deny to ask? Unapproved external writes will prompt for confirmation.";
    }
    update = { externalWrite: nextWrite };
  }

  if (update === undefined) return;
  if (confirmPrompt !== undefined) {
    const confirmed = await ctx.ui.confirm("Confirm policy change", confirmPrompt);
    if (!confirmed) return;
  }

  try {
    const updated = await save(update);
    const pendingDiff =
      updated.sandbox.enabled !== effective.sandbox.enabled ||
      effectiveNetworkMode(updated) !== effNet ||
      (updated.filesystem.externalRead ?? "ask") !== effRead ||
      (updated.filesystem.externalWrite ?? "ask") !== effWrite;
    ctx.ui.setStatus?.(
      "gear:sandbox",
      pendingDiff
        ? "Sandbox settings pending restart"
        : !effective.sandbox.enabled
          ? "Sandbox disabled (host Bash)"
          : undefined,
    );
    ctx.ui.notify("Sandbox settings saved. Restart Pi for mode changes to take effect.", "info");
  } catch (error) {
    ctx.ui.notify(
      `Failed to save sandbox settings: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
  }
}
