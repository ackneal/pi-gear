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
  "Assign teammates directly with team_board_post({ summary, detail?, assign: [\"<role>\" | \"<role>-<slug>\"], targetFiles? }) (for example worker-1, worker-2, researcher) to start them on demand, in parallel when possible. Idle teammates retain their sessions for later assignments. " +
  "State ownership and done criteria in the brief. For parallel edits, assign one worker per post with non-overlapping targetFiles. Gear rejects overlapping declared scopes for different workers while their assignments are queued or running; targetFiles does not restrict file access. " +
  "After assigning work, continue independent work or end your turn. Teammates wake you by assigning coordinator; passive posts do not wake anyone. Gear also notifies you if a teammate turn fails or ends without a handoff. Notifications wait while you are busy. Use team_board_read with detailRef for full details. " +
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
