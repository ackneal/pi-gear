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
const OK_RE = /^(\s*)ok(?:\s+\d+)?(?:\s+-\s+.*)?$/;
const NOT_OK_RE = /^(\s*)not ok(?:\s+\d+)?(?:\s+-\s+.*)?$/;
const SUBTEST_RE = /^(\s*)# Subtest:\s+.*$/;
const SUMMARY_RE = /^# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b.*$/;
const BAIL_OUT_RE = /^\s*Bail out!\b.*$/;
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

function readYamlBlock(lines: readonly string[], startIndex: number, baseIndent: number): ParsedYamlBlock | undefined {
  const first = lines[startIndex];
  if (first === undefined) return undefined;
  const trimmedFirst = first.trim();
  if (trimmedFirst !== "---") return undefined;
  const yamlIndent = first.length - first.trimStart().length;
  if (yamlIndent <= baseIndent) return undefined;

  const collected: string[] = [first];
  let benignOnly = true;

  for (let i = startIndex + 1; i < lines.length; i++) {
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

  const preambleLines = lines.slice(0, headerIndex).filter((l) => l.trim().length > 0);
  const keptLines: string[] = [];
  const summaryLines: string[] = [];
  const trailingNonTapLines: string[] = [];

  let foldedPassedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let todoCount = 0;
  let sawTopLevelPlan = false;
  let detectedExitCode = options.exitCode;
  let pendingSubtestLine: string | undefined;

  const flushSubtestForFailure = (): void => {
    if (pendingSubtestLine !== undefined) {
      keptLines.push(pendingSubtestLine);
      pendingSubtestLine = undefined;
    }
  };

  let inSandboxViolations = false;

  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i]!;

    if (inSandboxViolations) {
      trailingNonTapLines.push(line);
      if (line.includes("</sandbox_violations>")) {
        inSandboxViolations = false;
      }
      continue;
    }

    if (line.includes("<sandbox_violations>") || line.startsWith("Sandbox violation:")) {
      trailingNonTapLines.push(line);
      if (line.includes("<sandbox_violations>") && !line.includes("</sandbox_violations>")) {
        inSandboxViolations = true;
      }
      continue;
    }

    const exitMatch = EXIT_STATUS_RE.exec(line);
    if (exitMatch) {
      detectedExitCode ??= Number(exitMatch[1]);
      continue;
    }

    if (line.trim().length === 0) continue;

    if (BAIL_OUT_RE.test(line)) {
      flushSubtestForFailure();
      keptLines.push(line);
      continue;
    }

    if (SUMMARY_RE.test(line)) {
      pendingSubtestLine = undefined;
      summaryLines.push(line);
      continue;
    }

    if (SUBTEST_RE.test(line)) {
      pendingSubtestLine = line;
      continue;
    }

    const notOkMatch = NOT_OK_RE.exec(line);
    if (notOkMatch) {
      failedCount += 1;
      flushSubtestForFailure();
      keptLines.push(line);
      const baseIndent = notOkMatch[1]!.length;
      const yaml = readYamlBlock(lines, i + 1, baseIndent);
      if (yaml) {
        keptLines.push(...yaml.lines);
        i = yaml.endIndex;
      }
      continue;
    }

    const okMatch = OK_RE.exec(line);
    if (okMatch) {
      const baseIndent = okMatch[1]!.length;
      const yaml = readYamlBlock(lines, i + 1, baseIndent);
      const hasSkip = DIRECTIVE_SKIP_RE.test(line);
      const hasTodo = DIRECTIVE_TODO_RE.test(line);
      if (hasSkip) skippedCount += 1;
      if (hasTodo) todoCount += 1;

      const hasActionableYaml = yaml !== undefined && !yaml.benignOnly;
      const hasWarningText = WARNING_RE.test(line);

      if (hasSkip || hasTodo || hasActionableYaml || hasWarningText) {
        flushSubtestForFailure();
        keptLines.push(line);
        if (yaml) {
          keptLines.push(...yaml.lines);
          i = yaml.endIndex;
        }
      } else {
        foldedPassedCount += 1;
        pendingSubtestLine = undefined;
        if (yaml) {
          i = yaml.endIndex;
        }
      }
      continue;
    }

    const planMatch = PLAN_RE.exec(line);
    if (planMatch) {
      if (planMatch[1]!.length === 0) {
        sawTopLevelPlan = true;
      }
      pendingSubtestLine = undefined;
      continue;
    }

    // Preserve warnings and any unexpected non-TAP lines verbatim.
    if (WARNING_RE.test(line) || line.startsWith("#")) {
      keptLines.push(line);
    } else {
      trailingNonTapLines.push(line);
    }
  }

  if (foldedPassedCount < minFoldedPasses) return undefined;
  if (!sawTopLevelPlan && summaryLines.length === 0 && failedCount === 0) return undefined;

  const outputSections: string[] = [];
  if (preambleLines.length > 0) {
    outputSections.push(preambleLines.join("\n"));
  }
  outputSections.push(lines[headerIndex]!);

  if (keptLines.length > 0) {
    outputSections.push(keptLines.join("\n"));
  }
  if (summaryLines.length > 0) {
    outputSections.push(summaryLines.join("\n"));
  }
  if (trailingNonTapLines.length > 0) {
    outputSections.push(trailingNonTapLines.join("\n"));
  }

  const checkExists = options.verifyPathExists ?? existsSync;
  const fullOutputNote = (() => {
    if (options.fullOutputPath && checkExists(options.fullOutputPath)) {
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

  const bodyBeforeFooter = outputSections.join("\n");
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

export interface BashToolResultProjectionInput {
  readonly toolName: string;
  readonly parentToolCallId?: string | undefined;
  readonly content: ToolResultEvent["content"];
  readonly structuredContent?: ToolResultEvent["structuredContent"] | undefined;
  readonly details?: unknown;
  readonly isError: boolean;
}

export function projectBashToolResult(
  event: BashToolResultProjectionInput,
  options?: Pick<TapProjectionOptions, "minInputBytes" | "minFoldedPasses" | "maxRatio" | "verifyPathExists">,
): ToolResultEventResult | undefined {
  if (event.toolName !== "bash") return undefined;
  if (event.parentToolCallId !== undefined) return undefined;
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

  const fullOutputPath =
    typeof details?.fullOutputPath === "string"
      ? details.fullOutputPath
      : typeof structured?.full_output_path === "string"
        ? structured.full_output_path
        : undefined;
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

export function setupOutputProjection(pi: ExtensionAPI): void {
  pi.on("tool_result", (event) => projectBashToolResult(event));
}
