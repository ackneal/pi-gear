import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { getImageDimensions, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { NormalizedDiagnostic, SourceLocation } from "../../lsp/types.ts";

export type ActivityStatus = "pending" | "running" | "success" | "error" | "aborted" | "unknown";

export interface ToolPresentation {
  readonly status: ActivityStatus;
  readonly label: string;
  readonly target: string;
  readonly summary?: string | undefined;
  readonly detailPreview?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly truncated?: boolean | undefined;
  readonly isError?: boolean | undefined;
}

const STATUS_GLYPH: Record<ActivityStatus, { color: "dim" | "muted" | "success" | "error" | "warning"; mark: string }> = {
  pending: { color: "dim", mark: "·" },
  running: { color: "muted", mark: "◌" },
  success: { color: "success", mark: "✓" },
  error: { color: "error", mark: "✗" },
  aborted: { color: "warning", mark: "✗" },
  unknown: { color: "muted", mark: "?" },
};

export function sanitizeInline(value: unknown): string {
  if (typeof value !== "string") return "";
  return stripVTControlCharacters(
    value
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|\u009c)/g, "")
      .replace(/(?:\x1b\[|\u009b)\d{1,4}(?:[;:]\d{0,4})*m/g, ""),
  )
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeMultiline(value: string): string {
  return stripVTControlCharacters(
    value
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|\u009c)/g, "")
      .replace(/(?:\x1b\[|\u009b)\d{1,4}(?:[;:]\d{0,4})*m/g, ""),
  )
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7f-\x9f\uFFF9-\uFFFB]/g, "")
    .replace(/\r/g, "")
    .replace(/\t/g, "   ");
}

export function parseArgsObject(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return {};
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return path;
}

export function displayPath(value: unknown, cwd: string): string {
  const raw = sanitizeInline(value);
  if (!raw) return "<path>";
  const normalized = raw.startsWith("@") ? raw.slice(1) : raw;
  const expanded = expandHome(normalized);
  const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  const displayed = relative(cwd, absolute) || ".";
  return displayed.split(sep).join("/");
}

export function formatDurationCompact(durationMs: number | undefined): string | undefined {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 10_000) return `${(durationMs / 1000).toFixed(1)}s`;
  if (durationMs < 60_000) return `${Math.round(durationMs / 1000)}s`;
  const mins = Math.floor(durationMs / 60_000);
  const secs = Math.round((durationMs % 60_000) / 1000);
  return `${mins}m${secs > 0 ? `${secs}s` : ""}`;
}

function countNoun(value: number, noun: string): string {
  return `${value} ${value === 1 ? noun : `${noun}s`}`;
}

function textFromResult(result: AgentToolResult<any> | undefined): string {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .filter((item): item is { type: "text"; text: string } => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

function nonEmptyLines(text: string): string[] {
  return sanitizeMultiline(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function readRange(args: Record<string, unknown>): string {
  const offset = typeof args.offset === "number" ? args.offset : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  if (offset === undefined && limit === undefined) return "";
  const start = offset ?? 1;
  return limit === undefined ? `:${start}` : `:${start}–${start + limit - 1}`;
}

function readLineCount(result: AgentToolResult<any> | undefined, text: string): number {
  const outputLines = result?.details?.truncation?.outputLines;
  if (typeof outputLines === "number") return outputLines;
  const content = text.replace(/\n\n\[\d+ more lines? in file\. Use offset=\d+ to continue\.\]$/, "");
  return content === "" ? 0 : content.split("\n").length;
}

function formatImageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

function diffStat(diff: string): string {
  const lines = diff.split("\n");
  const added = lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
  const removed = lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
  return `+${added} −${removed}`;
}

function stripTrailingNoticeBlock(text: string): { body: string; notice: string } {
  const match = text.match(/\n\n(\[[^\]]+\](?:\n\[[^\]]+\])*)$/);
  if (!match) return { body: text, notice: "" };
  return { body: text.slice(0, text.length - match[0].length), notice: match[1] ?? "" };
}

function parseFindSummary(text: string, details: any): { summary?: string; truncated?: boolean } {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed === "No files found matching pattern") return { summary: "0 files" };
  const { body, notice } = stripTrailingNoticeBlock(trimmed);
  const lines = body.split("\n").map((l) => l.trim()).filter(Boolean);
  const truncated = Boolean(
    details?.resultLimitReached
    || details?.truncation?.truncated
    || /limit reached/i.test(notice),
  );
  if (lines.length === 0) return truncated ? { summary: "truncated", truncated } : {};
  return {
    summary: truncated ? `${countNoun(lines.length, "file")} (limit)` : countNoun(lines.length, "file"),
    truncated,
  };
}

function parseGrepSummary(text: string, details: any): { summary?: string; truncated?: boolean } {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed === "No matches found") return { summary: "0 matches" };
  const { body, notice } = stripTrailingNoticeBlock(trimmed);
  const matchLines = body.split("\n").filter((line) => /^  \d+:/.test(line)).length;
  const truncated = Boolean(
    details?.matchLimitReached
    || details?.truncation?.truncated
    || /limit reached|lines truncated/i.test(notice),
  );
  if (matchLines === 0) return truncated ? { summary: "truncated", truncated } : {};
  const noun = matchLines === 1 ? "1 match" : `${matchLines} matches`;
  return {
    summary: truncated ? `${noun} (limit)` : noun,
    truncated,
  };
}

function diagnosticsSummary(diagnostics: readonly NormalizedDiagnostic[]): string {
  if (diagnostics.length === 0) return "no issues";
  const errors = diagnostics.filter(({ severity }) => severity === "error").length;
  const warnings = diagnostics.filter(({ severity }) => severity === "warning").length;
  const suggestions = diagnostics.length - errors - warnings;
  return [
    errors > 0 ? countNoun(errors, "error") : undefined,
    warnings > 0 ? countNoun(warnings, "warning") : undefined,
    suggestions > 0 ? countNoun(suggestions, "suggestion") : undefined,
  ].filter((item): item is string => item !== undefined).join(" · ");
}

function mcpLabelAndTarget(name: string, args: Record<string, unknown>): { label: string; target: string } {
  const parts = name.slice("mcp__".length).split("__");
  const provider = parts.shift() ?? "mcp";
  const op = parts.join("__") || "call";
  const label = `${provider}/${op}`;
  const candidateKeys = ["query", "url", "path", "file_path", "repo", "owner", "q"] as const;
  for (const key of candidateKeys) {
    const val = args[key];
    if (typeof val === "string") {
      const clean = sanitizeInline(val);
      if (clean) return { label, target: clean };
    }
  }
  const pairs = Object.entries(args)
    .filter(([k]) => !/token|secret|password|key|auth/i.test(k))
    .slice(0, 3)
    .map(([k, v]) => `${k}=${sanitizeInline(typeof v === "string" ? v : JSON.stringify(v) ?? String(v))}`);
  return { label, target: pairs.join(" ") };
}

export function presentTool(options: {
  readonly name: string;
  readonly args?: unknown;
  readonly result?: AgentToolResult<any>;
  readonly status: ActivityStatus;
  readonly cwd: string;
  readonly durationMs?: number | undefined;
  readonly imageDimensions?: { width: number; height: number } | undefined;
  readonly imageFileSize?: number | undefined;
}): ToolPresentation {
  const { name, status, cwd, durationMs } = options;
  const args = parseArgsObject(options.args);
  const result = options.result;
  const text = textFromResult(result);
  const isError = status === "error" || status === "aborted";
  const errorPreview = isError ? nonEmptyLines(text)[0] : undefined;

  if (name === "read") {
    const pathTarget = `${displayPath(args.file_path ?? args.path ?? args.filepath, cwd)}${readRange(args)}`;
    if (status === "pending" || status === "running") {
      return { status, label: "Read", target: pathTarget };
    }
    if (isError) {
      return { status, label: "Read", target: pathTarget, summary: "failed", detailPreview: errorPreview, isError: true };
    }
    const imageItem = result?.content?.find(
      (item): item is { type: "image"; data: string; mimeType: string } => item?.type === "image",
    );
    if (imageItem) {
      const format = (typeof imageItem.mimeType === "string" && imageItem.mimeType.includes("/")
        ? imageItem.mimeType.split(";")[0]!.trim().split("/")[1]!.trim().toUpperCase()
        : "") || "IMAGE";
      let dims = options.imageDimensions;
      if (!dims) {
        const resizedMatch = text.match(/original (\d+)x(\d+)/);
        if (resizedMatch && Number(resizedMatch[1]) > 0 && Number(resizedMatch[2]) > 0) {
          dims = { width: Number(resizedMatch[1]), height: Number(resizedMatch[2]) };
        } else if (imageItem.data) {
          try {
            const parsed = getImageDimensions(imageItem.data, imageItem.mimeType);
            if (parsed && parsed.widthPx > 0 && parsed.heightPx > 0) {
              dims = { width: parsed.widthPx, height: parsed.heightPx };
            }
          } catch {}
        }
      }
      const size = options.imageFileSize !== undefined ? formatImageSize(options.imageFileSize) : undefined;
      const parts = [format, dims ? `${dims.width}×${dims.height}` : undefined, size].filter(Boolean);
      return { status, label: "Read", target: basename(pathTarget), summary: parts.join(" · ") };
    }
    const truncated = Boolean(result?.details?.truncation?.truncated);
    return {
      status,
      label: "Read",
      target: pathTarget,
      summary: countNoun(readLineCount(result, text), "line"),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  if (name === "edit") {
    const pathTarget = displayPath(args.file_path ?? args.path ?? args.filepath, cwd);
    if (status === "pending" || status === "running") {
      return { status, label: "Edit", target: pathTarget };
    }
    if (isError) {
      return { status, label: "Edit", target: pathTarget, summary: "failed", detailPreview: errorPreview, isError: true };
    }
    const diff = typeof result?.details?.diff === "string" ? result.details.diff : undefined;
    return { status, label: "Edit", target: pathTarget, ...(diff ? { summary: diffStat(diff) } : {}) };
  }

  if (name === "write") {
    const pathTarget = displayPath(args.file_path ?? args.path ?? args.filepath, cwd);
    if (status === "pending" || status === "running") {
      return { status, label: "Write", target: pathTarget };
    }
    if (isError) {
      return { status, label: "Write", target: pathTarget, summary: "failed", detailPreview: errorPreview, isError: true };
    }
    const lines = typeof args.content === "string" ? args.content.split("\n").length : undefined;
    return { status, label: "Write", target: pathTarget, ...(lines !== undefined ? { summary: countNoun(lines, "line") } : {}) };
  }

  if (name === "find" || name === "grep") {
    const label = name === "find" ? "Find" : "Grep";
    const path = displayPath(args.path ?? ".", cwd);
    const query = sanitizeInline(args.pattern);
    const target = [path === "." ? undefined : path, query || undefined].filter(Boolean).join(" · ");
    if (status === "pending" || status === "running") {
      return { status, label, target };
    }
    if (isError) {
      return { status, label, target, summary: "failed", detailPreview: errorPreview, isError: true };
    }
    const parsed = name === "find" ? parseFindSummary(text, result?.details) : parseGrepSummary(text, result?.details);
    return { status, label, target, ...parsed };
  }

  if (name === "bash" || name === "request_command") {
    const label = name === "request_command" ? "Command" : "Bash";
    const cmd = sanitizeInline(args.command ?? args.cmd) || "...";
    const dur = formatDurationCompact(durationMs);
    const lastLine = nonEmptyLines(text).at(-1);
    if (status === "pending" || status === "running") {
      return {
        status,
        label,
        target: cmd,
        ...(dur ? { summary: dur } : {}),
        ...(lastLine ? { detailPreview: lastLine } : {}),
      };
    }
    const exitCode = typeof result?.details?.exitCode === "number" ? result.details.exitCode : undefined;
    const truncated = Boolean(result?.details?.truncation?.truncated || result?.details?.fullOutputPath);
    if (isError) {
      const exitStr = exitCode !== undefined && exitCode !== 0 ? `exit ${exitCode}` : status === "aborted" ? "cancelled" : "failed";
      return {
        status,
        label,
        target: cmd,
        summary: dur ? `${exitStr} · ${dur}` : exitStr,
        ...(errorPreview ? { detailPreview: errorPreview } : {}),
        ...(truncated ? { truncated: true } : {}),
        isError: true,
      };
    }
    return {
      status,
      label,
      target: cmd,
      ...(dur ? { summary: dur } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  if (name === "diagnostics") {
    const target = args.scope === "workspace" ? "workspace" : "";
    if (status === "pending" || status === "running") return { status, label: "Diagnostics", target };
    if (isError) return { status, label: "Diagnostics", target, summary: "failed", detailPreview: errorPreview, isError: true };
    const diags = Array.isArray(result?.details?.diagnostics) ? (result.details.diagnostics as NormalizedDiagnostic[]) : [];
    return { status, label: "Diagnostics", target, summary: diagnosticsSummary(diags) };
  }

  if (name === "navigation") {
    const action = args.action;
    const label = action === "definition" ? "Definition" : action === "references" ? "References" : "Navigation";
    if (status === "pending" || status === "running") return { status, label, target: "" };
    if (isError) return { status, label, target: "", summary: "failed", detailPreview: errorPreview, isError: true };
    const locations = Array.isArray(result?.details?.locations) ? (result.details.locations as SourceLocation[]) : [];
    const summary = locations.length === 0
      ? (label === "Definition" ? "no result" : "no results")
      : countNoun(locations.length, "location");
    return { status, label, target: "", summary };
  }

  if (name.startsWith("mcp__")) {
    const { label, target } = mcpLabelAndTarget(name, args);
    if (status === "pending" || status === "running") return { status, label, target };
    if (isError) return { status, label, target, summary: "failed", detailPreview: errorPreview, isError: true };
    const lines = nonEmptyLines(text);
    const hasImages = Boolean(result?.content?.some((item: any) => item?.type === "image"));
    const truncated = Boolean(result?.details?.fullOutputPath);
    const summary = lines.length > 0
      ? (lines.length === 1 ? truncateToWidth(lines[0]!, 40, "…") : countNoun(lines.length, "line"))
      : hasImages
        ? "image"
        : undefined;
    return { status, label, target, ...(summary ? { summary } : {}), ...(truncated ? { truncated: true } : {}) };
  }

  const label = name.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  const target = sanitizeInline(args.path ?? args.file_path ?? args.command ?? args.pattern ?? args.query ?? "");
  if (isError) return { status, label, target, summary: "failed", detailPreview: errorPreview, isError: true };
  return { status, label, target };
}

export function statusGlyph(status: ActivityStatus, theme: Pick<Theme, "fg">): string {
  const { color, mark } = STATUS_GLYPH[status];
  return theme.fg(color, mark);
}

/** Format a compact tool row (1 line when it fits, multiline fallback on narrow widths without clipping errors). */
export function formatCompactToolRow(
  presentation: ToolPresentation,
  theme: Pick<Theme, "fg" | "bold">,
  width: number,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const glyph = statusGlyph(presentation.status, theme);
  const title = theme.bold(theme.fg("toolTitle", presentation.label));
  const target = presentation.target ? ` ${theme.fg("text", presentation.target)}` : "";
  const left = `${glyph} ${title}${target}`;

  const summaryText = presentation.summary
    ? presentation.truncated && !/limit|trunc/i.test(presentation.summary)
      ? `${presentation.summary} (truncated)`
      : presentation.summary
    : presentation.truncated
      ? "(truncated)"
      : undefined;

  const styledSummary = summaryText
    ? theme.fg(presentation.isError ? "error" : "muted", summaryText)
    : undefined;

  const lines: string[] = [];

  if (!styledSummary) {
    lines.push(truncateToWidth(left, safeWidth, "…"));
  } else {
    const summaryWidth = visibleWidth(styledSummary);
    const minGap = 2;
    const leftWidth = visibleWidth(left);
    if (leftWidth + minGap + summaryWidth <= safeWidth) {
      const gap = " ".repeat(safeWidth - leftWidth - summaryWidth);
      lines.push(`${left}${gap}${styledSummary}`);
    } else if (safeWidth >= summaryWidth + 12) {
      const maxLeft = Math.max(8, safeWidth - summaryWidth - minGap);
      const clippedLeft = truncateToWidth(left, maxLeft, "…");
      const gap = " ".repeat(Math.max(minGap, safeWidth - visibleWidth(clippedLeft) - summaryWidth));
      lines.push(`${clippedLeft}${gap}${styledSummary}`);
    } else {
      lines.push(truncateToWidth(left, safeWidth, "…"));
      const subPrefix = `  ${theme.fg("dim", "└")} `;
      for (const part of wrapTextWithAnsi(styledSummary, Math.max(1, safeWidth - 4))) {
        lines.push(`${subPrefix}${part}`);
      }
    }
  }

  if (presentation.detailPreview) {
    const previewColor = presentation.isError ? "error" : "muted";
    const subPrefix = `  ${theme.fg("dim", "└")} `;
    const previewLine = `${subPrefix}${theme.fg(previewColor, presentation.detailPreview)}`;
    lines.push(truncateToWidth(previewLine, safeWidth, "…"));
  }

  return lines;
}
