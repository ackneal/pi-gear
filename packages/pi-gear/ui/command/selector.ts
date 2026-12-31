import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { CONFIRMATION_TIMEOUT_MS } from "../../execution/confirmation-queue.ts";
import { commandApprovalPrompt } from "./approval.ts";

export async function selectCommand(
  ctx: ExtensionToolContext,
  command: string,
  reason: string | undefined,
  directory: string | undefined,
  signal: AbortSignal,
  timeoutMs = CONFIRMATION_TIMEOUT_MS,
): Promise<string | undefined> {
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const deadline = hasTimeout ? Date.now() + timeoutMs : undefined;
  const resized = Symbol("selector resized");

  while (!signal.aborted && (deadline === undefined || Date.now() < deadline)) {
    const controller = new AbortController();
    const resize = () => controller.abort(resized);
    const selectionSignal = ctx.mode === "tui"
      ? AbortSignal.any([signal, controller.signal])
      : signal;

    if (ctx.mode === "tui") process.stdout.on("resize", resize);
    try {
      const remainingBeforeFormat = deadline === undefined ? undefined : deadline - Date.now();
      if (signal.aborted || (remainingBeforeFormat !== undefined && remainingBeforeFormat <= 0)) return undefined;
      const { title } = ctx.mode === "tui"
        ? commandApprovalPrompt(command, reason, directory, undefined, undefined, remainingBeforeFormat)
        : { title: ["Run command?", reason, [directory, `$ ${command}`].filter(Boolean).join("\n")].filter(Boolean).join("\n\n") };
      const timeout = deadline === undefined ? undefined : deadline - Date.now();
      if (signal.aborted || (timeout !== undefined && timeout <= 0)) return undefined;
      const choice = await ctx.ui.select(title, ["Run", "Edit", "Cancel"], {
        ...(timeout !== undefined ? { timeout } : {}),
        signal: selectionSignal,
        blockedKind: "permission",
      });

      // A choice from the old layout is never authorization, even if it won
      // the native promise race against resize cancellation.
      if (signal.aborted || (deadline !== undefined && Date.now() >= deadline)) return undefined;
      if (controller.signal.reason === resized) continue;
      return choice;
    } finally {
      if (ctx.mode === "tui") process.stdout.removeListener("resize", resize);
    }
  }
  return undefined;
}
