import { execFile } from "node:child_process";
import type { StateDriverKind } from "../config/constants.js";
import { sanitizeDiagnosticText } from "../core/primary-fuse.js";
import { stripDirectiveEnv } from "../utils/terminal.js";
import { DriverError, type DriverErrorCode } from "./errors.js";

export type LifecycleCommandStep = "migrate_cmd" | "seed_cmd";

export interface LifecycleCommandExecution {
  readonly stateName: string;
  readonly driver: StateDriverKind;
  readonly step: LifecycleCommandStep;
  readonly command: string;
  readonly durationMs: number;
}

export interface LifecycleCommandRunOptions {
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface LifecycleCommandRunResult {
  readonly exitCode: number;
  readonly signal?: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type LifecycleCommandRunner = (
  options: LifecycleCommandRunOptions,
) => Promise<LifecycleCommandRunResult>;

const DEFAULT_LIFECYCLE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_SNIPPET_CHARS = 1_500;

function truncateAndSanitizeOutput(raw: string): string {
  const sanitized = sanitizeDiagnosticText(raw).trim();
  if (sanitized.length <= MAX_OUTPUT_SNIPPET_CHARS) {
    return sanitized;
  }
  return `${sanitized.slice(0, MAX_OUTPUT_SNIPPET_CHARS)}... [truncated ${sanitized.length - MAX_OUTPUT_SNIPPET_CHARS} chars]`;
}

/**
 * Runs a user-configured shell command string (`migrate_cmd` / `seed_cmd`) via
 * the platform shell with explicit `cwd` and isolated `env`, returning a
 * normalized exit status and captured output without throwing on non-zero exit.
 */
export function defaultLifecycleCommandRunner(
  options: LifecycleCommandRunOptions,
): Promise<LifecycleCommandRunResult> {
  const isWin = process.platform === "win32";
  const shellBin = isWin ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh";
  const shellArgs = isWin ? ["/d", "/s", "/c", options.command] : ["-c", options.command];

  return new Promise<LifecycleCommandRunResult>((resolve, reject) => {
    execFile(
      shellBin,
      shellArgs,
      {
        cwd: options.cwd,
        env: stripDirectiveEnv(options.env),
        encoding: "utf8",
        timeout: options.timeoutMs ?? DEFAULT_LIFECYCLE_TIMEOUT_MS,
        maxBuffer: 5 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const outStr = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const errStr = typeof stderr === "string" ? stderr : String(stderr ?? "");
        if (!error) {
          resolve({ exitCode: 0, signal: null, stdout: outStr, stderr: errStr });
          return;
        }
        const execErr = error as NodeJS.ErrnoException & {
          code?: number | string;
          signal?: NodeJS.Signals | null;
          killed?: boolean;
        };
        if (typeof execErr.code === "number") {
          resolve({
            exitCode: execErr.code,
            signal: execErr.signal ?? null,
            stdout: outStr,
            stderr: errStr,
          });
          return;
        }
        if (execErr.killed || execErr.signal) {
          resolve({
            exitCode: 1,
            signal: execErr.signal ?? "SIGTERM",
            stdout: outStr,
            stderr: errStr || error.message,
          });
          return;
        }
        reject(error);
      },
    );
  });
}

export interface ExecuteDriverLifecycleCommandParams {
  readonly driver: StateDriverKind;
  readonly stateName: string;
  readonly step: LifecycleCommandStep;
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly errorCode: DriverErrorCode;
  readonly runner?: LifecycleCommandRunner;
  readonly timeoutMs?: number;
}

export async function executeDriverLifecycleCommand(
  params: ExecuteDriverLifecycleCommandParams,
): Promise<LifecycleCommandExecution> {
  const runner = params.runner ?? defaultLifecycleCommandRunner;
  const startedAt = Date.now();
  const safeCommand = sanitizeDiagnosticText(params.command);

  let result: LifecycleCommandRunResult;
  try {
    result = await runner({
      command: params.command,
      cwd: params.cwd,
      env: stripDirectiveEnv(params.env),
      timeoutMs: params.timeoutMs,
    });
  } catch (error) {
    const errMsg = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
    throw new DriverError(
      params.errorCode,
      params.driver,
      `Failed to run ${params.step} (${JSON.stringify(safeCommand)}) for state "${params.stateName}": ${errMsg}`,
      {
        stateName: params.stateName,
        details: {
          step: params.step,
          command: safeCommand,
          exit_code: null,
          stderr: errMsg,
        },
        cause: error,
      },
    );
  }

  const durationMs = Math.max(0, Date.now() - startedAt);

  if (result.exitCode !== 0) {
    const stderrSnippet = truncateAndSanitizeOutput(result.stderr);
    const stdoutSnippet = truncateAndSanitizeOutput(result.stdout);
    const outputParts: string[] = [];
    if (stderrSnippet.length > 0) {
      outputParts.push(`stderr: ${stderrSnippet}`);
    }
    if (stdoutSnippet.length > 0) {
      outputParts.push(`stdout: ${stdoutSnippet}`);
    }
    const outputSummary = outputParts.length > 0 ? ` — ${outputParts.join(" | ")}` : "";
    const statusLabel = result.signal
      ? `terminated by signal ${result.signal}`
      : `exited with code ${result.exitCode}`;

    throw new DriverError(
      params.errorCode,
      params.driver,
      `State "${params.stateName}" ${params.step} (${JSON.stringify(safeCommand)}) ${statusLabel}${outputSummary}`,
      {
        stateName: params.stateName,
        details: {
          step: params.step,
          command: safeCommand,
          exit_code: result.exitCode,
          ...(result.signal ? { signal: result.signal } : {}),
          ...(stderrSnippet ? { stderr: stderrSnippet } : {}),
          ...(stdoutSnippet ? { stdout: stdoutSnippet } : {}),
        },
      },
    );
  }

  return {
    stateName: params.stateName,
    driver: params.driver,
    step: params.step,
    command: safeCommand,
    durationMs,
  };
}
