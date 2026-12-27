import type { ResolvedAgentDefinition, Runtime } from "pi-rostrix";

export const DEFAULT_TEAM_ID = "default";
export const HOST_MEMBER_ID = "coordinator";
export const MEMBER_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export interface TeamMemberSpec {
  readonly agent: string;
  readonly role: string;
}

export interface TeamDefinition {
  readonly id: string;
  readonly members: Readonly<Record<string, TeamMemberSpec>>;
}

export interface ResolvedTeamMember {
  readonly memberId: string;
  readonly alias: string;
  readonly role: string;
  readonly agentId: string;
}

export const DEFAULT_TEAM_DEFINITION: TeamDefinition = Object.freeze({
  id: DEFAULT_TEAM_ID,
  members: Object.freeze({
    researcher: Object.freeze({ agent: "gear:researcher", role: "researcher" }),
    worker: Object.freeze({ agent: "gear:worker", role: "worker" }),
    reviewer: Object.freeze({ agent: "gear:reviewer", role: "reviewer" }),
  }),
});

export type TeamConfigMap = Readonly<Record<string, {
  readonly members: Readonly<Record<string, {
    readonly agent: string;
    readonly role?: string;
  }>>;
}>>;

export function buildTeamDefinitions(configured?: TeamConfigMap): Readonly<Record<string, TeamDefinition>> {
  const result: Record<string, TeamDefinition> = {
    [DEFAULT_TEAM_ID]: DEFAULT_TEAM_DEFINITION,
  };
  if (!configured) return Object.freeze(result);

  for (const [teamId, rawTeam] of Object.entries(configured)) {
    const members: Record<string, TeamMemberSpec> = {};
    for (const [alias, spec] of Object.entries(rawTeam.members)) {
      members[alias] = Object.freeze({
        agent: spec.agent,
        role: spec.role ?? alias,
      });
    }
    result[teamId] = Object.freeze({
      id: teamId,
      members: Object.freeze(members),
    });
  }
  return Object.freeze(result);
}

export function resolveTeamMember(team: TeamDefinition, memberId: string): ResolvedTeamMember | undefined {
  if (!memberId || memberId === HOST_MEMBER_ID || !MEMBER_ID_PATTERN.test(memberId)) {
    return undefined;
  }

  const exact = team.members[memberId];
  if (exact) {
    return {
      memberId,
      alias: memberId,
      role: exact.role,
      agentId: exact.agent,
    };
  }

  let bestAlias: string | undefined;
  for (const alias of Object.keys(team.members)) {
    const prefix = `${alias}-`;
    if (memberId.startsWith(prefix) && memberId.length > prefix.length) {
      const slug = memberId.slice(prefix.length);
      if (MEMBER_ID_PATTERN.test(slug) && (bestAlias === undefined || alias.length > bestAlias.length)) {
        bestAlias = alias;
      }
    }
  }

  if (!bestAlias) return undefined;
  const spec = team.members[bestAlias]!;
  return {
    memberId,
    alias: bestAlias,
    role: spec.role,
    agentId: spec.agent,
  };
}

export function validateTeamDefinition(
  team: TeamDefinition,
  resolveAgent: (agentId: string) => ResolvedAgentDefinition,
): void {
  if (!team.id.trim() || !MEMBER_ID_PATTERN.test(team.id)) {
    throw new Error(`Invalid team ID "${team.id}". Use lowercase letters, digits, and hyphens.`);
  }
  const aliases = Object.keys(team.members);
  if (aliases.length === 0) {
    throw new Error(`Team "${team.id}" must define at least one member.`);
  }
  for (const alias of aliases) {
    if (alias === HOST_MEMBER_ID) {
      throw new Error(`Team "${team.id}" cannot use reserved member alias "${HOST_MEMBER_ID}".`);
    }
    if (!MEMBER_ID_PATTERN.test(alias)) {
      throw new Error(`Team "${team.id}" has invalid member alias "${alias}".`);
    }
    const spec = team.members[alias]!;
    if (!spec.agent.trim()) {
      throw new Error(`Team "${team.id}" member "${alias}" must specify an agent ID.`);
    }
    if (!spec.role.trim()) {
      throw new Error(`Team "${team.id}" member "${alias}" must specify a non-empty role.`);
    }
    if (spec.role === HOST_MEMBER_ID) {
      throw new Error(`Team "${team.id}" member "${alias}" cannot use reserved role "${HOST_MEMBER_ID}".`);
    }
    // Validate agent existence and inheritance chain via runtime resolver.
    resolveAgent(spec.agent);
  }
}

export function resolveAvailableRoles(team: TeamDefinition): readonly string[] {
  return Object.freeze([...new Set(Object.values(team.members).map((spec) => spec.role))]);
}

export function listConfiguredAgentIds(teams: Readonly<Record<string, TeamDefinition>>): readonly string[] {
  const ids = new Set<string>();
  for (const team of Object.values(teams)) {
    for (const spec of Object.values(team.members)) {
      ids.add(spec.agent);
    }
  }
  return Object.freeze([...ids]);
}

export function validateRuntimeTeams(
  teams: Readonly<Record<string, TeamDefinition>>,
  runtime: Pick<Runtime, "resolveAgent">,
): void {
  for (const team of Object.values(teams)) {
    validateTeamDefinition(team, (agentId) => runtime.resolveAgent(agentId));
  }
}
