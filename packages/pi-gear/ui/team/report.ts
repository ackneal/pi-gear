import type { SwarmStatusSnapshot } from "../../team/swarm.ts";
import { formatUsage } from "./format.ts";

const MEMBER_ICON = {
  active: "●",
  waiting: "○",
  retired: "×",
} as const;

export function formatPlanFollowUps(snapshot: SwarmStatusSnapshot): string[] {
  return snapshot.planFollowUps?.map(item => `#${item.step} ${item.label} · ${item.detail}`) ?? [];
}

export function formatSwarmBoardReport(snapshot: SwarmStatusSnapshot): string {
  const lines: string[] = [];
  const teamLabel = snapshot.teamId && snapshot.teamId !== "default" ? ` [${snapshot.teamId}]` : "";
  const wf = snapshot.workflow;
  if (wf) {
    const stageText = wf.status === "completed" ? "completed" : (wf.currentStage ?? "active");
    lines.push(`Team Workflow${teamLabel}: ${wf.workflowId} (${stageText})`);
    lines.push(`Goal: ${wf.goal}`);
  } else {
    lines.push(`Team${teamLabel}: ${snapshot.goal}`);
  }

  const members = snapshot.members.map((member) => {
    const usage = formatUsage(member.usage);
    const agentSuffix = member.agentId && member.agentId !== `gear:${member.role}` ? ` [${member.agentId}]` : "";
    return `${member.id}${agentSuffix} ${MEMBER_ICON[member.status]} ${member.status}${member.queued ? `, ${member.queued} queued` : ""}${usage ? ` (${usage})` : ""}`;
  });
  lines.push(`Members: ${members.join(", ")}`);

  if (snapshot.work && snapshot.work.length > 0) {
    lines.push("Work:");
    for (const item of snapshot.work) {
      const owner = item.assignee ? ` (${item.assignee})` : "";
      const outcome = item.status === "completed"
        ? ` [result: ${item.resultRef}]`
        : item.status === "blocked"
          ? ` — ${item.reason}`
          : "";
      lines.push(`  [${item.status}] ${item.id} ${item.title}${owner}${outcome}`);
    }
  }

  const followUps = formatPlanFollowUps(snapshot);
  if (followUps.length) lines.push("Plan follow-ups", ...followUps.map(line => `  ${line}`));

  if (snapshot.recentPosts.length === 0) {
    lines.push("Board: no posts yet.");
    return lines.join("\n");
  }

  lines.push("Recent posts:");
  for (const post of snapshot.recentPosts) {
    const targets = post.assign.length > 0 ? ` -> ${post.assign.join(", ")}` : "";
    const refNote = post.detailRef ? ` [ref: ${post.detailRef}]` : "";
    const step = post.contextRef ? ` [plan step ${post.contextRef}]` : "";
    lines.push(`  #${post.sequence} ${post.author}${targets}: ${post.summary}${step}${refNote}`);
  }

  return lines.join("\n");
}
