import type { SwarmStatusSnapshot } from "../../subagents/swarm.ts";

const MEMBER_ICON = {
  active: "●",
  waiting: "○",
  retired: "×",
} as const;

export function formatSwarmStatusLine(snapshot: SwarmStatusSnapshot): string | undefined {
  const teammates = snapshot.members.filter((member) => member.id !== "coordinator");
  const workflow = snapshot.workflow;
  if (teammates.length === 0 && !workflow) return undefined;

  const parts: string[] = [];
  if (workflow) {
    const stageText = workflow.status === "completed" ? "done" : (workflow.currentStage ?? "active");
    parts.push(`Team [${workflow.workflowId}: ${stageText}]`);
  } else {
    parts.push("Team");
  }

  for (const member of teammates) {
    parts.push(`${member.id} ${MEMBER_ICON[member.status]}`);
  }

  return parts.join(" · ");
}

export function formatSwarmBoardReport(snapshot: SwarmStatusSnapshot): string {
  const lines: string[] = [];
  const wf = snapshot.workflow;
  if (wf) {
    const stageText = wf.status === "completed" ? "completed" : (wf.currentStage ?? "active");
    lines.push(`Team Workflow: ${wf.workflowId} (${stageText})`);
    lines.push(`Goal: ${wf.goal}`);
  } else {
    lines.push(`Team: ${snapshot.goal}`);
  }

  const members = snapshot.members.map((member) => `${member.id} ${MEMBER_ICON[member.status]} ${member.status}`);
  lines.push(`Members: ${members.join(", ")}`);

  if (snapshot.recentPosts.length === 0) {
    lines.push("Board: no posts yet.");
    return lines.join("\n");
  }

  lines.push("Recent posts:");
  for (const post of snapshot.recentPosts) {
    const targets = post.assign.length > 0 ? ` -> ${post.assign.join(", ")}` : "";
    const refNote = post.detailRef ? ` [ref: ${post.detailRef}]` : "";
    lines.push(`  #${post.sequence} ${post.author}${targets}: ${post.summary}${refNote}`);
  }

  return lines.join("\n");
}
