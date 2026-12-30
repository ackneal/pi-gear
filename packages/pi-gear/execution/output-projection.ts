import { existsSync } from "node:fs";
import type {
  ExtensionAPI,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_MIN_INPUT_BYTES = 4096;
const DEFAULT_MIN_FOLDED_PASSES = 10;
const DEFAULT_MAX_RATIO = 0.75;
const MAX_PREAMBLE_LINES = 12;

const TAP_HEADER_RE = /^TAP version (13|14)\s*$/;
const PLAN_RE = /^(\s*)1\.\.(\d+)\s*(?:#.*)?$/;
const OK_RE = /^(\s*)ok(?:\s+\d+)?(?:\s+.*)?$/;
const NOT_OK_RE = /^(\s*)not ok(?:\s+\d+)?(?:\s+.*)?$/;
const SUBTEST_RE = /^(\s*)# Subtest:\s+.*$/;
const SUMMARY_RE = /^# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b.*$/;
const BAIL_OUT_RE = /^(\s*)Bail out!\b.*$/;
const WARNING_RE = /\b(?:warning|deprecation|experimentalwarning)\b/i;
const DIRECTIVE_SKIP_RE = /#\s*SKIP\b/i;
const DIRECTIVE_TODO_RE = /#\s*TODO\b/i;
const BENIGN_YAML_KEY_RE = /^\s*(?:duration_ms|type)\s*:/;
const EXIT_STATUS_RE = /^Command exited with code (\d+)\s*$/;

export interface TapProjectionOptions {
  readonly minInputBytes?: number | undefined;
  readonly minFoldedPasses?: number | undefined;
  readonly maxRatio?: number | undefined;
  readonly fullOutputPath?: string | undefined;
  readonly fullOutputError?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly verifyPathExists?: ((path: string) => boolean) | undefined;
  readonly isPathReadable?: boolean | undefined;
}

export interface TapProjectionResult {
  readonly text: string;
  readonly foldedPassedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
  readonly todoCount: number;
  readonly originalBytes: number;
  readonly projectedBytes: number;
}

interface ParsedYamlBlock {
  readonly endIndex: number;
  readonly lines: readonly string[];
  readonly benignOnly: boolean;
}

interface SubtestStackEntry {
  readonly indent: number;
  readonly line: string;
  emitted: boolean;
}

function readYamlBlock(
  lines: readonly string[],
  startIndex: number,
  baseIndent: number,
  endLimit: number,
): ParsedYamlBlock | undefined {
  if (startIndex >= endLimit) return undefined;
  const first = lines[startIndex];
  if (first === undefined) return undefined;
  const trimmedFirst = first.trim();
  if (trimmedFirst !== "---") return undefined;
  const yamlIndent = first.length - first.trimStart().length;
  if (yamlIndent <= baseIndent) return undefined;

  const collected: string[] = [first];
  let benignOnly = true;

  for (let i = startIndex + 1; i < endLimit; i++) {
    const line = lines[i]!;
    collected.push(line);
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (trimmed === "..." && indent === yamlIndent) {
      return { endIndex: i, lines: collected, benignOnly };
    }
    if (trimmed.length > 0 && !BENIGN_YAML_KEY_RE.test(line)) {
      benignOnly = false;
    }
  }

  return undefined;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  return `${(bytes / 1024).toFixed(1)}KB`;
}

/**
 * Deterministically projects verbose TAP 13/14 test reports by folding benign passing
 * test cases while preserving every failure, diagnostic block, warning, bail-out,
 * summary, exit status, and verified full-output reference.
 *
 * Returns `undefined` when the input is not a valid TAP 13/14 report, is too small,
 * fails structural checks, or would not meaningfully reduce output size.
 */
export function projectTapOutput(
  rawText: string,
  options: TapProjectionOptions = {},
): TapProjectionResult | undefined {
  const minInputBytes = options.minInputBytes ?? DEFAULT_MIN_INPUT_BYTES;
  const minFoldedPasses = options.minFoldedPasses ?? DEFAULT_MIN_FOLDED_PASSES;
  const maxRatio = options.maxRatio ?? DEFAULT_MAX_RATIO;
  const originalBytes = Buffer.byteLength(rawText, "utf8");
  if (originalBytes < minInputBytes) return undefined;

  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  let headerIndex = -1;
  let nonEmptyBeforeHeader = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (TAP_HEADER_RE.test(line)) {
      headerIndex = i;
      break;
    }
    if (line.trim().length > 0) {
      nonEmptyBeforeHeader += 1;
      if (nonEmptyBeforeHeader > MAX_PREAMBLE_LINES) return undefined;
    }
  }
  if (headerIndex === -1) return undefined;

  let detectedExitCode = options.exitCode;
  let effectiveEnd = lines.length;
  while (effectiveEnd > headerIndex + 1 && lines[effectiveEnd - 1]!.trim().length === 0) {
    effectiveEnd -= 1;
  }
  if (effectiveEnd > headerIndex + 1) {
    const trailingExitMatch = EXIT_STATUS_RE.exec(lines[effectiveEnd - 1]!);
    if (trailingExitMatch) {
      detectedExitCode ??= Number(trailingExitMatch[1]);
      effectiveEnd -= 1;
    }
  }

  const outputLines: string[] = [];
  for (let i = 0; i < headerIndex; i++) {
    const line = lines[i]!;
    if (line.trim().length > 0) {
      outputLines.push(line);
    }
  }
  outputLines.push(lines[headerIndex]!);

  const subtestStack: SubtestStackEntry[] = [];
  let foldedPassedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let todoCount = 0;
  let sawTopLevelPlan = false;
  let summaryLineCount = 0;
  let sawBailOut = false;

  let inSandboxViolations = false;
  let inTapStream = true;
  let streamSawTopLevelTest = false;
  let streamClosedByTrailingPlan = false;
  let streamSawSummary = false;

  const popSubtestsAtOrDeeper = (indent: number): void => {
    while (subtestStack.length > 0 && subtestStack[subtestStack.length - 1]!.indent >= indent) {
      subtestStack.pop();
    }
  };

  const emitPendingSubtests = (): void => {
    for (const entry of subtestStack) {
      if (!entry.emitted) {
        outputLines.push(entry.line);
        entry.emitted = true;
      }
    }
  };

  const resetStreamState = (): void => {
    subtestStack.length = 0;
    inTapStream = true;
    streamSawTopLevelTest = false;
    streamClosedByTrailingPlan = false;
    streamSawSummary = false;
  };

  for (let i = headerIndex + 1; i < effectiveEnd; i++) {
    const line = lines[i]!;

    if (inSandboxViolations) {
      outputLines.push(line);
      if (line.includes("</sandbox_violations>")) {
        inSandboxViolations = false;
      }
      continue;
    }

    if (line.includes("<sandbox_violations>") || line.startsWith("Sandbox violation:")) {
      outputLines.push(line);
      if (line.includes("<sandbox_violations>") && !line.includes("</sandbox_violations>")) {
        inSandboxViolations = true;
      }
      continue;
    }

    if (line.trim().length === 0) continue;

    if (TAP_HEADER_RE.test(line)) {
      resetStreamState();
      outputLines.push(line);
      continue;
    }

    if (!inTapStream) {
      outputLines.push(line);
      continue;
    }

    if (SUMMARY_RE.test(line)) {
      subtestStack.length = 0;
      streamSawSummary = true;
      summaryLineCount += 1;
      outputLines.push(line);
      continue;
    }

    if (streamClosedByTrailingPlan || streamSawSummary) {
      // Non-summary output after a completed TAP stream closes the active TAP segment
      // so subsequent shell/compiler output stays in-place and is never folded as TAP.
      subtestStack.length = 0;
      inTapStream = false;
      outputLines.push(line);
      continue;
    }

    const bailOutMatch = BAIL_OUT_RE.exec(line);
    if (bailOutMatch) {
      sawBailOut = true;
      const baseIndent = bailOutMatch[1]!.length;
      emitPendingSubtests();
      popSubtestsAtOrDeeper(baseIndent);
      outputLines.push(line);
      continue;
    }

    const subtestMatch = SUBTEST_RE.exec(line);
    if (subtestMatch) {
      const indent = subtestMatch[1]!.length;
      popSubtestsAtOrDeeper(indent);
      subtestStack.push({ indent, line, emitted: false });
      continue;
    }

    const notOkMatch = NOT_OK_RE.exec(line);
    if (notOkMatch) {
      const baseIndent = notOkMatch[1]!.length;
      if (baseIndent === 0) streamSawTopLevelTest = true;
      failedCount += 1;
      emitPendingSubtests();
      popSubtestsAtOrDeeper(baseIndent);
      outputLines.push(line);
      const yaml = readYamlBlock(lines, i + 1, baseIndent, effectiveEnd);
      if (yaml) {
        outputLines.push(...yaml.lines);
        i = yaml.endIndex;
      }
      continue;
    }

    const okMatch = OK_RE.exec(line);
    if (okMatch) {
      const baseIndent = okMatch[1]!.length;
      if (baseIndent === 0) streamSawTopLevelTest = true;
      const yaml = readYamlBlock(lines, i + 1, baseIndent, effectiveEnd);
      const hasSkip = DIRECTIVE_SKIP_RE.test(line);
      const hasTodo = DIRECTIVE_TODO_RE.test(line);
      if (hasSkip) skippedCount += 1;
      if (hasTodo) todoCount += 1;

      const hasActionableYaml = yaml !== undefined && !yaml.benignOnly;
      const hasWarningText = WARNING_RE.test(line);

      if (hasSkip || hasTodo || hasActionableYaml || hasWarningText) {
        emitPendingSubtests();
        popSubtestsAtOrDeeper(baseIndent);
        outputLines.push(line);
        if (yaml) {
          outputLines.push(...yaml.lines);
          i = yaml.endIndex;
        }
      } else {
        foldedPassedCount += 1;
        popSubtestsAtOrDeeper(baseIndent);
        if (yaml) {
          i = yaml.endIndex;
        }
      }
      continue;
    }

    const planMatch = PLAN_RE.exec(line);
    if (planMatch) {
      const baseIndent = planMatch[1]!.length;
      if (baseIndent === 0) {
        sawTopLevelPlan = true;
        const planCount = Number(planMatch[2]);
        if (streamSawTopLevelTest || planCount === 0) {
          streamClosedByTrailingPlan = true;
        }
      }
      popSubtestsAtOrDeeper(baseIndent);
      continue;
    }

    // Preserve warnings, diagnostics, and unexpected non-TAP lines in-place.
    emitPendingSubtests();
    outputLines.push(line);
  }

  if (foldedPassedCount < minFoldedPasses) return undefined;
  if (!sawTopLevelPlan && summaryLineCount === 0 && failedCount === 0 && !sawBailOut) return undefined;

  const checkExists = options.verifyPathExists ?? existsSync;
  const fullOutputNote = (() => {
    if (options.fullOutputPath && options.isPathReadable !== false && checkExists(options.fullOutputPath)) {
      return ` Full output: ${options.fullOutputPath}`;
    }
    if (options.fullOutputError) {
      return ` Full output unavailable: ${options.fullOutputError}`;
    }
    return "";
  })();

  const detailsSummary = [
    `folded ${foldedPassedCount} passing TAP cases`,
    ...(failedCount > 0 ? [`${failedCount} failed preserved`] : []),
    ...(skippedCount > 0 ? [`${skippedCount} skipped preserved`] : []),
    ...(todoCount > 0 ? [`${todoCount} todo preserved`] : []),
  ].join(", ");

  const bodyBeforeFooter = outputLines.join("\n");
  const buildWithFooter = (sizeNote: string): string => {
    const parts = [bodyBeforeFooter, `[TAP summary: ${detailsSummary} (${sizeNote}).${fullOutputNote}]`];
    if (detectedExitCode !== undefined && detectedExitCode !== 0) {
      parts.push(`Command exited with code ${detectedExitCode}`);
    }
    return parts.join("\n\n");
  };

  // Compute projected byte size after including the footer itself.
  const preliminary = buildWithFooter(`${formatByteSize(originalBytes)} -> ...`);
  const approxBytes = Buffer.byteLength(preliminary, "utf8");
  const finalText = buildWithFooter(`${formatByteSize(originalBytes)} -> ${formatByteSize(approxBytes)}`);
  const projectedBytes = Buffer.byteLength(finalText, "utf8");

  if (projectedBytes >= originalBytes * maxRatio) return undefined;

  return {
    text: finalText,
    foldedPassedCount,
    failedCount,
    skippedCount,
    todoCount,
    originalBytes,
    projectedBytes,
  };
}

interface BashStructuredContent {
  readonly output?: unknown;
  readonly truncated?: unknown;
  readonly full_output_path?: unknown;
  readonly full_output_error?: unknown;
  readonly exit_code?: unknown;
}

interface BashResultDetails {
  readonly truncation?: { readonly truncated?: boolean } | undefined;
  readonly fullOutputPath?: unknown;
  readonly fullOutputError?: unknown;
}

const EXPLICIT_RAW_OUTPUT_RE =
  /(?:^|[;&|\r\n])[ \t]*(?:(?:export|env|[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]*)[ \t]+)*PI_GEAR_RAW_OUTPUT=1(?=[ \t]|$|[;&|\r\n])/;

export function isExplicitFullResultRequest(
  input?: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (process.env.PI_GEAR_DISABLE_OUTPUT_PROJECTION === "1") return true;
  const command = typeof input?.command === "string" ? input.command : undefined;
  return command !== undefined && EXPLICIT_RAW_OUTPUT_RE.test(command);
}

function extractBashFullOutputPath(
  details: BashResultDetails | undefined,
  structured: BashStructuredContent | undefined,
): string | undefined {
  if (typeof details?.fullOutputPath === "string" && details.fullOutputPath.length > 0) return details.fullOutputPath;
  if (typeof structured?.full_output_path === "string" && structured.full_output_path.length > 0) return structured.full_output_path;
  return undefined;
}

export interface BashToolResultProjectionInput {
  readonly toolName: string;
  readonly parentToolCallId?: string | undefined;
  readonly input?: Readonly<Record<string, unknown>> | undefined;
  readonly content: ToolResultEvent["content"];
  readonly structuredContent?: ToolResultEvent["structuredContent"] | undefined;
  readonly details?: unknown;
  readonly isError: boolean;
}

export function projectBashToolResult(
  event: BashToolResultProjectionInput,
  options?: Pick<
    TapProjectionOptions,
    "minInputBytes" | "minFoldedPasses" | "maxRatio" | "verifyPathExists" | "isPathReadable"
  >,
): ToolResultEventResult | undefined {
  if (event.toolName !== "bash") return undefined;
  if (event.parentToolCallId !== undefined) return undefined;
  if (isExplicitFullResultRequest(event.input)) return undefined;
  if (event.content.length !== 1 || event.content[0]?.type !== "text") return undefined;

  const contentText = event.content[0].text;
  const details = (event.details && typeof event.details === "object"
    ? (event.details as BashResultDetails)
    : undefined);
  const structured = (event.structuredContent && typeof event.structuredContent === "object" && !Array.isArray(event.structuredContent)
    ? (event.structuredContent as BashStructuredContent)
    : undefined);

  let sourceText: string | undefined;
  if (structured && typeof structured.output === "string") {
    // Only project from structuredContent.output when it contains the complete stream (<=1MB).
    if (structured.truncated === true) return undefined;
    sourceText = structured.output;
  } else {
    if (details?.truncation?.truncated === true) return undefined;
    sourceText = contentText;
  }

  const fullOutputPath = extractBashFullOutputPath(details, structured);
  const fullOutputError =
    typeof details?.fullOutputError === "string"
      ? details.fullOutputError
      : typeof structured?.full_output_error === "string"
        ? structured.full_output_error
        : undefined;
  const exitCode =
    typeof structured?.exit_code === "number"
      ? structured.exit_code
      : event.isError
        ? undefined
        : 0;

  const projected = projectTapOutput(sourceText, {
    ...options,
    fullOutputPath,
    fullOutputError,
    exitCode,
  });
  if (!projected) return undefined;

  // Ensure the replacement is actually smaller than what the model would already see.
  const currentContentBytes = Buffer.byteLength(contentText, "utf8");
  if (projected.projectedBytes >= currentContentBytes * (options?.maxRatio ?? DEFAULT_MAX_RATIO)) {
    return undefined;
  }

  const result: ToolResultEventResult = {
    content: [{ type: "text", text: projected.text }],
  };
  // Explicitly preserve structuredContent so Pi's emitToolResult keeps it for programmatic consumers.
  if (event.structuredContent !== undefined) {
    result.structuredContent = event.structuredContent;
  }
  return result;
}

export interface OutputProjectionSetupOptions {
  readonly filesystem?: {
    forWorkspace(cwd: string): { permits(path: string, operation?: "read" | "write"): Promise<boolean> };
  } | undefined;
  readonly enabled?: boolean | undefined;
}

export function setupOutputProjection(
  pi: ExtensionAPI,
  options: OutputProjectionSetupOptions = {},
): void {
  if (options.enabled === false) return;

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash" || event.parentToolCallId !== undefined) return undefined;
    if (isExplicitFullResultRequest(event.input)) return undefined;

    let isPathReadable: boolean | undefined;
    if (options.filesystem) {
      const details = event.details && typeof event.details === "object"
        ? (event.details as BashResultDetails)
        : undefined;
      const structured = event.structuredContent && typeof event.structuredContent === "object" && !Array.isArray(event.structuredContent)
        ? (event.structuredContent as BashStructuredContent)
        : undefined;
      const fullOutputPath = extractBashFullOutputPath(details, structured);
      if (fullOutputPath !== undefined) {
        try {
          isPathReadable = await options.filesystem.forWorkspace(ctx.cwd).permits(fullOutputPath, "read");
        } catch {
          isPathReadable = false;
        }
      }
    }

    return projectBashToolResult(event, isPathReadable !== undefined ? { isPathReadable } : undefined);
  });
}
