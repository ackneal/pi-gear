import { configureOutputPadding, indentDetails, padOutput, paddedRenderer } from "./padding.ts";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getLanguageFromPath,
  getMarkdownTheme,
  keyText,
  highlightCode,
  renderDiff,
  type AgentToolResult,
  type BashOperations,
  type ExtensionAPI,
  type Theme,
  type ToolDefinition,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import {
  Box,
  Container,
  Markdown,
  Spacer,
  Text,
  getCapabilities,
  getImageDimensions,
  imageFallback,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import type { NormalizedDiagnostic, SourceLocation } from "../../lsp/types.ts";
import {
  formatCompactToolRow,
  parseArgsObject,
  presentTool,
  sanitizeMultiline,
  type ActivityStatus,
  type ToolPresentation,
} from "../activity/presentation.ts";
import { statusMark, summaryLine, titleCase, titleLine, toolStatus, type ToolStatus } from "./row.ts";

type AnyDefinition = ToolDefinition<any, any, any>;
type AnyContext = {
  args: unknown;
  cwd: string;
  expanded: boolean;
  isError: boolean;
  lastComponent: unknown;
  state: unknown;
  executionStarted: boolean;
  invalidate: () => void;
  argsComplete: boolean;
  isPartial: boolean;
  showImages: boolean;
  toolCallId: string;
  durationMs?: number | undefined;
  outputPad?: number | undefined;
};
type AnyResult = AgentToolResult<any>;

type TextMode = "compact" | "wrap" | "detail";
type TextBlock = { value: string; mode: TextMode; truncatedHint: string | undefined };

const OWNED_RENDERERS = new WeakSet<object>();

function markOwned<T extends object>(renderer: T): T {
  OWNED_RENDERERS.add(renderer);
  return renderer;
}

class CompactText {
  private blocks: TextBlock[];
  constructor(value: string, mode: TextMode = "compact", truncatedHint?: string) {
    this.blocks = [{ value, mode, truncatedHint }];
  }
  static headerAndDetail(header: string, detail: string, headerHint?: string, headerMode: TextMode = "compact"): CompactText {
    const component = new CompactText("");
    component.blocks = [
      { value: header, mode: headerMode, truncatedHint: headerHint },
      { value: detail, mode: "detail", truncatedHint: undefined },
    ];
    return component;
  }
  render(width: number): string[] {
    const lineWidth = Math.max(1, width);
    return this.blocks.flatMap(({ value, mode, truncatedHint }) => {
      if (!value.trim()) return [];
      return value.split("\n").flatMap((line) =>
        mode === "compact"
          ? truncateOneLine(line, lineWidth, truncatedHint)
          : mode === "wrap"
            ? wrapTextWithAnsi(line, lineWidth)
            : line === ""
              ? [""]
              : wrapTextWithAnsi(line, Math.max(1, lineWidth - 2)).map((part) => " ".repeat(Math.min(2, Math.max(0, lineWidth - 1))) + part),
      );
    });
  }
  invalidate(): void {}
}

class CompactRowComponent implements Component {
  private readonly presentation: ToolPresentation;
  private readonly theme: Theme;
  private readonly detail: Component | undefined;

  constructor(presentation: ToolPresentation, theme: Theme, detail?: Component) {
    this.presentation = presentation;
    this.theme = theme;
    this.detail = detail;
  }

  render(width: number): string[] {
    const lines = formatCompactToolRow(this.presentation, this.theme, width);
    if (!this.detail) return lines;
    return [...lines, ...this.detail.render(width)];
  }

  invalidate(): void {
    this.detail?.invalidate();
  }
}

function truncateOneLine(line: string, lineWidth: number, hint?: string): string[] {
  if (visibleWidth(line) <= lineWidth) return [line];
  if (!hint) return [truncateToWidth(line, lineWidth, "…")];
  const hintWidth = visibleWidth(hint);
  if (hintWidth >= lineWidth) return [truncateToWidth(line, lineWidth, "…")];
  return [truncateToWidth(line, Math.max(1, lineWidth - hintWidth), "…") + hint];
}

function empty(): CompactText {
  return new CompactText("");
}

function clean(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\r\n]+/g, " ")
    : "";
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return path;
}

function resolveFilePath(raw: string, cwd: string): string {
  const normalized = raw.startsWith("@") ? raw.slice(1) : raw;
  const expanded = expandHome(normalized);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp)$/i;

function isImagePath(rawPath: string): boolean {
  return Boolean(rawPath) && IMAGE_EXTENSIONS.test(basename(rawPath));
}

function contextState(context: AnyContext): Record<string, unknown> | undefined {
  return context?.state && typeof context.state === "object"
    ? (context.state as Record<string, unknown>)
    : undefined;
}

function displayPath(value: unknown, cwd: string): string {
  const raw = clean(value);
  if (!raw) return "<path>";
  const absolute = isAbsolute(raw) ? raw : resolve(cwd, raw);
  const displayed = relative(cwd, absolute) || ".";
  return displayed.split(sep).join("/");
}

function readRange(args: Record<string, unknown>): string {
  const offset = typeof args.offset === "number" ? args.offset : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  if (offset === undefined && limit === undefined) return "";
  const start = offset ?? 1;
  return limit === undefined ? `:${start}` : `:${start}-${start + limit - 1}`;
}

function headerText(status: ToolStatus, label: string, target: string, theme: Theme): string {
  return titleLine(status, titleCase(label), target, theme);
}

function header(status: ToolStatus, label: string, target: string, theme: Theme): CompactText {
  return new CompactText(headerText(status, label, target, theme));
}

function summary(text: string, theme: Theme, color: "muted" | "error" = "muted"): CompactText {
  return new CompactText(summaryLine(text, theme, color));
}

function outputLines(text: string): string[] {
  return stripVTControlCharacters(text).split(/\r\n|[\r\n]/).map((line) => line.trim()).filter(Boolean);
}

function textResult(result: AnyResult): string {
  return result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
}

function activityStatusFromContext(context: Pick<AnyContext, "isError" | "isPartial" | "executionStarted">): ActivityStatus {
  return toolStatus(context);
}

function observedDuration(context: AnyContext): number | undefined {
  if (typeof context.durationMs === "number" && Number.isFinite(context.durationMs)) {
    return context.durationMs;
  }
  const state = contextState(context);
  if (state && typeof state.startedAt === "number") {
    const end = typeof state.endedAt === "number" ? state.endedAt : Date.now();
    return Math.max(0, end - state.startedAt);
  }
  return undefined;
}

type SkillTarget = {
  readonly skillName: string;
  readonly skillDir: string;
  readonly relativePath: string | undefined;
};

function isRegularFile(path: string): boolean {
  try {
    return Boolean(statSync(path, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

function resolveSkillTarget(args: Record<string, unknown>, cwd: string): SkillTarget | undefined {
  const raw = args.file_path ?? args.path ?? args.filepath;
  if (typeof raw !== "string" || !raw || raw === "@") return undefined;

  const absolute = resolveFilePath(raw, cwd);
  if (basename(absolute) === "SKILL.md") {
    const skillDir = dirname(absolute);
    return { skillName: basename(skillDir), skillDir, relativePath: undefined };
  }

  let dir = dirname(absolute);
  const home = homedir();
  while (dir !== dirname(dir) && dir !== home) {
    if (isRegularFile(join(dir, "SKILL.md"))) {
      const relativePath = relative(dir, absolute).split(sep).join("/");
      return { skillName: basename(dir), skillDir: dir, relativePath: relativePath || undefined };
    }
    dir = dirname(dir);
  }
  return undefined;
}

function skillBox(component: Component, theme: Theme, previous?: unknown): Box {
  const box = previous instanceof Box ? previous : new Box(1, 0);
  box.setBgFn((text) => theme.bg("customMessageBg", text));
  box.clear();
  box.addChild(component);
  return box;
}

type ImageContentItem = { type: "image"; data: string; mimeType: string };

function resolveImageFileSize(result: AnyResult, args: Record<string, unknown>, cwd: string): number | undefined {
  const detailSize = result.details?.fileSize;
  if (typeof detailSize === "number" && Number.isFinite(detailSize) && detailSize >= 0) {
    return detailSize;
  }
  const rawPath = clean(args.file_path ?? args.path ?? args.filepath);
  if (!rawPath) return undefined;
  try {
    const stats = statSync(resolveFilePath(rawPath, cwd), { throwIfNoEntry: false });
    return stats?.isFile() ? stats.size : undefined;
  } catch {
    return undefined;
  }
}

function fileCall(kind: FileToolKind) {
  return (rawArgs: unknown, theme: Theme, context: AnyContext) => {
    const args = parseArgsObject(rawArgs ?? context?.args);
    if (kind === "read" && !context.isError) {
      const rawTarget = clean(args.file_path ?? args.path ?? args.filepath);
      const state = contextState(context);
      const isImage = typeof state?.isImage === "boolean" ? state.isImage : isImagePath(rawTarget);
      if (isImage) {
        if (!context.isPartial) return empty();
        const absolutePath = rawTarget ? resolveFilePath(rawTarget, context.cwd) : "";
        const filename = absolutePath ? basename(absolutePath) : "<path>";
        const pres = presentTool({ name: "read", args: { ...args, path: filename }, status: activityStatusFromContext(context), cwd: context.cwd });
        const detail = context.expanded && absolutePath ? new CompactText(theme.fg("muted", `Path: ${absolutePath}`), "detail") : undefined;
        return new CompactRowComponent({ ...pres, target: filename }, theme, detail);
      }
    }
    const skill = kind === "read" ? resolveSkillTarget(args, context.cwd) : undefined;
    if (skill) {
      const status = toolStatus(context);
      const state = status === "success" ? "" : `${statusMark(status, theme)} `;
      const badge = theme.fg("customMessageLabel", theme.bold("[skill]"));
      const target = skill.relativePath ? `${skill.skillName}: ${skill.relativePath}` : skill.skillName;
      const name = state + theme.fg("customMessageText", `${target}${readRange(args)}`);
      const expandedStatus = state || readRange(args) || skill.relativePath ? ` ${name}` : "";
      return skillBox(new Text(
        "\n" + badge + (context.expanded ? expandedStatus : ` ${name}${theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`)}\n`), 0, 0,
      ), theme, context.lastComponent);
    }

    if (!context.isPartial) return empty();

    const pres = presentTool({ name: kind, args, status: activityStatusFromContext(context), cwd: context.cwd });
    if (kind === "write" && context.expanded) {
      const body = formatWriteContent(args, theme, context);
      return new CompactRowComponent(pres, theme, body ? new CompactText(body, "detail") : undefined);
    }
    return new CompactRowComponent(pres, theme);
  };
}

function formatWriteContent(args: Record<string, unknown>, theme: Theme, context: AnyContext): string {
  if (typeof args.content !== "string" || !args.content) return "";
  const content = args.content.replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
  const language = getLanguageFromPath(clean(args.file_path ?? args.path ?? args.filepath));
  const lines = language
    ? highlightCode(content, language)
    : content.split("\n").map((line) => theme.fg("toolOutput", line));
  const shown = context.expanded ? lines : lines.slice(0, 10);
  const remaining = lines.length - shown.length;
  return `${shown.join("\n")}${remaining > 0 ? theme.fg("muted", `\n... (${remaining} more lines)`) : ""}`;
}

function fileResult(kind: FileToolKind, base: AnyDefinition) {
  return (result: AnyResult, options: ToolRenderResultOptions, theme: Theme, context: AnyContext) => {
    const args = parseArgsObject(context.args);
    const text = textResult(result);

    if (kind === "read") {
      const skill = !context.isError ? resolveSkillTarget(args, context.cwd) : undefined;
      if (skill && result.content.every((item) => item.type === "text")) {
        if (!options.expanded) {
          return result.details?.truncation?.truncated || /\[(?:Showing|Output truncated|\d+ more lines? in file\.)/.test(text)
            ? summary(skill.relativePath ? "Partial file · expand to view read limits" : "Partial skill · expand to view read limits", theme)
            : empty();
        }
        const body = new Container();
        if (!skill.relativePath) {
          const startsAtBeginning = args.offset == null || args.offset === 1;
          const content = startsAtBeginning ? text.replace(/^---\r?\n(?:.*\r?\n)*?---(?:\r?\n|$)/, "") : text;
          body.addChild(new Markdown(`**${skill.skillName}**\n\nReferences are relative to ${skill.skillDir}.\n\n${content}`, 0, 0, getMarkdownTheme(), {
            color: (value) => theme.fg("customMessageText", value),
          }));
        } else {
          const normalized = text.replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
          const language = getLanguageFromPath(skill.relativePath);
          const lines = language
            ? highlightCode(normalized, language)
            : normalized.split("\n").map((line) => theme.fg("customMessageText", line));
          body.addChild(new Text(lines.join("\n"), 0, 0));
        }
        body.addChild(new Spacer(1));
        return skillBox(body, theme, context.lastComponent);
      }
    }

    if (options.isPartial) return empty();

    const status: ActivityStatus = context.isError ? "error" : "success";
    const imageItem = kind === "read" ? result.content.find((item): item is ImageContentItem => item.type === "image") : undefined;
    const state = contextState(context);
    if (!context.isError && kind === "read" && state) {
      const hasImage = imageItem !== undefined;
      const rawTarget = clean(args.file_path ?? args.path ?? args.filepath);
      const previous = typeof state.isImage === "boolean" ? state.isImage : isImagePath(rawTarget);
      state.isImage = hasImage;
      if (previous !== hasImage) {
        queueMicrotask(() => context.invalidate?.());
      }
    }

    const imageFileSize = imageItem ? resolveImageFileSize(result, args, context.cwd) : undefined;
    const pres = presentTool({
      name: kind,
      args,
      result,
      status,
      cwd: context.cwd,
      ...(imageFileSize !== undefined ? { imageFileSize } : {}),
    });

    if (context.isError) {
      if (!options.expanded) return new CompactRowComponent(pres, theme);
      return new CompactRowComponent({ ...pres, detailPreview: undefined }, theme, text.trim() ? new CompactText(theme.fg("error", text), "detail") : undefined);
    }

    if (!options.expanded) {
      return new CompactRowComponent(pres, theme);
    }

    if (kind === "read") {
      if (base.renderResult) {
        const nativeLast = state?.nativeChild instanceof Text ? state.nativeChild : undefined;
        const nativeComp = base.renderResult(result, options, theme, { ...context, lastComponent: nativeLast } as never);
        if (state) state.nativeChild = nativeComp;
        const detail = indentDetails(nativeComp, true);
        if (imageItem) {
          const rawTarget = clean(args.file_path ?? args.path ?? args.filepath);
          const absPath = rawTarget ? resolveFilePath(rawTarget, context.cwd) : "";
          const container = new Container();
          if (absPath) container.addChild(new CompactText(theme.fg("muted", `Path: ${absPath}`), "detail"));
          container.addChild(detail);
          return new CompactRowComponent(pres, theme, container);
        }
        return new CompactRowComponent(pres, theme, detail);
      }
      return new CompactRowComponent(pres, theme, text ? new CompactText(theme.fg("toolOutput", text), "detail") : undefined);
    }

    if (kind === "edit") {
      const diff = typeof result.details?.diff === "string" ? result.details.diff : undefined;
      const detail = diff
        ? new CompactText(renderDiff(diff, { filePath: displayPath(args.path ?? args.file_path ?? args.filepath, context.cwd) }), "detail")
        : undefined;
      return new CompactRowComponent(pres, theme, detail);
    }

    const body = formatWriteContent(args, theme, context);
    return new CompactRowComponent(pres, theme, body ? new CompactText(body, "detail") : undefined);
  };
}

function diagnosticLine(diagnostic: NormalizedDiagnostic): string {
  const identity = [diagnostic.severity, diagnostic.source, diagnostic.code].filter(Boolean).join(" ");
  return `${diagnostic.path}:${diagnostic.line}:${diagnostic.column} [${identity}] ${diagnostic.message}`;
}

export function lspToolRenderers(
  kind: "diagnostics" | "navigation",
): Pick<AnyDefinition, "renderShell" | "renderCall" | "renderResult"> {
  const callFn = (rawArgs: unknown, theme: Theme, context: AnyContext) => {
    if (!context.isPartial) return empty();
    const args = parseArgsObject(rawArgs ?? context.args);
    return new CompactRowComponent(presentTool({ name: kind, args, status: activityStatusFromContext(context), cwd: context.cwd }), theme);
  };

  const resultFn = (result: AnyResult, options: ToolRenderResultOptions, theme: Theme, context: AnyContext) => {
    if (options.isPartial) return empty();
    const args = parseArgsObject(context.args);
    const status: ActivityStatus = context.isError ? "error" : "success";
    const pres = presentTool({ name: kind, args, result, status, cwd: context.cwd });
    if (context.isError || !options.expanded) {
      if (context.isError && options.expanded) {
        const text = textResult(result);
        return new CompactRowComponent({ ...pres, detailPreview: undefined }, theme, text.trim() ? new CompactText(theme.fg("error", text), "detail") : undefined);
      }
      return new CompactRowComponent(pres, theme);
    }

    if (kind === "diagnostics") {
      const diagnostics = Array.isArray(result.details?.diagnostics) ? (result.details.diagnostics as NormalizedDiagnostic[]) : [];
      const detail = diagnostics.length > 0 ? new CompactText(diagnostics.map(diagnosticLine).join("\n"), "detail") : undefined;
      return new CompactRowComponent(pres, theme, detail);
    }

    const locations = Array.isArray(result.details?.locations) ? (result.details.locations as SourceLocation[]) : [];
    const detail = locations.length > 0
      ? new CompactText(locations.map(({ path, line, column }) => `${path}:${line}:${column}`).join("\n"), "detail")
      : undefined;
    return new CompactRowComponent(pres, theme, detail);
  };

  return markOwned({ renderShell: "self", renderCall: paddedRenderer(callFn), renderResult: paddedRenderer(resultFn) });
}

type WorkspaceToolKind = "find" | "grep";

export function workspaceToolRenderers(
  kind: WorkspaceToolKind,
): Pick<AnyDefinition, "renderShell" | "renderCall" | "renderResult"> {
  const callFn = (rawArgs: unknown, theme: Theme, context: AnyContext) => {
    if (!context.isPartial) return empty();
    const args = parseArgsObject(rawArgs ?? context.args);
    return new CompactRowComponent(presentTool({ name: kind, args, status: activityStatusFromContext(context), cwd: context.cwd }), theme);
  };

  const resultFn = (result: AnyResult, options: ToolRenderResultOptions, theme: Theme, context: AnyContext) => {
    if (options.isPartial) return empty();
    const args = parseArgsObject(context.args);
    const status: ActivityStatus = context.isError ? "error" : "success";
    const pres = presentTool({ name: kind, args, result, status, cwd: context.cwd });
    const text = textResult(result);
    if (!options.expanded) {
      return new CompactRowComponent(pres, theme);
    }
    const detail = text.trim()
      ? new CompactText(theme.fg(context.isError ? "error" : "toolOutput", text), "detail")
      : undefined;
    return new CompactRowComponent({ ...pres, detailPreview: undefined }, theme, detail);
  };

  return markOwned({ renderShell: "self", renderCall: paddedRenderer(callFn), renderResult: paddedRenderer(resultFn) });
}

export function executionCall(labelOverride?: string) {
  return (rawArgs: unknown, theme: Theme, context: AnyContext) => {
    const state = contextState(context);
    if (context?.executionStarted && state && state.startedAt === undefined) {
      state.startedAt = Date.now();
      state.endedAt = undefined;
    }
    const args = parseArgsObject(rawArgs ?? context?.args);
    const rawCommand = args.command ?? args.cmd;
    const command = typeof rawCommand === "string"
      ? stripVTControlCharacters(rawCommand).replace(/\r\n?/g, "\n").replace(/\t/g, "  ")
      : "...";
    const label = labelOverride ?? "BASH";
    const status = toolStatus(context);
    if (!context.expanded) {
      return new CompactText(
        headerText(status, label, clean(command), theme),
        "compact",
        theme.fg("muted", "(truncated)"),
      );
    }
    return CompactText.headerAndDetail(headerText(status, label, "", theme), theme.fg("text", command));
  };
}

export type BaseResultRenderer = {
  renderResult?: ((result: any, options: ToolRenderResultOptions, theme: Theme, context: any) => Component) | undefined;
};

export function executionResult(base: BaseResultRenderer) {
  return (result: AnyResult, options: ToolRenderResultOptions, theme: Theme, context: AnyContext) => {
    const state = contextState(context);
    if (!options.isPartial && state) {
      if (state.interval !== undefined) {
        clearInterval(state.interval as ReturnType<typeof setInterval>);
        delete state.interval;
      }
      state.endedAt ??= Date.now();
    }
    if (options.expanded) {
      const nativeLast = state?.nativeChild;
      const comp = base.renderResult ? base.renderResult(result, options, theme, { ...context, lastComponent: nativeLast } as never) : empty();
      if (state) state.nativeChild = comp;
      return indentDetails(comp, true);
    }

    const container = new Container();
    const last = outputLines(textResult(result)).at(-1);
    if (last) container.addChild(summary(last, theme, context.isError ? "error" : "muted"));
    return container;
  };
}

export function executionToolRenderers(
  base: BaseResultRenderer,
  options: { label?: string; composeInsideResult?: boolean } = {},
): Pick<AnyDefinition, "renderShell" | "renderCall" | "renderResult"> {
  if (options.composeInsideResult) {
    const callFn = executionCall(options.label);
    const resultFn = executionResult(base);
    return markOwned({ renderShell: "self", renderCall: paddedRenderer(callFn), renderResult: paddedRenderer(resultFn) });
  }

  const callFn = (rawArgs: unknown, theme: Theme, context: AnyContext) => {
    const state = contextState(context);
    if (context?.executionStarted && state && state.startedAt === undefined) {
      state.startedAt = Date.now();
      state.endedAt = undefined;
    }
    if (!context.isPartial) return empty();
    const args = parseArgsObject(rawArgs ?? context?.args);
    const pres = presentTool({
      name: "bash",
      args,
      status: activityStatusFromContext(context),
      cwd: context.cwd,
      durationMs: observedDuration(context),
    });
    if (options.label) {
      return new CompactRowComponent({ ...pres, label: titleCase(options.label) }, theme);
    }
    if (context.expanded) {
      const rawCommand = args.command ?? args.cmd;
      const cmd = typeof rawCommand === "string" ? sanitizeMultiline(rawCommand) : "...";
      return new CompactRowComponent({ ...pres, target: "" }, theme, new CompactText(theme.fg("text", cmd), "detail"));
    }
    return new CompactRowComponent(pres, theme);
  };

  const resultFn = (result: AnyResult, renderOptions: ToolRenderResultOptions, theme: Theme, context: AnyContext) => {
    const state = contextState(context);
    if (!renderOptions.isPartial && state) {
      if (state.interval !== undefined) {
        clearInterval(state.interval as ReturnType<typeof setInterval>);
        delete state.interval;
      }
      state.endedAt ??= Date.now();
    }

    if (renderOptions.isPartial) {
      const last = outputLines(textResult(result)).at(-1);
      return last ? summary(last, theme, context.isError ? "error" : "muted") : empty();
    }

    const args = parseArgsObject(context.args);
    const status: ActivityStatus = context.isError ? "error" : "success";
    const pres = presentTool({
      name: "bash",
      args,
      result,
      status,
      cwd: context.cwd,
      durationMs: observedDuration(context),
    });
    const labelPres = options.label ? { ...pres, label: titleCase(options.label) } : pres;

    if (!renderOptions.expanded) {
      return new CompactRowComponent(labelPres, theme);
    }

    const nativeLast = state?.nativeChild;
    const nativeComp = base.renderResult
      ? base.renderResult(result, renderOptions, theme, { ...context, lastComponent: nativeLast } as never)
      : empty();
    if (state) state.nativeChild = nativeComp;
    return new CompactRowComponent({ ...labelPres, detailPreview: undefined }, theme, indentDetails(nativeComp, true));
  };

  return markOwned({ renderShell: "self", renderCall: paddedRenderer(callFn), renderResult: paddedRenderer(resultFn) });
}

type FileToolKind = "read" | "edit" | "write";

function createFileToolDefinition(
  kind: FileToolKind,
  cwd: string,
): AnyDefinition {
  const base: AnyDefinition = kind === "read"
    ? createReadToolDefinition(cwd)
    : kind === "edit"
      ? (createEditToolDefinition(cwd) as AnyDefinition)
      : createWriteToolDefinition(cwd);
  const callFn = fileCall(kind);
  const resultFn = fileResult(kind, base);

  return markOwned({
    ...base,
    renderShell: "self",
    renderCall: (args, theme, context) => {
      const component = callFn(args, theme, context);
      return component instanceof Box ? component : padOutput(component);
    },
    renderResult: (result, options, theme, context) => {
      const component = resultFn(result, options, theme, context);
      return component instanceof Box ? component : padOutput(component);
    },
  });
}

export function registerFileToolUi(
  pi: ExtensionAPI,
  cwd: string,
): void {
  configureOutputPadding(pi);
  for (const kind of ["read", "edit", "write"] as const) {
    pi.registerTool(createFileToolDefinition(kind, cwd));
  }
}

function decorateSandboxBash(
  base: AnyDefinition,
): AnyDefinition {
  return markOwned({
    ...base,
    ...executionToolRenderers(base),
    name: "bash",
    label: "bash (sandboxed)",
  });
}

export function createSandboxBashTool(
  cwd: string,
  operations: BashOperations,
): AnyDefinition {
  return decorateSandboxBash(createBashToolDefinition(cwd, { operations }));
}

function createMcpRenderer(name: string): Pick<AnyDefinition, "renderShell" | "renderCall" | "renderResult"> {
  const renderCall = paddedRenderer((rawArgs: unknown, theme: Theme, context: AnyContext) => {
    if (!context.isPartial) return empty();
    const args = parseArgsObject(rawArgs ?? context.args);
    const pres = presentTool({ name, args, status: activityStatusFromContext(context), cwd: context.cwd });
    if (context.expanded && Object.keys(args).length > 0) {
      const lines = Object.entries(args)
        .filter(([k]) => !/token|secret|password|key|auth/i.test(k))
        .map(([key, value]) => {
          const valueText = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
          return `  ${key}: ${sanitizeMultiline(valueText).split("\n").join("\n    ")}`;
        });
      return new CompactRowComponent(pres, theme, new CompactText(theme.fg("muted", lines.join("\n")), "detail"));
    }
    return new CompactRowComponent(pres, theme);
  });

  const renderResult = paddedRenderer((result: AnyResult, options: ToolRenderResultOptions, theme: Theme, context: AnyContext) => {
    if (options.isPartial) return empty();
    const args = parseArgsObject(context.args);
    const status: ActivityStatus = context.isError ? "error" : "success";
    const pres = presentTool({ name, args, result, status, cwd: context.cwd });

    let output = result.content
      .filter((item) => item.type === "text")
      .map((item) => sanitizeMultiline(item.text || ""))
      .join("\n");
    if (!getCapabilities().images || !context.showImages) {
      const images = result.content
        .filter((item) => item.type === "image")
        .map((image) => imageFallback(image.mimeType ?? "image/unknown", getImageDimensions(image.data, image.mimeType) ?? undefined));
      output = [output, ...images].filter(Boolean).join("\n");
    }
    output = output.trim();

    if (!options.expanded) {
      const fullPath = result.details?.fullOutputPath;
      const detail = fullPath ? summary(`Full output: ${fullPath}`, theme) : undefined;
      return new CompactRowComponent(pres, theme, detail);
    }

    const container = new Container();
    if (output) {
      const styled = output.split("\n").map((line) => theme.fg(context.isError ? "error" : "toolOutput", line)).join("\n");
      container.addChild(new Text(styled, 2, 0));
    }
    if (result.details?.fullOutputPath) {
      container.addChild(new Text(theme.fg("muted", `Full output: ${result.details.fullOutputPath}`), 2, 0));
    }
    return new CompactRowComponent({ ...pres, detailPreview: undefined }, theme, container);
  });

  return markOwned({ renderShell: "self", renderCall, renderResult });
}

function createMcpDefinition(name: string, cwd: string): AnyDefinition {
  const base = createReadToolDefinition(cwd) as AnyDefinition;
  const parts = name.slice("mcp__".length).split("__");
  const label = `${parts.shift()}/${parts.join("__")}`;
  return markOwned({
    ...base,
    name,
    label,
    ...createMcpRenderer(name),
  });
}

export function getCustomToolDefinition(name: string, cwd: string = process.cwd()): AnyDefinition | undefined {
  if (name === "read" || name === "edit" || name === "write") {
    return createFileToolDefinition(name, cwd);
  }
  if (name === "bash") {
    return decorateSandboxBash(createBashToolDefinition(cwd));
  }
  if (name === "find" || name === "grep") {
    const base: AnyDefinition = createReadToolDefinition(cwd);
    return markOwned({ ...base, name, ...workspaceToolRenderers(name) });
  }
  if (name === "diagnostics" || name === "navigation") {
    const base: AnyDefinition = createReadToolDefinition(cwd);
    return markOwned({ ...base, name, ...lspToolRenderers(name) });
  }
  if (name.startsWith("mcp__")) {
    return createMcpDefinition(name, cwd);
  }
  return undefined;
}

export function setupFileToolUi(pi: ExtensionAPI): void {
  let currentCwd = process.cwd();
  pi.on("session_start", (_event, ctx) => {
    currentCwd = ctx.cwd;
    registerFileToolUi(pi, ctx.cwd);
  });

  pi.registerToolRenderer?.((name, next) => {
    const existing = next();
    if (existing && (OWNED_RENDERERS.has(existing) || existing.renderCall || existing.renderResult)) {
      return existing;
    }
    if (name.startsWith("mcp__")) {
      return createMcpRenderer(name);
    }
    if (name === "bash") {
      return executionToolRenderers(createBashToolDefinition(currentCwd));
    }
    return existing;
  });
}
