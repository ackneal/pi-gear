import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { TaskSnapshot } from "../../subagents/runtime/types.ts";
import {
  collapsed,
  expandedDetails,
  expandedWorkflow,
  formatCost,
  formatDuration,
  formatTokens,
  formatUsage,
  idleDuration,
  STALLED_THRESHOLD_MS,
  type SubagentDisplayMetadata,
  type Theme,
} from "./format.ts";
import { Spinner } from "./spinner.ts";

const theme: Theme = { fg: (_color, text) => text, bold: (text) => text };
const researcher: SubagentDisplayMetadata = {
  id: "researcher",
  label: "researcher",
  presentation: { activity: { starting: "Researching", complete: "Research complete", drafting: "Drafting research", failed: "Research failed", aborted: "Research aborted" } },
};
test("spinner invalidates while running, stops for terminal state, and disposes cleanly", () => {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const timer = {} as ReturnType<typeof setInterval>;
  let tick: (() => void) | undefined;
  let starts = 0;
  let clears = 0;
  let invalidations = 0;
  let frames = 0;

  globalThis.setInterval = ((callback: () => void) => {
    starts += 1;
    tick = callback;
    return timer;
  }) as typeof setInterval;
  globalThis.clearInterval = (() => { clears += 1; }) as typeof clearInterval;

  try {
    const spinner = new Spinner(() => { invalidations += 1; frames += 1; });
    spinner.start();
    assert.equal(starts, 1);
    tick?.();
    assert.equal(invalidations, 1);
    assert.equal(frames, 1);

    spinner.stop();
    assert.equal(clears, 1);

    spinner.start();
    assert.equal(starts, 2);
    spinner.dispose();
    assert.equal(clears, 2);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("formatDuration and idleDuration handle units and running state", () => {
  assert.equal(STALLED_THRESHOLD_MS, 15_000);
  assert.equal(formatDuration(500), "500ms");
  assert.equal(formatDuration(4_500), "4.5s");
  assert.equal(formatDuration(15_000), "15s");
  assert.equal(formatDuration(65_000), "1m 05s");

  const runningRun = {
    status: "running" as const,
    startedAt: 10_000,
    lastActivityAt: 20_000,
    activities: [],
  };
  assert.equal(idleDuration(runningRun, 35_000), 15_000);
  assert.equal(idleDuration({ status: "running", startedAt: 10_000, activities: [] }, 25_000), 15_000);

  const finishedRun = {
    status: "success" as const,
    startedAt: 10_000,
    finishedAt: 30_000,
    activities: [],
  };
  assert.equal(idleDuration(finishedRun, 50_000), 0);
  assert.equal(idleDuration(undefined, 50_000), 0);
});

test("collapsed includes idle indication when stalled", () => {
  const stalledRun = {
    status: "running" as const,
    startedAt: 0,
    lastActivityAt: 5_000,
    activities: [{ kind: "tool" as const, id: "t1", name: "read", status: "running" as const }],
  };

  const activeCollapsed = collapsed(stalledRun, researcher, theme, "●", 10_000);
  assert.doesNotMatch(activeCollapsed, /idle/);

  const stalledCollapsed = collapsed(stalledRun, researcher, theme, "●", 25_000);
  assert.match(stalledCollapsed, /· idle 20s/);
});

test("formatTokens formats token counts according to threshold rules", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(500), "500");
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1_000), "1.0k");
  assert.equal(formatTokens(1_234), "1.2k");
  assert.equal(formatTokens(9_940), "9.9k");
  assert.equal(formatTokens(10_000), "10k");
  assert.equal(formatTokens(456_789), "457k");
  assert.equal(formatTokens(999_999), "1000k");
  assert.equal(formatTokens(1_000_000), "1.0M");
  assert.equal(formatTokens(2_500_000), "2.5M");
});

test("formatCost formats dollar amounts according to threshold rules", () => {
  assert.equal(formatCost(0), "$0.000");
  assert.equal(formatCost(-0.5), "$0.000");
  assert.equal(formatCost(0.002), "$0.002");
  assert.equal(formatCost(0.05), "$0.050");
  assert.equal(formatCost(0.999), "$0.999");
  assert.equal(formatCost(1.0), "$1.00");
  assert.equal(formatCost(1.5), "$1.50");
  assert.equal(formatCost(12.3456), "$12.35");
});

test("formatUsage formats input, cache, output, and cost", () => {
  assert.equal(formatUsage(undefined), undefined);

  const usage = {
    input: 1_000,
    output: 450,
    cacheRead: 200,
    cacheWrite: 50,
    cost: { total: 0.002 },
  };
  // inTokens = 1000 + 200 + 50 = 1250 -> 1.3k (or 1.25 -> 1.3k)
  // outTokens = 450 -> 450
  // totalCost = 0.002 -> $0.002
  assert.equal(formatUsage(usage), "↑1.3k ↓450 Σ1.7k · $0.002");
  assert.equal(
    formatUsage({ input: 1_000, output: 12, cost: { total: 0.005 }, estimated: true }),
    "↑1.0k ↓~12 Σ1.0k · $0.005 (est.)",
  );
  assert.equal(
    formatUsage({ input: 0, output: 0, totalTokens: 3_755, cost: { total: 0 } }),
    "↑0 ↓0 Σ3.8k · $0.000",
  );
});

test("collapsed metadata renders tool fraction and usage accurately", () => {
  // Successful tools
  const runWithSuccessTools = {
    status: "success" as const,
    startedAt: 0,
    finishedAt: 2_000,
    activities: [
      { kind: "tool" as const, id: "t1", name: "read", status: "success" as const },
      { kind: "tool" as const, id: "t2", name: "bash", status: "success" as const },
    ],
  };
  const collapsedSuccess = collapsed(runWithSuccessTools, researcher, theme, "✓", 2_000);
  assert.match(collapsedSuccess, /2\/2 tools · 2s/);

  // Failed tools
  const runWithFailedTools = {
    status: "success" as const,
    startedAt: 0,
    finishedAt: 3_000,
    activities: [
      { kind: "tool" as const, id: "t1", name: "read", status: "success" as const },
      { kind: "tool" as const, id: "t2", name: "bash", status: "error" as const },
      { kind: "tool" as const, id: "t3", name: "edit", status: "success" as const },
    ],
  };
  const collapsedFailed = collapsed(runWithFailedTools, researcher, theme, "✓", 3_000);
  assert.match(collapsedFailed, /2\/3 tools · 1 failed · 3s/);

  // With usage
  const runWithUsage = {
    ...runWithSuccessTools,
    usage: {
      input: 1_200,
      output: 450,
      cost: { total: 0.002 },
    },
  };
  const collapsedUsage = collapsed(runWithUsage, researcher, theme, "✓", 2_000);
  assert.match(collapsedUsage, /2\/2 tools · Lead usage only · ↑1\.2k ↓450 Σ1\.6k · \$0\.002 · 2s/);
});


test("expanded indentation preserves every body line without slicing content", async () => {
  const { SubagentResultComponent } = await import("./component.ts");
  const body = ["a", "abcd", "  original indent", "", "last"];
  const format = () => ["header", ...body].join("\n");
  const component = new SubagentResultComponent(() => {}, format);
  try {
    component.update(undefined, { expanded: true, isPartial: false }, format);
    assert.deepEqual(component.render(40), ["header", ...body.map((line) => `  ${line}`)]);
    for (const width of [1, 2, 3, 8]) {
      const lines = component.render(width);
      assert.equal(lines.join("").replace(/\s/g, ""), ["header", ...body].join("").replace(/\s/g, ""));
    }
  } finally {
    component.dispose();
  }
});

test("notices and error details render only in expanded view, not in collapsed view", () => {
  const run = {
    status: "error" as const,
    startedAt: 0,
    finishedAt: 2_000,
    error: "Detailed failure reason",
    activities: [
      { kind: "notice" as const, level: "warning" as const, text: "Blocked read on /etc/passwd" },
      { kind: "notice" as const, level: "error" as const, text: "Extension error detail" },
    ],
  };

  const collapsedText = collapsed(run, researcher, theme, "✗", 2_000, "Inspect");
  assert.match(collapsedText, /Research failed/);
  assert.doesNotMatch(collapsedText, /Detailed failure reason/);
  assert.doesNotMatch(collapsedText, /Blocked read on \/etc\/passwd/);
  assert.doesNotMatch(collapsedText, /Extension error detail/);

  const expandedText = expandedDetails(run, theme, 80);
  assert.match(expandedText, /Blocked read on \/etc\/passwd/);
  assert.match(expandedText, /Extension error detail/);
  assert.match(expandedText, /Detailed failure reason/);
});

test("expandedWorkflow renders fixed stages, member status/token usage, and board message stream across parallel, solo, and cleaning-up states", () => {
  const parallelRun = {
    status: "running" as const,
    startedAt: 0,
    activities: [],
    workflow: {
      workflowId: "gear:review",
      version: 1,
      stages: [
        { id: "intake", label: "Receive review task", status: "completed" as const },
        { id: "scope", label: "Define review scope", status: "completed" as const },
        { id: "independent_checks", label: "Independent review", optional: true, status: "active" as const, detail: "1/2 complete" },
        { id: "synthesis", label: "Submit review report", status: "pending" as const },
      ],
      members: [
        {
          id: "review-lead",
          role: "Reviewer",
          status: "waiting" as const,
          usage: { input: 600, output: 120, cacheRead: 100, cacheWrite: 0, totalTokens: 820, cost: 0.012 },
          usageComplete: false,
        },
        {
          id: "investigator-1",
          role: "Independent reviewer",
          scope: "檢查取消後的 session 清理",
          status: "completed" as const,
          usage: { input: 300, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 380, cost: 0.005 },
          usageComplete: true,
        },
        {
          id: "investigator-2",
          role: "Independent reviewer",
          scope: "檢查清理期間的並行名額",
          status: "running" as const,
          usageComplete: false,
        },
      ],
      posts: [
        { sequence: 1, author: "runtime", assign: ["review-lead"], summary: "Review candidate" },
        { sequence: 2, author: "review-lead", assign: ["investigator-1"], summary: "Inspect independently" },
        { sequence: 3, author: "review-lead", assign: ["investigator-2"], summary: "Inspect independently" },
        { sequence: 4, author: "investigator-1", assign: [], replyTo: 2, summary: "Turn result" },
      ],
      totalPosts: 6,
      postsTruncated: true,
      teamUsage: { input: 900, output: 200, cacheRead: 100, cacheWrite: 0, totalTokens: 1200, cost: 0.017 },
      teamUsageComplete: false,
    },
  };

  const collapsedParallel = collapsed({ ...parallelRun, usage: { input: 5000, output: 1, totalTokens: 5001 } }, researcher, theme);
  assert.match(collapsedParallel, /Observed team usage \(incomplete\) · ↑1\.0k ↓200 Σ1\.2k/);
  assert.doesNotMatch(collapsedParallel, /5\.0k/);

  const renderedParallel = expandedWorkflow(parallelRun, theme, 120);
  assert.match(renderedParallel, /^Workflow$/m);
  assert.match(renderedParallel, /Receive review task ✓ → Define review scope ✓ → Independent review ● \(1\/2 complete\) → Submit review report ○/);
  assert.match(renderedParallel, /檢查取消後的 session 清理/);
  assert.match(renderedParallel, /檢查清理期間的並行名額/);
  assert.match(renderedParallel, /Member usage \(so far\)/);
  assert.match(renderedParallel, /^review-lead · Waiting for subtasks · Usage incomplete · ↑700 ↓120 Σ820 · \$0\.012$/m);
  assert.match(renderedParallel, /^investigator-1 · Completed · ↑300 ↓80 Σ380 · \$0\.005$/m);
  assert.match(renderedParallel, /^investigator-2 · Running · Unavailable$/m);
  assert.match(renderedParallel, /^Observed team usage \(incomplete\) · ↑1\.0k ↓200 Σ1\.2k · \$0\.017$/m);
  assert.doesNotMatch(renderedParallel, /Task total/);
  assert.match(renderedParallel, /^Message stream \(showing latest 4\/6\)$/m);
  assert.match(renderedParallel, /#01 runtime → review-lead · Review candidate/);
  assert.match(renderedParallel, /#04 investigator-1 \(reply to #02\) · Turn result/);

  // Solo workflow marks optional stage as skipped without fake branch lines
  const soloRun = {
    status: "success" as const,
    startedAt: 0,
    finishedAt: 1000,
    activities: [],
    workflow: {
      workflowId: "gear:review",
      version: 1,
      stages: [
        { id: "intake", label: "Receive review task", status: "completed" as const },
        { id: "scope", label: "Define review scope", status: "completed" as const },
        { id: "independent_checks", label: "Independent review", optional: true, status: "skipped" as const, detail: "Not delegated" },
        { id: "synthesis", label: "Submit review report", status: "completed" as const },
      ],
      members: [
        {
          id: "review-lead",
          role: "Reviewer",
          status: "completed" as const,
          usageComplete: false,
        },
      ],
      posts: [
        { sequence: 1, author: "runtime", assign: ["review-lead"], summary: "Review candidate" },
        { sequence: 2, author: "review-lead", assign: [], replyTo: 1, summary: "Turn result" },
      ],
      totalPosts: 2,
      teamUsageComplete: false,
    },
  };
  const renderedSolo = expandedWorkflow(soloRun, theme, 100);
  assert.match(renderedSolo, /Independent review – \(Not delegated\)/);
  assert.doesNotMatch(renderedSolo, /investigator-1/);
  assert.match(renderedSolo, /Member usage · Usage incomplete/);
  assert.match(renderedSolo, /^Message stream$/m);

  // Aborted run with a member still cleaning up
  const cleaningRun = {
    ...parallelRun,
    status: "aborted" as const,
    workflow: {
      ...parallelRun.workflow,
      cleaningUpCount: 1,
      members: [
        { ...parallelRun.workflow.members[0]!, status: "aborted" as const },
        { ...parallelRun.workflow.members[1]!, status: "cleaning_up" as const },
      ],
    },
  };
  const collapsedCleaning = collapsed(cleaningRun, researcher, theme, "✗", 2_000);
  assert.match(collapsedCleaning, /Cleaning up 1 member/);
  const renderedCleaning = expandedWorkflow(cleaningRun, theme, 100);
  assert.match(renderedCleaning, /investigator-1 · Cleaning up/);
});

test("workflow rows sanitize dynamic text and fit narrow cell widths", () => {
  const run: TaskSnapshot = {
    status: "running", startedAt: 0, activities: [],
    workflow: {
      workflowId: "review", version: 1, totalPosts: 1, teamUsageComplete: false,
      stages: [{ id: "scope", label: "階段\u001b[31m\nTitle", detail: "detail\rnext", status: "active" }],
      members: [{ id: "agent\u0007name", role: "reviewer", scope: "scope\ntext", status: "cleaning_up", usageComplete: false }],
      posts: [{ sequence: 1, author: "from\u001b[0m\nname", assign: ["to\tname"], summary: "summary\u202e text" }],
    },
  };

  const wide = expandedWorkflow(run, theme, 100);
  assert.match(wide, /階段 Title ● \(detail next\)/);
  assert.match(wide, /agent name · Was cleaning up \(outcome unknown\) · scope text/);
  assert.match(wide, /#01 from name → to name · summary text/);
  assert.match(collapsed(run, researcher, theme), /階段 Title \(detail next\)/);
  for (const width of [0, 1, 2, 4, 9]) {
    assert.ok(expandedWorkflow(run, theme, width).split("\n").every((line) => visibleWidth(line) <= width), `width ${width}`);
  }
});
