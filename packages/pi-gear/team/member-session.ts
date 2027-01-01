import { InProcessSubagentRunner, isToolAllowed, type TeamRun, type RetainedMemberSession, type SubagentSessionOptions } from "pi-rostrix";
import type { PlanActivity } from "../context/state/activity.ts";
import { createTeamBoardTools } from "./board-tools.ts";

export function openTeamMemberSession(
  member: string,
  run: TeamRun,
  options: Omit<SubagentSessionOptions, "customTools">,
  createSession?: ConstructorParameters<typeof InProcessSubagentRunner>[1],
  plan?: PlanActivity,
): Promise<RetainedMemberSession> {
  const { agent } = options;
  const customTools = Object.values(createTeamBoardTools(run, member, plan))
    .filter(({ name }) => isToolAllowed(name, undefined, agent.deniedTools));
  const boardNames = customTools.map(({ name }) => name);

  // The board belongs to this run, not the parent session. Grant only the tools installed here.
  return new InProcessSubagentRunner({
    ...options,
    customTools,
    agent: {
      ...agent,
      allowedTools: agent.allowedTools && [...agent.allowedTools, ...boardNames],
      toolAllowConstraints: agent.toolAllowConstraints?.map((group) => [...group, ...boardNames]),
      parentActiveTools: agent.parentActiveTools && [...agent.parentActiveTools, ...boardNames],
    },
  }, createSession).openMemberSession();
}
