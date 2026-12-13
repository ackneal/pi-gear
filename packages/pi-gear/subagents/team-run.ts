import { InProcessSubagentRunner, isToolAllowed, TeamRun, type RetainedMemberSession, type SubagentSessionOptions } from "pi-rostrix";
import { createTeamBoardTools } from "./team-board-tools.ts";

export function openTeamMemberSession(
  member: string,
  run: TeamRun,
  options: Omit<SubagentSessionOptions, "customTools">,
  createSession?: ConstructorParameters<typeof InProcessSubagentRunner>[1],
): Promise<RetainedMemberSession> {
  const { agent } = options;
  const customTools = Object.values(createTeamBoardTools(run, member))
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

interface TeamStartOptions {
  readonly goal: string;
  readonly members: readonly string[];
  readonly coordinator: string;
  readonly briefs?: Readonly<Record<string, string>>;
  readonly openMember: (member: string, run: TeamRun, signal: AbortSignal) => Promise<RetainedMemberSession>;
}

export function startTeamRun({ goal, members, coordinator, briefs, openMember }: TeamStartOptions) {
  if (!members.includes(coordinator)) throw new Error("The coordinator must be a team member");
  const sessions = new Map<string, Promise<RetainedMemberSession>>();
  let closing: Promise<void> | undefined;

  const run = new TeamRun({ goal, members }, {
    async execute(member, deliveries, signal) {
      try {
        signal.throwIfAborted();
        let opening = sessions.get(member);
        if (!opening) {
          opening = Promise.resolve().then(() => {
            signal.throwIfAborted();
            return openMember(member, run, signal);
          });
          sessions.set(member, opening);
          void opening.catch(() => sessions.delete(member));
        }

        const session = await opening;
        signal.throwIfAborted();
        const brief = briefs?.[member];
        await session.prompt(`${brief ? `${brief}\n\n` : ""}New requests from the team board. Respond using the team board tools.\n${JSON.stringify(deliveries)}`);
      } catch (error) {
        if (signal.aborted) return;
        run.post(member, { summary: "Member turn failed", detail: String(error).slice(0, 4_000) });
      }
    },
  });

  run.post(coordinator, { summary: "Start coordinating the team goal", detail: goal, assign: [coordinator] });
  return {
    run,
    close(): Promise<void> {
      return closing ??= Promise.resolve().then(async () => {
        run.close();
        const outcomes = await Promise.allSettled(sessions.values());
        await Promise.all(outcomes.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value.close()] : []));
      });
    },
  };
}
