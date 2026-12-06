import { spawn } from "node:child_process";
import { lstat, unlink } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../utils/atomic-file.js";
import {
  hasInlineSecretInCommandArgs,
  redactCommandDisplay,
  redactTextLine,
} from "../utils/redact.js";
import {
  assertValidProcId,
  assertValidWorkspaceId,
  ensureWorkspaceLogsDir,
  ensureWorkspaceProcsDir,
  type StatePathOptions,
  verifyExistingWorkspaceSubdir,
  WORKSPACE_PROCS_DIRNAME,
  XdgPathSecurityError,
} from "../utils/xdg.js";
import { createRotatingLogWriter, DEFAULT_MAX_LOG_BYTES } from "./log-rotator.js";
import { captureProcessIdentity, computeCommandFingerprint } from "./pid-guard.js";

const PROCESS_LEDGER_VERSION = 1 as const;

export interface ProcDaemonRestartSpec {
  readonly executable: string;
  args: string[];
}

export interface ProcDaemonStartPayload {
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

export interface ProcDaemonReadyResponse {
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

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Builds the `restartable` / `restart_spec` fields for a process ledger entry.
 * If inline secrets are detected in `command` or `args`, marks `restartable: false`
 * and omits `restart_spec` completely so zero plaintext secrets hit disk.
 */
export function buildRestartLedgerFields(
  command: string,
  args: readonly string[],
): { readonly restartable: boolean; readonly restart_spec?: ProcDaemonRestartSpec } {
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

interface LiteProcessLedgerRecord {
  readonly version: 1;
  readonly proc_id: string;
  readonly workspace_id: string;
  readonly pid: number;
  readonly pgid: number;
  readonly platform: "linux" | "darwin";
  readonly boot_id?: string;
  readonly start_ticks?: string;
  readonly lstart_utc?: string;
  readonly command_fingerprint: string;
  readonly command_display: string;
  readonly cwd: string;
  readonly mode: "daemon";
  readonly log_path: string;
  readonly started_at: string;
  readonly restartable?: boolean;
  readonly restart_spec?: ProcDaemonRestartSpec;
}

/**
 * Zero-`zod` atomic ledger writer used exclusively by the slim `proc-daemon.js`
 * supervisor so background process supervisors stay minimal in startup time and RSS.
 */
async function writeProcessLedgerEntryLite(
  entry: LiteProcessLedgerRecord,
  options: StatePathOptions,
): Promise<string> {
  const validWsId = assertValidWorkspaceId(entry.workspace_id);
  const validProcId = assertValidProcId(entry.proc_id);
  const realProcsDir = await ensureWorkspaceProcsDir(validWsId, options);
  const targetPath = path.join(realProcsDir, `${validProcId}.json`);

  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        targetPath,
        `Refusing to write process ledger file "${targetPath}": path is a symbolic link`,
      );
    }
  } catch (error) {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  const hasSecretSpec =
    entry.restart_spec !== undefined &&
    hasInlineSecretInCommandArgs(entry.restart_spec.executable, entry.restart_spec.args);
  const { restart_spec: rawSpec, ...rest } = entry;
  const sanitized: LiteProcessLedgerRecord = {
    ...rest,
    command_display: redactTextLine(entry.command_display),
    ...(hasSecretSpec || entry.restartable === false
      ? { restartable: false }
      : rawSpec !== undefined
        ? { restartable: entry.restartable ?? true, restart_spec: rawSpec }
        : entry.restartable !== undefined
          ? { restartable: entry.restartable }
          : {}),
  };

  await writeFileAtomic(targetPath, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600 });
  return targetPath;
}

async function deleteProcessLedgerEntryLite(
  workspaceId: string,
  procId: string,
  options: StatePathOptions,
): Promise<void> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const validProcId = assertValidProcId(procId);
  const realProcsDir = await verifyExistingWorkspaceSubdir(
    validWsId,
    WORKSPACE_PROCS_DIRNAME,
    options,
  );
  if (!realProcsDir) {
    return;
  }
  const targetPath = path.join(realProcsDir, `${validProcId}.json`);
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return;
    }
    await unlink(targetPath);
  } catch (error) {
    if (!(isErrnoException(error) && error.code === "ENOENT")) {
      throw error;
    }
  }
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
 * Slim zero-`zod` detached supervisor entrypoint invoked via `proc-daemon.js`,
 * `proxy-daemon.js --mode proc-daemon`, or `cli.js __proc-daemon`.
 * Runs in its own PGID (`process.pid`), pipes the child's stdout/stderr into the
 * 2MB×2 redacted rotating log writer, maintains `procs/<procId>.json`, and exits
 * cleanly when the child exits.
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
    await deleteProcessLedgerEntryLite(validWorkspaceId, validProcId, stateOpts).catch(() => {});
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

      const entry: LiteProcessLedgerRecord = {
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

      await writeProcessLedgerEntryLite(entry, stateOpts);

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
