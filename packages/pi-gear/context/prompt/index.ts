import type {
  ExtensionAPI,
  NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";

export const GEAR_PROMPT_SECTION = "pi_gear_context";

const PLAN_POLICY =
  "Use task_state for multi-step tasks that require tracking progress. " +
  "Mark a step complete only after its doneWhen condition is met. " +
  "Update the plan only when the remaining steps are no longer valid.";

const TEAM_POLICY =
  "You are coordinator on the session's shared team board (team_board_post, team_board_list, team_board_read). " +
  "Default teammate roles by permissions and responsibility: " +
  "researcher (read-only workspace, GitHub, and web search), " +
  "worker (read-write implementation and shell commands), " +
  "reviewer (read-only code inspection and verification). " +
  "All teammates inherit user skills. Use team(action: \"status\") to see the active team's configured aliases, roles, and agent IDs when custom teams are configured. " +
  "Assign teammates directly with team_board_post({ summary, detail?, assign: [\"<alias>\" | \"<alias>-<slug>\"], targetFiles?, track? }) (for example worker-1, worker-2, researcher) to start them on demand, in parallel when possible. Idle teammates retain their sessions for later assignments. " +
  "State ownership and done criteria in the brief. For parallel edits, assign one managed member per post with non-overlapping targetFiles. Gear rejects overlapping declared scopes for different members while their assignments are queued or running; targetFiles does not restrict file access. " +
  "Use track: true to create a single-owner Work Item atomically; only that owner or coordinator may submit report: \"active\" | \"blocked\" | \"completed\" with workItemId (completed requires non-blank detail). " +
  "After assigning work, continue independent work or end your turn. Teammates wake you by assigning coordinator; passive posts do not wake anyone. Gear also notifies you if a teammate turn fails or ends without a handoff. Notifications wait while you are busy. Use team_board_read with detailRef for full details. " +
  "Use team(action: \"start_workflow\" | \"advance\" | \"clear_workflow\" | \"retire\" | \"reset\" | \"status\") for optional workflows (implement-review, fix-verify, research-synthesis), retiring finished teammates, resetting, or switching named teams (reset with team).";

export function buildGearPromptSection(
  selectedTools: readonly string[] | undefined,
): string | undefined {
  if (selectedTools === undefined) return undefined;
  const plan = selectedTools.includes("task_state");
  const team = selectedTools.includes("team");
  if (!plan && !team) return undefined;

  const sections: string[] = [];
  if (plan) {
    const linking = selectedTools.includes("plan_check")
      ? " For planned team work, pass the step reference from task_state to team_board_post as planStep. Teammates should reply to their assignments. Use plan_check before and after a test or reviewer handoff to tie the reported result to the files checked."
      : "";
    sections.push(`Plan:\n${PLAN_POLICY}${linking}`);
  }
  if (team) sections.push(`Team:\n${TEAM_POLICY}`);
  return sections.join("\n\n");
}

export function applyGearPromptSection(
  options: Pick<NormalizedBuildSystemPromptOptions, "selectedTools" | "sections">,
): void {
  const content = buildGearPromptSection(options.selectedTools);
  if (content === undefined) {
    delete options.sections[GEAR_PROMPT_SECTION];
    return;
  }

  options.sections[GEAR_PROMPT_SECTION] = content;
}

export function setupPromptComposer(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event) => {
    applyGearPromptSection(event.systemPromptOptions);
  });
}
