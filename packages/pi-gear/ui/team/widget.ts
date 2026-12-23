import { truncateToWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { MemberTurnSnapshot, SessionSwarm } from "../../team/swarm.ts";
import type { Theme } from "./format.ts";
import { Spinner } from "./spinner.ts";
import {
  handleTreeMouseEvent,
  renderTeamActivityTree,
  sharedBranchExpansion,
  type BranchHitRegion,
  type TeamBranchNode,
} from "./tree.ts";

const DEFAULT_MAX_WIDGET_LINES = 10;

const DEFAULT_THEME: Theme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

export type TeamWidgetSource = Pick<SessionSwarm, "cohortTurns" | "hasActiveTurns" | "subscribeTurns">;

export class TeamActivityWidget implements Component {
  private readonly tui: TUI;
  private readonly swarm: TeamWidgetSource;
  private readonly theme: Theme;
  private readonly maxLines: number;
  private readonly spinner: Spinner;
  private readonly unsubscribe: () => void;
  private hitMap: BranchHitRegion[] = [];
  private branches: TeamBranchNode[] = [];
  private disposed = false;

  constructor(
    swarm: TeamWidgetSource,
    tui: TUI,
    theme: Theme = DEFAULT_THEME,
    maxLines = DEFAULT_MAX_WIDGET_LINES,
  ) {
    this.swarm = swarm;
    this.tui = tui;
    this.theme = theme;
    this.maxLines = Math.max(3, maxLines);
    this.spinner = new Spinner(() => {
      if (!this.disposed) this.tui.requestRender();
    });
    this.unsubscribe = swarm.subscribeTurns(() => {
      if (this.disposed) return;
      this.syncSpinner();
      this.tui.requestRender();
    });
    this.syncSpinner();
  }

  render(width: number): string[] {
    if (this.disposed) return [];
    const safeWidth = Math.max(12, Math.floor(width));
    const cohort = this.swarm.cohortTurns();
    if (cohort.length === 0) {
      this.branches = [];
      this.hitMap = [];
      return [];
    }

    this.branches = cohort.map((turn: MemberTurnSnapshot): TeamBranchNode => ({
      branchKey: turn.turnId,
      turnId: turn.turnId,
      member: turn.member,
      role: turn.role,
      task: turn.task,
      ...(turn.requestDetail ? { requestDetail: turn.requestDetail } : {}),
      run: turn.run,
    }));

    const rendered = renderTeamActivityTree({
      title: "activity",
      branches: this.branches,
      theme: this.theme,
      width: safeWidth,
      spinnerFrame: this.spinner.frame,
      now: Date.now(),
      globalExpanded: false,
      expansionStore: sharedBranchExpansion,
    });

    if (rendered.lines.length <= this.maxLines) {
      this.hitMap = rendered.hitMap;
      return rendered.lines;
    }

    const visibleCount = Math.max(1, this.maxLines - 1);
    const omitted = rendered.lines.length - visibleCount;
    const boundedLines = [
      ...rendered.lines.slice(0, visibleCount),
      truncateToWidth(this.theme.fg("muted", `… ${omitted} more ${omitted === 1 ? "line" : "lines"} omitted`), safeWidth, "…"),
    ];
    this.hitMap = rendered.hitMap
      .filter((region) => region.startRow < visibleCount)
      .map((region) => ({ ...region, endRow: Math.min(region.endRow, visibleCount - 1) }));
    return boundedLines;
  }

  handleMouse(event: TuiMouseEvent): ReturnType<NonNullable<Component["handleMouse"]>> {
    if (this.disposed) return undefined;
    return handleTreeMouseEvent(
      event,
      this.hitMap,
      this.branches,
      false,
      sharedBranchExpansion,
      () => {
        if (!this.disposed) this.tui.requestRender();
      },
    );
  }

  invalidate(): void {}

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.spinner.dispose();
    this.hitMap = [];
    this.branches = [];
  }

  private syncSpinner(): void {
    if (this.swarm.hasActiveTurns()) {
      this.spinner.start();
    } else {
      this.spinner.stop();
    }
  }
}
