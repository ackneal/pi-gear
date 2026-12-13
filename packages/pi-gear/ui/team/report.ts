import type { SwarmStatusSnapshot } from "../../subagents/swarm.ts";
import { formatUsage } from "./format.ts";

const MEMBER_ICON = {
  active: "●",
  waiting: "○",
  retired: "×",
} as const;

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

  const members = snapshot.members.map((member) => {
    const usage = formatUsage(member.usage);
    return `${member.id} ${MEMBER_ICON[member.status]} ${member.status}${usage ? ` (${usage})` : ""}`;
  });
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
