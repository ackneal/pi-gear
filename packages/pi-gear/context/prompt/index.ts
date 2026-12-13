import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PLAN_POLICY =
  "Use task_state for multi-step tasks that require tracking progress. " +
  "Mark a step complete only after its doneWhen condition is met. " +
  "Update the plan only when the remaining steps are no longer valid.";

const TEAM_POLICY =
  "You are coordinator on the session's shared team board (team_board_post, team_board_list, team_board_read). " +
  "Available teammate roles by permissions and responsibility: " +
  "researcher (read-only workspace, GitHub, and web search), " +
  "worker (read-write implementation and shell commands), " +
  "reviewer (read-only code inspection and verification). " +
  "All teammates inherit user skills. " +
  "Assign teammates directly with team_board_post({ summary, detail?, assign: [\"<role>\" | \"<role>-<slug>\"] }) (for example worker-1, worker-2, researcher) to run them lazily and in parallel; idle teammates sleep without token cost and retain their session when assigned again. " +
  "State clear ownership, non-overlapping file scopes, and done criteria in public board briefs. " +
  "After assigning work, continue independent work or end your turn; teammates wake you by assigning coordinator. " +
  "Use team(action: \"start_workflow\" | \"advance\" | \"clear_workflow\" | \"retire\" | \"reset\" | \"status\") for optional workflows (implement-review, fix-verify, research-synthesis), retiring finished teammates, or resetting between unrelated tasks.";

export function setupPromptComposer(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event) => ({
    systemPrompt: composePrompt(
      event.systemPrompt,
      event.systemPromptOptions.selectedTools,
    ),
  }));
}

export function composePrompt(
  systemPrompt: string,
  selectedTools: string[] | undefined,
): string {
  const ownedBlock = /\n*<pi_gear_context>[\s\S]*?<\/pi_gear_context>\n*/;
  const base = ownedBlock.test(systemPrompt)
    ? systemPrompt.replace(new RegExp(ownedBlock.source, "g"), "\n").trimEnd()
    : systemPrompt;

  if (selectedTools === undefined) return base;
  const plan = selectedTools.includes("task_state");
  const team = selectedTools.includes("team");
  if (!plan && !team) return base;

  const sections: string[] = [];
  if (plan) sections.push(`Plan:\n${PLAN_POLICY}`);
  if (team) sections.push(`Team:\n${TEAM_POLICY}`);

  return `${base}\n\n<pi_gear_context>\n${sections.join("\n\n")}\n</pi_gear_context>`;
}
