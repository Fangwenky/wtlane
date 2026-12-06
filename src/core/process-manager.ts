import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliError } from "../cli/output.js";
import { resolveDaemonSpawnSpec } from "../proxy/builtin.js";
import { hasInlineSecretInCommandArgs, redactCommandDisplay } from "../utils/redact.js";
import {
  assertValidProcId,
  assertValidWorkspaceId,
  ensureWorkspaceLogsDir,
  ensureWorkspaceProcsDir,
  PROC_ID_PATTERN,
  resolveStateDir,
  resolveWorkspaceLogFilePath,
  type StatePathOptions,
  verifyExistingWorkspaceSubdir,
  WORKSPACE_LOGS_DIRNAME,
} from "../utils/xdg.js";
import { createRotatingLogWriter, DEFAULT_MAX_LOG_BYTES } from "./log-rotator.js";
import {
  captureProcessIdentity,
  computeCommandFingerprint,
  DEFAULT_STOP_TIMEOUT_MS,
  isTrackedProcessAlive,
  type PidGuardOps,
  type PidGuardVerificationOutcome,
  type StopProcessGroupStatus,
  stopProcessGroup,
} from "./pid-guard.js";
import {
  deleteProcessLedgerEntry,
  listWorkspaceProcessEntries,
  PROCESS_LEDGER_VERSION,
  type ProcessLedgerEntry,
  type ProcessMode,
  type ProcessRestartSpec,
  writeProcessLedgerEntry,
} from "./process-ledger.js";

/**
 * Builds the `restartable` / `restart_spec` fields for a process ledger entry.
 * If inline secrets are detected in `command` or `args`, marks `restartable: false`
 * and omits `restart_spec` completely so zero plaintext secrets hit disk.
 */
export function buildRestartLedgerFields(
  command: string,
  args: readonly string[],
): { readonly restartable: boolean; readonly restart_spec?: ProcessRestartSpec } {
  if (hasInlineSecretInCommandArgs(command, args)) {
    return { restartable: false };
  }
  return {
    restartable: true,
    restart_spec: {
      executable: command,
      args: [...args],
    },
  };
}

/**
 * Interactive CLI executables that automatically drop into Mode B (native TTY
 * passthrough: `detached: false, stdio: "inherit"`) when both stdin and stdout
 * are TTYs and neither `--managed` nor `--daemon` was explicitly requested.
 */
export const INTERACTIVE_COMMAND_WHITELIST: ReadonlySet<string> = new Set([
  "psql",
  "sqlite3",
  "redis-cli",
  "mysql",
  "bash",
  "zsh",
  "sh",
  "fish",
  "vim",
  "nvim",
  "nano",
  "less",
  "ssh",
]);

export const INTERACTIVE_REPL_BINARIES: ReadonlySet<string> = new Set([
  "node",
  "python",
  "python3",
]);

export type ExecExecutionMode = "managed_foreground" | "managed_daemon" | "interactive";

export interface ResolveExecModeOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly interactive?: boolean;
  readonly managed?: boolean;
  readonly daemon?: boolean;
  readonly stdinIsTTY?: boolean;
  readonly stdoutIsTTY?: boolean;
}

/**
 * Resolves whether `wtlane exec` should run in Mode A (managed foreground PGID
 * or `--daemon`) or Mode B (native TTY passthrough).
 */
export function resolveExecMode(options: ResolveExecModeOptions): ExecExecutionMode {
  if (options.daemon && options.interactive) {
    throw new CliError("INVALID_ARGUMENT", "--daemon cannot be combined with -i / --interactive.");
  }
  if (options.daemon) {
    return "managed_daemon";
  }
  if (options.interactive) {
    return "interactive";
  }
  if (options.managed) {
    return "managed_foreground";
  }

  const stdinIsTTY = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const stdoutIsTTY = options.stdoutIsTTY ?? Boolean(process.stdout.isTTY);
  if (stdinIsTTY && stdoutIsTTY && isWhitelistedInteractiveCommand(options.command, options.args)) {
    return "interactive";
  }

  return "managed_foreground";
}

export function isWhitelistedInteractiveCommand(
  command: string,
  args: readonly string[] = [],
): boolean {
  const base = path.basename(command.trim()).toLowerCase();
  if (INTERACTIVE_COMMAND_WHITELIST.has(base)) {
    return true;
  }
  if (INTERACTIVE_REPL_BINARIES.has(base) && args.length === 0) {
    return true;
  }
  return false;
}

/**
 * Injects `FORCE_COLOR=1` and `CLICOLOR_FORCE=1` for piped managed processes
 * unless `NO_COLOR` is explicitly set in the child environment.
 */
export function buildManagedChildEnv(
  baseEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = { ...baseEnv };
  const hasNoColor = typeof env.NO_COLOR === "string" && env.NO_COLOR.length > 0;
  if (!hasNoColor) {
    if (env.FORCE_COLOR === undefined) {
      env.FORCE_COLOR = "1";
    }
    if (env.CLICOLOR_FORCE === undefined) {
      env.CLICOLOR_FORCE = "1";
    }
  }
  return env;
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) {
    return 1;
  }
  const num = os.constants.signals[signal];
  return typeof num === "number" ? 128 + num : 1;
}

export interface RunInteractivePassthroughOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly writeStderr?: (chunk: string) => void;
}

export function runInteractivePassthroughProcess(
  options: RunInteractivePassthroughOptions,
): Promise<number> {
  const writeStderr = options.writeStderr ?? ((msg: string) => process.stderr.write(msg));
  return new Promise((resolve) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      detached: false,
      stdio: "inherit",
    });

    const forwardSigint = (): void => {
      if (!child.killed) {
        child.kill("SIGINT");
      }
    };
    const forwardSigterm = (): void => {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    };

    process.on("SIGINT", forwardSigint);
    process.on("SIGTERM", forwardSigterm);

    const cleanupSignals = (): void => {
      process.off("SIGINT", forwardSigint);
      process.off("SIGTERM", forwardSigterm);
    };

    child.on("error", (error: NodeJS.ErrnoException) => {
      cleanupSignals();
      if (error.code === "ENOENT") {
        writeStderr(`wtlane exec: command not found: ${options.command}\n`);
        resolve(127);
        return;
      }
      writeStderr(`wtlane exec: failed to spawn "${options.command}": ${error.message}\n`);
      resolve(1);
    });

    child.on("close", (code, signal) => {
      cleanupSignals();
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      resolve(signalExitCode(signal));
    });
  });
}

export interface RunManagedForegroundOptions {
  readonly workspaceId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stateOptions?: StatePathOptions;
  readonly procId?: string;
  readonly maxLogBytes?: number;
  readonly stopTimeoutMs?: number;
  readonly writeStdout?: (chunk: string | Buffer) => void;
  readonly writeStderr?: (chunk: string | Buffer) => void;
  readonly registerSignals?: boolean;
}

export interface RunManagedForegroundResult {
  readonly exitCode: number;
  readonly procId: string;
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly logPath: string;
  readonly mode: "foreground";
}

/**
 * Mode A (foreground): spawns `<command>` in its own detached process group
 * (`detached: true`, `PGID = child.pid`, `stdio: ["ignore", "pipe", "pipe"]`),
 * tees output to both terminal and a 2MB×2 redacted rotating log file, tracks
 * the 4-tuple identity in `procs/<procId>.json`, forwards `SIGINT`/`SIGTERM`
 * safely to `-pgid` via `pid-guard`, and removes the ledger entry on exit.
 */
export async function runManagedForegroundProcess(
  options: RunManagedForegroundOptions,
): Promise<RunManagedForegroundResult> {
  const procId = options.procId ? assertValidProcId(options.procId) : randomUUID();
  const stateOpts = options.stateOptions ?? {};
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const writeStdout =
    options.writeStdout ?? ((chunk: string | Buffer) => process.stdout.write(chunk));
  const writeStderr =
    options.writeStderr ?? ((chunk: string | Buffer) => process.stderr.write(chunk));

  await Promise.all([
    ensureWorkspaceProcsDir(options.workspaceId, stateOpts),
    ensureWorkspaceLogsDir(options.workspaceId, stateOpts),
  ]);
  const logPath = resolveWorkspaceLogFilePath(options.workspaceId, procId, stateOpts);
  const logWriter = createRotatingLogWriter({
    logPath,
    maxBytes: options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES,
    fileMode: 0o600,
  });

  const managedEnv = buildManagedChildEnv(options.env);
  const commandDisplay = redactCommandDisplay(options.command, options.args);
  const startedAt = new Date().toISOString();

  return new Promise((resolve) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: managedEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let ledgerEntry: ProcessLedgerEntry | null = null;
    let ledgerWritePromise: Promise<void> | null = null;
    let shuttingDown = false;
    let finished = false;
    const childPid = child.pid ?? null;
    const childPgid = childPid;

    child.stdout?.on("data", (chunk: Buffer) => {
      writeStdout(chunk);
      logWriter.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      writeStderr(chunk);
      logWriter.write(chunk);
    });

    child.once("spawn", () => {
      if (child.pid && child.pid > 1) {
        const pid = child.pid;
        ledgerWritePromise = (async () => {
          const identity = await captureProcessIdentity({
            pid,
            pgid: pid,
            command: options.command,
            args: options.args,
            startedAt,
          });
          if (!identity || finished) {
            return;
          }
          const entry: ProcessLedgerEntry = {
            version: PROCESS_LEDGER_VERSION,
            proc_id: procId,
            workspace_id: options.workspaceId,
            pid: identity.pid,
            pgid: identity.pgid,
            platform: identity.platform,
            ...(identity.boot_id ? { boot_id: identity.boot_id } : {}),
            ...(identity.start_ticks ? { start_ticks: identity.start_ticks } : {}),
            ...(identity.lstart_utc ? { lstart_utc: identity.lstart_utc } : {}),
            command_fingerprint: identity.command_fingerprint,
            command_display: commandDisplay,
            cwd: options.cwd,
            mode: "foreground",
            log_path: logPath,
            started_at: identity.started_at,
            ...buildRestartLedgerFields(options.command, options.args),
          };
          if (!finished) {
            await writeProcessLedgerEntry(entry, stateOpts).catch(() => {});
            ledgerEntry = entry;
          }
        })();
      }
    });

    const handleTerminationSignal = (): void => {
      if (shuttingDown || finished) {
        return;
      }
      shuttingDown = true;
      void (async () => {
        if (ledgerWritePromise) {
          await ledgerWritePromise.catch(() => {});
        }
        if (ledgerEntry) {
          await stopProcessGroup(ledgerEntry, { stopTimeoutMs }).catch(() => {});
        } else if (childPgid && childPgid > 1) {
          try {
            process.kill(-childPgid, "SIGTERM");
          } catch {
            // Child already exited.
          }
        }
      })();
    };

    if (options.registerSignals !== false) {
      process.on("SIGINT", handleTerminationSignal);
      process.on("SIGTERM", handleTerminationSignal);
    }

    const cleanup = async (): Promise<void> => {
      if (options.registerSignals !== false) {
        process.off("SIGINT", handleTerminationSignal);
        process.off("SIGTERM", handleTerminationSignal);
      }
      if (ledgerWritePromise) {
        await ledgerWritePromise.catch(() => {});
      }
      await logWriter.close().catch(() => {});
      await deleteProcessLedgerEntry(options.workspaceId, procId, stateOpts).catch(() => {});
    };

    child.once("error", (error: NodeJS.ErrnoException) => {
      if (finished) {
        return;
      }
      finished = true;
      void cleanup().finally(() => {
        if (error.code === "ENOENT") {
          writeStderr(`wtlane exec: command not found: ${options.command}\n`);
          resolve({
            exitCode: 127,
            procId,
            pid: childPid,
            pgid: childPgid,
            logPath,
            mode: "foreground",
          });
          return;
        }
        writeStderr(`wtlane exec: failed to spawn "${options.command}": ${error.message}\n`);
        resolve({
          exitCode: 1,
          procId,
          pid: childPid,
          pgid: childPgid,
          logPath,
          mode: "foreground",
        });
      });
    });

    child.once("close", (code, signal) => {
      if (finished) {
        return;
      }
      finished = true;
      void cleanup().finally(() => {
        const exitCode = typeof code === "number" ? code : signalExitCode(signal);
        resolve({
          exitCode,
          procId,
          pid: childPid,
          pgid: childPgid,
          logPath,
          mode: "foreground",
        });
      });
    });
  });
}

interface ProcDaemonStartPayload {
  readonly proc_id: string;
  readonly workspace_id: string;
  readonly state_dir: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly log_path: string;
  readonly max_log_bytes: number;
}

interface ProcDaemonReadyResponse {
  readonly ok: boolean;
  readonly proc_id?: string;
  readonly pid?: number;
  readonly pgid?: number;
  readonly child_pid?: number;
  readonly log_path?: string;
  readonly started_at?: string;
  readonly command_display?: string;
  readonly error?: string;
  readonly code?: string;
}

export interface StartManagedDaemonOptions {
  readonly workspaceId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly stateOptions?: StatePathOptions;
  readonly procId?: string;
  readonly maxLogBytes?: number;
  readonly startupTimeoutMs?: number;
}

export interface StartManagedDaemonResult {
  readonly procId: string;
  readonly pid: number;
  readonly pgid: number;
  readonly childPid: number | null;
  readonly logPath: string;
  readonly commandDisplay: string;
  readonly startedAt: string;
  readonly mode: "daemon";
}

/**
 * Mode A (`--daemon`): launches a detached background supervisor (`detached: true`)
 * that owns its own PGID, spawns `<command>` inside that PGID, pipes stdout/stderr
 * through the 2MB×2 redacted rotating log writer, writes `procs/<procId>.json`,
 * and returns immediately so the parent CLI exits cleanly with zero SIGPIPE.
 */
export async function startManagedDaemonProcess(
  options: StartManagedDaemonOptions,
): Promise<StartManagedDaemonResult> {
  const procId = options.procId ? assertValidProcId(options.procId) : randomUUID();
  const stateOpts = options.stateOptions ?? {};
  const hostEnv = options.hostEnv ?? process.env;
  const stateDir = resolveStateDir(stateOpts);
  const startupTimeoutMs = Math.max(1_000, options.startupTimeoutMs ?? 15_000);

  await Promise.all([
    ensureWorkspaceProcsDir(options.workspaceId, { stateDir }),
    ensureWorkspaceLogsDir(options.workspaceId, { stateDir }),
  ]);
  const logPath = resolveWorkspaceLogFilePath(options.workspaceId, procId, { stateDir });
  const managedEnv = buildManagedChildEnv(options.env);
  const commandDisplay = redactCommandDisplay(options.command, options.args);

  const spawnSpec = await resolveDaemonSpawnSpec(["--mode", "proc-daemon"], hostEnv);
  const payload: ProcDaemonStartPayload = {
    proc_id: procId,
    workspace_id: options.workspaceId,
    state_dir: stateDir,
    command: options.command,
    args: [...options.args],
    cwd: options.cwd,
    env: managedEnv,
    log_path: logPath,
    max_log_bytes: options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES,
  };

  const supervisor = spawn(spawnSpec.command, [...spawnSpec.args], {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...hostEnv,
      WTLANE_STATE_DIR: stateDir,
    },
  });

  // Pass config + child env strictly via stdin pipe (never via CLI args / ps).
  supervisor.stdin?.on("error", () => {});
  supervisor.stdin?.end(`${JSON.stringify(payload)}\n`);

  const response = await new Promise<ProcDaemonReadyResponse>((resolve, reject) => {
    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";

    const finish = (err?: Error, value?: ProcDaemonReadyResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      supervisor.stdout?.off("data", onStdout);
      supervisor.stderr?.off("data", onStderr);
      supervisor.off("error", onError);
      supervisor.off("exit", onExit);
      if (err) {
        reject(err);
      } else if (value) {
        resolve(value);
      }
    };

    const timer = setTimeout(() => {
      try {
        if (supervisor.pid && supervisor.pid > 1) {
          process.kill(-supervisor.pid, "SIGKILL");
        }
      } catch {
        // Ignore cleanup kill error.
      }
      finish(
        new CliError(
          "DAEMON_START_TIMEOUT",
          `Timed out waiting for daemon "${commandDisplay}" to start after ${startupTimeoutMs}ms${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`,
        ),
      );
    }, startupTimeoutMs);
    timer.unref();

    const onStdout = (chunk: Buffer): void => {
      stdoutBuf += chunk.toString("utf8");
      const nl = stdoutBuf.indexOf("\n");
      if (nl === -1) {
        return;
      }
      const line = stdoutBuf.slice(0, nl).trim();
      try {
        const parsed = JSON.parse(line) as ProcDaemonReadyResponse;
        finish(undefined, parsed);
      } catch {
        finish(
          new CliError(
            "DAEMON_START_FAILED",
            `Daemon supervisor emitted malformed startup handshake: ${line}`,
          ),
        );
      }
    };

    const onStderr = (chunk: Buffer): void => {
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString("utf8");
      }
    };

    const onError = (err: Error): void => {
      finish(
        new CliError("DAEMON_START_FAILED", `Failed to launch daemon supervisor: ${err.message}`),
      );
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      const detail = stderrBuf.trim();
      finish(
        new CliError(
          "DAEMON_START_FAILED",
          `Daemon supervisor exited unexpectedly before handshake (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`,
        ),
      );
    };

    supervisor.stdout?.on("data", onStdout);
    supervisor.stderr?.on("data", onStderr);
    supervisor.once("error", onError);
    supervisor.once("exit", onExit);
  });

  // Immediately sever parent stdio pipes and unref so the parent CLI can exit cleanly with zero SIGPIPE.
  supervisor.stdin?.destroy();
  supervisor.stdout?.destroy();
  supervisor.stderr?.destroy();
  supervisor.unref();

  if (!response.ok || !response.pid || !response.pgid) {
    const code = response.code === "ENOENT" ? "COMMAND_NOT_FOUND" : "DAEMON_START_FAILED";
    throw new CliError(
      code,
      response.error ?? `Failed to start daemon command "${options.command}"`,
    );
  }

  return {
    procId: response.proc_id ?? procId,
    pid: response.pid,
    pgid: response.pgid,
    childPid: response.child_pid ?? null,
    logPath: response.log_path ?? logPath,
    commandDisplay: response.command_display ?? commandDisplay,
    startedAt: response.started_at ?? new Date().toISOString(),
    mode: "daemon",
  };
}

function readAllStdinUtf8(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    process.stdin.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.once("error", reject);
  });
}

/**
 * Internal detached supervisor entrypoint invoked via `proxy-daemon.js --mode proc-daemon`
 * or `cli.js __proc-daemon`. Runs in its own PGID (`process.pid`), pipes the child's
 * stdout/stderr into the 2MB×2 redacted rotating log writer, maintains `procs/<procId>.json`,
 * and exits cleanly when the child exits.
 */
export async function runProcDaemonCli(): Promise<void> {
  // Never crash on EPIPE once the parent CLI closes its handshake pipe.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  process.on("SIGPIPE", () => {});

  let payload: ProcDaemonStartPayload;
  try {
    const raw = (await readAllStdinUtf8()).trim();
    payload = JSON.parse(raw) as ProcDaemonStartPayload;
  } catch (error) {
    const resp: ProcDaemonReadyResponse = {
      ok: false,
      error: `Invalid daemon payload: ${error instanceof Error ? error.message : String(error)}`,
    };
    process.stdout.write(`${JSON.stringify(resp)}\n`);
    process.exit(1);
    return;
  }

  const stateOpts: StatePathOptions = { stateDir: payload.state_dir };
  const startedAt = new Date().toISOString();
  const commandDisplay = redactCommandDisplay(payload.command, payload.args);

  let validWorkspaceId: string;
  let validProcId: string;
  let realLogsDir: string;
  try {
    validWorkspaceId = assertValidWorkspaceId(payload.workspace_id);
    validProcId = assertValidProcId(payload.proc_id);
    const [, verifiedLogsDir] = await Promise.all([
      ensureWorkspaceProcsDir(validWorkspaceId, stateOpts),
      ensureWorkspaceLogsDir(validWorkspaceId, stateOpts),
    ]);
    realLogsDir = verifiedLogsDir;
  } catch (error) {
    const resp: ProcDaemonReadyResponse = {
      ok: false,
      error: `Invalid daemon workspace/proc identity: ${error instanceof Error ? error.message : String(error)}`,
    };
    process.stdout.write(`${JSON.stringify(resp)}\n`);
    process.exit(1);
    return;
  }

  // Always derive the canonical log file path strictly inside verified `realLogsDir`
  // instead of trusting any raw `payload.log_path`.
  const canonicalLogPath = path.join(realLogsDir, `${validProcId}.log`);

  const logWriter = createRotatingLogWriter({
    logPath: canonicalLogPath,
    maxBytes: payload.max_log_bytes || DEFAULT_MAX_LOG_BYTES,
    fileMode: 0o600,
  });

  const child = spawn(payload.command, [...payload.args], {
    cwd: payload.cwd,
    env: payload.env,
    // Keep child and all descendants inside this supervisor's detached PGID!
    detached: false,
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    logWriter.write(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    logWriter.write(chunk);
  });

  let handshakeSent = false;
  let cleanedUp = false;

  const cleanupAndExit = async (code: number): Promise<void> => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    await logWriter.close().catch(() => {});
    await deleteProcessLedgerEntry(validWorkspaceId, validProcId, stateOpts).catch(() => {});
    process.exit(code);
  };

  child.once("error", (error: NodeJS.ErrnoException) => {
    if (!handshakeSent) {
      handshakeSent = true;
      const resp: ProcDaemonReadyResponse = {
        ok: false,
        code: error.code,
        error:
          error.code === "ENOENT"
            ? `Command not found: ${payload.command}`
            : `Failed to spawn "${payload.command}": ${error.message}`,
      };
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
    void cleanupAndExit(error.code === "ENOENT" ? 127 : 1);
  });

  child.once("spawn", () => {
    void (async () => {
      const selfPid = process.pid;
      const identity = await captureProcessIdentity({
        pid: selfPid,
        pgid: selfPid,
        command: payload.command,
        args: payload.args,
        startedAt,
      });

      const entry: ProcessLedgerEntry = {
        version: PROCESS_LEDGER_VERSION,
        proc_id: validProcId,
        workspace_id: validWorkspaceId,
        pid: selfPid,
        pgid: selfPid,
        platform: identity?.platform ?? (process.platform === "darwin" ? "darwin" : "linux"),
        ...(identity?.boot_id ? { boot_id: identity.boot_id } : {}),
        ...(identity?.start_ticks ? { start_ticks: identity.start_ticks } : {}),
        ...(identity?.lstart_utc ? { lstart_utc: identity.lstart_utc } : {}),
        command_fingerprint:
          identity?.command_fingerprint ?? computeCommandFingerprint(payload.command, payload.args),
        command_display: commandDisplay,
        cwd: payload.cwd,
        mode: "daemon",
        log_path: canonicalLogPath,
        started_at: identity?.started_at ?? startedAt,
        ...buildRestartLedgerFields(payload.command, payload.args),
      };

      await writeProcessLedgerEntry(entry, stateOpts);

      if (!handshakeSent) {
        handshakeSent = true;
        const resp: ProcDaemonReadyResponse = {
          ok: true,
          proc_id: validProcId,
          pid: selfPid,
          pgid: selfPid,
          child_pid: child.pid,
          log_path: canonicalLogPath,
          started_at: entry.started_at,
          command_display: commandDisplay,
        };
        process.stdout.write(`${JSON.stringify(resp)}\n`);
        // Close stdout/stderr ends cleanly so parent closing pipes never causes SIGPIPE.
        process.stdout.end();
        process.stderr.end();
      }
    })().catch((error) => {
      if (!handshakeSent) {
        handshakeSent = true;
        const resp: ProcDaemonReadyResponse = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
      void cleanupAndExit(1);
    });
  });

  const forwardSignal = (sig: NodeJS.Signals): void => {
    logWriter.flush();
    if (!child.killed && child.pid) {
      try {
        child.kill(sig);
      } catch {
        // Already exited.
      }
    }
  };
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGINT", () => forwardSignal("SIGINT"));

  child.once("close", () => {
    void cleanupAndExit(0);
  });
}

export interface StoppedProcessSummary {
  readonly proc_id: string;
  readonly pid: number;
  readonly pgid: number;
  readonly mode: ProcessMode;
  readonly command_display: string;
  readonly status: StopProcessGroupStatus;
  readonly signal?: "SIGTERM" | "SIGKILL";
  readonly reason?: string;
  readonly duration_ms: number;
}

export interface StopWorkspaceProcessesOptions extends StatePathOptions {
  readonly stopTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly pidGuardOps?: PidGuardOps;
}

/**
 * Gracefully stops every managed process group registered in
 * `$WTLANE_STATE_DIR/workspaces/<workspaceId>/procs/` using the two-phase
 * 4-tuple anti-PID-reuse guard, cleaning up every ledger entry afterwards.
 */
export async function stopWorkspaceProcesses(
  workspaceId: string,
  options: StopWorkspaceProcessesOptions = {},
): Promise<StoppedProcessSummary[]> {
  let entries: ProcessLedgerEntry[];
  try {
    entries = await listWorkspaceProcessEntries(workspaceId, options);
  } catch {
    return [];
  }

  const results: StoppedProcessSummary[] = [];
  for (const entry of entries) {
    const res = await stopProcessGroup(entry, {
      stopTimeoutMs: options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
      pollIntervalMs: options.pollIntervalMs,
      ops: options.pidGuardOps,
    });
    // Always remove the ledger entry whether stopped, already_exited, or skipped_stale_pid.
    await deleteProcessLedgerEntry(workspaceId, entry.proc_id, options).catch(() => {});
    results.push({
      proc_id: entry.proc_id,
      pid: entry.pid,
      pgid: entry.pgid,
      mode: entry.mode,
      command_display: entry.command_display,
      status: res.status,
      ...(res.signal ? { signal: res.signal } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
      duration_ms: res.durationMs,
    });
  }

  return results;
}

export interface ManagedProcessWithStatus {
  readonly entry: ProcessLedgerEntry;
  readonly alive: boolean;
  readonly outcome: PidGuardVerificationOutcome;
}

/**
 * Lists managed processes for a workspace with live 4-tuple verification status.
 */
export async function listManagedProcessesWithStatus(
  workspaceId: string,
  options: StatePathOptions & { readonly pidGuardOps?: PidGuardOps } = {},
): Promise<ManagedProcessWithStatus[]> {
  let entries: ProcessLedgerEntry[];
  try {
    entries = await listWorkspaceProcessEntries(workspaceId, options);
  } catch {
    return [];
  }

  const out: ManagedProcessWithStatus[] = [];
  for (const entry of entries) {
    const check = await isTrackedProcessAlive(entry, options.pidGuardOps);
    out.push({
      entry,
      alive: check.alive,
      outcome: check.outcome,
    });
  }
  return out;
}

export interface WorkspaceLogCandidate {
  readonly procId: string;
  readonly logPath: string;
  readonly alive: boolean;
  readonly commandDisplay?: string;
  readonly startedAt?: string;
  readonly mtimeMs: number;
}

/**
 * Lists available log targets for a workspace (combining active ledger entries
 * and existing `.log` files in `<stateDir>/workspaces/<workspaceId>/logs/`),
 * sorted with live processes first, then most recently modified.
 */
export async function listWorkspaceLogCandidates(
  workspaceId: string,
  options: StatePathOptions & { readonly pidGuardOps?: PidGuardOps } = {},
): Promise<WorkspaceLogCandidate[]> {
  const validWorkspaceId = assertValidWorkspaceId(workspaceId);
  const byProcId = new Map<string, WorkspaceLogCandidate>();

  // Only fall back to resolving the future path when logs/ does not exist yet (`null`).
  // Never swallow `XdgPathSecurityError` (e.g. symlink tampering on logs/).
  const realLogsDir = await verifyExistingWorkspaceSubdir(
    validWorkspaceId,
    WORKSPACE_LOGS_DIRNAME,
    options,
  );

  const tracked = await listManagedProcessesWithStatus(validWorkspaceId, options);
  for (const item of tracked) {
    let validProcId: string;
    try {
      validProcId = assertValidProcId(item.entry.proc_id);
    } catch {
      continue;
    }

    // Never trust raw `item.entry.log_path` from the ledger JSON; always derive the
    // canonical path strictly inside this workspace's verified `logs/` directory.
    const canonicalLogPath = realLogsDir
      ? path.join(realLogsDir, `${validProcId}.log`)
      : resolveWorkspaceLogFilePath(validWorkspaceId, validProcId, options);

    let mtimeMs = Date.parse(item.entry.started_at) || 0;
    try {
      const st = await lstat(canonicalLogPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        mtimeMs = st.mtimeMs;
      }
    } catch {
      // Log file may not have been written yet.
    }
    byProcId.set(validProcId, {
      procId: validProcId,
      logPath: canonicalLogPath,
      alive: item.alive,
      commandDisplay: item.entry.command_display,
      startedAt: item.entry.started_at,
      mtimeMs,
    });
  }

  if (realLogsDir) {
    try {
      const files = await readdir(realLogsDir);
      for (const fileName of files) {
        if (!fileName.endsWith(".log")) {
          continue;
        }
        const procId = fileName.slice(0, -".log".length);
        if (!PROC_ID_PATTERN.test(procId)) {
          continue;
        }
        const fullPath = path.join(realLogsDir, fileName);
        try {
          const st = await lstat(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            continue;
          }
          if (!byProcId.has(procId)) {
            byProcId.set(procId, {
              procId,
              logPath: fullPath,
              alive: false,
              mtimeMs: st.mtimeMs,
            });
          }
        } catch {
          // Ignore transient race.
        }
      }
    } catch {
      // Ignore unreadable dir.
    }
  }

  const list = Array.from(byProcId.values());
  list.sort(
    (a, b) =>
      Number(b.alive) - Number(a.alive) ||
      b.mtimeMs - a.mtimeMs ||
      a.procId.localeCompare(b.procId),
  );
  return list;
}
