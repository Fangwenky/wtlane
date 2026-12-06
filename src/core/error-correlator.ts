import { lstat } from "node:fs/promises";
import type { ProxyTelemetryRecord } from "../proxy/telemetry.js";
import { redactText, redactTextLine } from "../utils/redact.js";
import { readTailLines } from "./log-rotator.js";

export const ERROR_CORRELATION_WINDOW_MS = 2_000;
export const DEFAULT_ERROR_LOOKBACK_SEC = 300;
export const DEFAULT_RECENT_ERRORS_LIMIT = 10;
export const MAX_RECENT_ERRORS_LIMIT = 30;
export const MAX_STACK_EXCERPT_LINES = 15;
export const MAX_CORRELATOR_LOG_FILES = 20;
const MAX_CORRELATOR_CONCURRENCY = 4;

export type CorrelatedErrorKind =
  | "http_5xx_with_stack"
  | "http_5xx_only"
  | "process_crash"
  | "stderr_error";

export interface CorrelatedHttpSummary {
  readonly method: string;
  readonly pathname: string;
  readonly status: number;
  readonly duration_ms: number;
  readonly service: string;
}

export interface CorrelatedProcessSummary {
  readonly proc_id: string;
  readonly command_display: string;
  readonly alive: boolean;
}

export interface CorrelatedLaneError {
  readonly id: string;
  readonly kind: CorrelatedErrorKind;
  readonly ts: string;
  readonly http?: CorrelatedHttpSummary;
  readonly process?: CorrelatedProcessSummary;
  readonly stack_excerpt: readonly string[];
  readonly correlation_delta_ms?: number;
}

export interface LogErrorBlock {
  readonly procId: string;
  readonly commandDisplay: string;
  readonly alive: boolean;
  readonly tsMs: number | null;
  readonly tsIso: string;
  readonly lines: readonly string[];
  readonly isCrash: boolean;
}

export interface ErrorLogSource {
  readonly proc_id: string;
  readonly command_display: string;
  readonly alive: boolean;
  readonly log_path: string;
  readonly started_at?: string;
  readonly lines?: readonly string[];
  readonly mtime_ms?: number;
}

const ERROR_ANCHOR_PATTERN =
  /\b(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError|AssertionError|Exception|Traceback|panic:|FATAL|UnhandledPromiseRejection|EADDRINUSE|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|ERR_[A-Z0-9_]+|SEGFAULT|SIGSEGV|SIGABRT|Segmentation fault)\b|\b(?:HTTP\/1\.[01]\s+5\d\d|status[=: ]+5\d\d)\b/i;

const CRASH_ANCHOR_PATTERN =
  /\b(?:panic:|FATAL|UnhandledPromiseRejection|Segmentation fault|SIGSEGV|SIGABRT|Exited with code [1-9]|process exited with|EADDRINUSE)\b/i;

const STACK_FRAME_LINE_PATTERN =
  /^(?:\s+at\s+|\s+File\s+"|\s+\.\.\.\s+\d+\s+more|\s+Caused by:|\s+\^\s*$|\s+\|\s+|\s+\d+\s+\|)/;

const ISO_TS_PREFIX_PATTERN =
  /\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)\b/;

/**
 * Parses an ISO-8601 timestamp embedded in a log line, if present.
 */
export function extractTimestampMsFromLogLine(line: string): number | null {
  const match = ISO_TS_PREFIX_PATTERN.exec(line);
  if (!match?.[1]) {
    return null;
  }
  const normalized = match[1].includes(" ") ? match[1].replace(" ", "T") : match[1];
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Filters log lines down to error/stack-trace blocks (including up to 2 lines
 * of preceding context and trailing indented stack frames), strictly redacted
 * via `redactTextLine` so zero plaintext credentials ever leak.
 */
export function filterErrorLogLines(lines: readonly string[]): string[] {
  if (lines.length === 0) {
    return [];
  }

  // Run multi-line redaction first so multi-line PEM private keys are completely
  // scrubbed before error-block extraction.
  const safeLines = redactText(lines.join("\n")).split("\n");
  const includedIndices = new Set<number>();

  for (let i = 0; i < safeLines.length; i += 1) {
    const line = safeLines[i] ?? "";
    if (!ERROR_ANCHOR_PATTERN.test(line)) {
      continue;
    }

    // Include up to 2 lines of preceding context.
    for (let prev = Math.max(0, i - 2); prev <= i; prev += 1) {
      includedIndices.add(prev);
    }

    // Include contiguous stack-trace continuation lines.
    let j = i + 1;
    let stackLines = 0;
    while (j < safeLines.length && stackLines < MAX_STACK_EXCERPT_LINES) {
      const nextLine = safeLines[j] ?? "";
      if (STACK_FRAME_LINE_PATTERN.test(nextLine) || /^\s{2,}\S/.test(nextLine)) {
        includedIndices.add(j);
        stackLines += 1;
        j += 1;
      } else {
        break;
      }
    }
  }

  const out: string[] = [];
  for (let i = 0; i < safeLines.length; i += 1) {
    if (includedIndices.has(i)) {
      out.push(safeLines[i] ?? "");
    }
  }
  return out;
}

/**
 * Extracts structured error / crash blocks with timestamps from a process log.
 */
export function extractLogErrorBlocks(params: {
  readonly procId: string;
  readonly commandDisplay: string;
  readonly alive: boolean;
  readonly lines: readonly string[];
  readonly fallbackTsMs: number;
}): LogErrorBlock[] {
  const { procId, commandDisplay, alive, fallbackTsMs } = params;
  const lines =
    params.lines.length > 0 ? redactText(params.lines.join("\n")).split("\n") : params.lines;
  const blocks: LogErrorBlock[] = [];
  const safeCommand = redactTextLine(commandDisplay);

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!ERROR_ANCHOR_PATTERN.test(line)) {
      i += 1;
      continue;
    }

    const excerpt: string[] = [redactTextLine(line)];
    let detectedTsMs = extractTimestampMsFromLogLine(line);
    if (detectedTsMs === null && i > 0) {
      detectedTsMs = extractTimestampMsFromLogLine(lines[i - 1] ?? "");
    }
    let isCrash = CRASH_ANCHOR_PATTERN.test(line);

    let j = i + 1;
    while (j < lines.length && excerpt.length < MAX_STACK_EXCERPT_LINES) {
      const nextLine = lines[j] ?? "";
      if (
        STACK_FRAME_LINE_PATTERN.test(nextLine) ||
        /^\s{2,}\S/.test(nextLine) ||
        (nextLine.trim().length > 0 && /^Caused by:/i.test(nextLine.trim()))
      ) {
        excerpt.push(redactTextLine(nextLine));
        if (detectedTsMs === null) {
          detectedTsMs = extractTimestampMsFromLogLine(nextLine);
        }
        if (CRASH_ANCHOR_PATTERN.test(nextLine)) {
          isCrash = true;
        }
        j += 1;
      } else {
        break;
      }
    }

    const effectiveTsMs = detectedTsMs ?? fallbackTsMs;
    blocks.push({
      procId,
      commandDisplay: safeCommand,
      alive,
      tsMs: detectedTsMs,
      tsIso: new Date(effectiveTsMs).toISOString(),
      lines: excerpt,
      isCrash: isCrash || !alive,
    });

    i = j;
  }

  return blocks;
}

/**
 * Core ±2000ms error correlator: pairs HTTP 5xx telemetry records for a lane
 * with managed process stderr stack traces / error blocks occurring within
 * `correlationWindowMs` (default ±2000ms), plus unlinked crashes/stderr errors.
 */
export function correlateLaneErrors(params: {
  readonly telemetryRecords: readonly ProxyTelemetryRecord[];
  readonly logBlocks: readonly LogErrorBlock[];
  readonly nowMs?: number;
  readonly windowSec?: number;
  readonly limit?: number;
  readonly correlationWindowMs?: number;
}): {
  readonly correlated_errors: readonly CorrelatedLaneError[];
  readonly next_tool_hints: readonly string[];
} {
  const nowMs = params.nowMs ?? Date.now();
  const windowSec = Math.max(1, params.windowSec ?? DEFAULT_ERROR_LOOKBACK_SEC);
  const limit = Math.max(
    1,
    Math.min(MAX_RECENT_ERRORS_LIMIT, params.limit ?? DEFAULT_RECENT_ERRORS_LIMIT),
  );
  const correlationWindowMs = Math.max(
    1,
    params.correlationWindowMs ?? ERROR_CORRELATION_WINDOW_MS,
  );
  const cutoffMs = nowMs - windowSec * 1_000;

  // Filter to 5xx HTTP/WS records within lookback window.
  const recent5xx = params.telemetryRecords
    .filter((rec) => {
      if (rec.status < 500) {
        return false;
      }
      const tsMs = Date.parse(rec.ts);
      return Number.isFinite(tsMs) && tsMs >= cutoffMs;
    })
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));

  // Filter log blocks within lookback window.
  const recentBlocks = params.logBlocks.filter((block) => {
    const tsMs = Date.parse(block.tsIso);
    return Number.isFinite(tsMs) && tsMs >= cutoffMs;
  });

  const matchedBlockIndices = new Set<number>();
  const results: CorrelatedLaneError[] = [];

  for (const rec of recent5xx) {
    const recTsMs = Date.parse(rec.ts);
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;

    for (let idx = 0; idx < recentBlocks.length; idx += 1) {
      const block = recentBlocks[idx];
      // Require an explicit log timestamp to correlate with an HTTP 5xx record.
      // Un-timestamped stderr blocks must not falsely pair with 5xx via file mtime.
      if (!block || block.tsMs === null) {
        continue;
      }
      const delta = Math.abs(block.tsMs - recTsMs);
      if (delta <= correlationWindowMs && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = idx;
      }
    }

    const httpSummary: CorrelatedHttpSummary = {
      method: rec.method,
      pathname: redactTextLine(rec.pathname),
      status: rec.status,
      duration_ms: rec.duration_ms,
      service: rec.service,
    };

    if (bestIdx !== -1) {
      const matched = recentBlocks[bestIdx] as LogErrorBlock;
      matchedBlockIndices.add(bestIdx);
      results.push({
        id: `err_${Math.floor(recTsMs / 1000)}_${results.length}`,
        kind: "http_5xx_with_stack",
        ts: rec.ts,
        http: httpSummary,
        process: {
          proc_id: matched.procId,
          command_display: matched.commandDisplay,
          alive: matched.alive,
        },
        stack_excerpt: matched.lines,
        correlation_delta_ms: Math.round(bestDelta),
      });
    } else {
      results.push({
        id: `err_${Math.floor(recTsMs / 1000)}_${results.length}`,
        kind: "http_5xx_only",
        ts: rec.ts,
        http: httpSummary,
        stack_excerpt: [],
      });
    }
  }

  // Append unmatched log error blocks (newest first).
  const unmatchedBlocks = recentBlocks
    .map((block, idx) => ({ block, idx }))
    .filter(({ idx }) => !matchedBlockIndices.has(idx))
    .sort((a, b) => Date.parse(b.block.tsIso) - Date.parse(a.block.tsIso));

  for (const { block } of unmatchedBlocks) {
    const tsMs = Date.parse(block.tsIso);
    results.push({
      id: `err_${Math.floor((Number.isFinite(tsMs) ? tsMs : nowMs) / 1000)}_${results.length}`,
      kind: block.isCrash ? "process_crash" : "stderr_error",
      ts: block.tsIso,
      process: {
        proc_id: block.procId,
        command_display: block.commandDisplay,
        alive: block.alive,
      },
      stack_excerpt: block.lines,
    });
  }

  results.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  const limited = results.slice(0, limit);

  const hints = new Set<string>();
  if (limited.length > 0) {
    hints.add("wtlane_logs");
    if (limited.some((e) => e.http !== undefined)) {
      hints.add("wtlane_traffic");
    }
    if (limited.some((e) => e.process && !e.process.alive)) {
      hints.add("wtlane_ps");
    }
  } else {
    hints.add("wtlane_status");
    hints.add("wtlane_logs");
  }

  return {
    correlated_errors: limited,
    next_tool_hints: Array.from(hints),
  };
}

/**
 * Collects log error blocks from managed process log sources and runs ±2000ms
 * correlation against proxy 5xx telemetry records.
 */
export async function collectAndCorrelateLaneErrors(params: {
  readonly telemetryRecords: readonly ProxyTelemetryRecord[];
  readonly logSources: readonly ErrorLogSource[];
  readonly nowMs?: number;
  readonly windowSec?: number;
  readonly limit?: number;
  readonly tailLinesPerLog?: number;
}): Promise<{
  readonly correlated_errors: readonly CorrelatedLaneError[];
  readonly next_tool_hints: readonly string[];
}> {
  const nowMs = params.nowMs ?? Date.now();
  const windowSec = Math.max(1, params.windowSec ?? DEFAULT_ERROR_LOOKBACK_SEC);
  const cutoffMs = nowMs - windowSec * 1_000;
  const tailLines = Math.max(50, params.tailLinesPerLog ?? 300);
  const allBlocks: LogErrorBlock[] = [];

  const inMemorySources: ErrorLogSource[] = [];
  const diskSources: ErrorLogSource[] = [];
  for (const source of params.logSources) {
    if (source.lines !== undefined) {
      inMemorySources.push(source);
    } else {
      diskSources.push(source);
    }
  }

  for (const source of inMemorySources) {
    const blocks = extractLogErrorBlocks({
      procId: source.proc_id,
      commandDisplay: source.command_display,
      alive: source.alive,
      lines: source.lines ?? [],
      fallbackTsMs: source.mtime_ms ?? nowMs,
    });
    allBlocks.push(...blocks);
  }

  // Pre-filter disk log files by lstat + mtimeMs >= cutoffMs before reading contents,
  // cap to newest MAX_CORRELATOR_LOG_FILES, and read with bounded concurrency so
  // Daemon RSS & disk I/O stay strictly bounded under many exited logs.
  const statCandidates: Array<{ readonly source: ErrorLogSource; readonly mtimeMs: number }> = [];
  for (let i = 0; i < diskSources.length; i += MAX_CORRELATOR_CONCURRENCY) {
    const batch = diskSources.slice(i, i + MAX_CORRELATOR_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (source) => {
        const st = await lstat(source.log_path).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          return null;
        }
        const mtimeMs = source.mtime_ms ?? st.mtimeMs;
        if (mtimeMs < cutoffMs) {
          return null;
        }
        return { source, mtimeMs };
      }),
    );
    for (const item of results) {
      if (item) {
        statCandidates.push(item);
      }
    }
  }

  statCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selectedDiskSources = statCandidates.slice(0, MAX_CORRELATOR_LOG_FILES);

  for (let i = 0; i < selectedDiskSources.length; i += MAX_CORRELATOR_CONCURRENCY) {
    const batch = selectedDiskSources.slice(i, i + MAX_CORRELATOR_CONCURRENCY);
    await Promise.all(
      batch.map(async ({ source, mtimeMs }) => {
        try {
          const tailRes = await readTailLines(source.log_path, tailLines);
          if (!tailRes.exists || tailRes.lines.length === 0) {
            return;
          }
          const blocks = extractLogErrorBlocks({
            procId: source.proc_id,
            commandDisplay: source.command_display,
            alive: source.alive,
            lines: tailRes.lines,
            fallbackTsMs: mtimeMs,
          });
          allBlocks.push(...blocks);
        } catch {
          // Ignore unreadable / racing log files.
        }
      }),
    );
  }

  return correlateLaneErrors({
    telemetryRecords: params.telemetryRecords,
    logBlocks: allBlocks,
    nowMs,
    windowSec: params.windowSec,
    limit: params.limit,
  });
}
