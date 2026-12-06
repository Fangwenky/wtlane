import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { redactCommandDisplay } from "../utils/redact.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_STOP_TIMEOUT_MS = 5_000;
export const DEFAULT_STOP_POLL_INTERVAL_MS = 100;

export type SupportedProcessPlatform = "linux" | "darwin";

export interface ProcessIdentityRecord {
  readonly pid: number;
  readonly pgid: number;
  readonly platform: SupportedProcessPlatform;
  readonly boot_id?: string;
  readonly start_ticks?: string;
  readonly lstart_utc?: string;
  readonly command_fingerprint: string;
  readonly started_at: string;
}

export interface ParsedLinuxProcStat {
  readonly pid: number;
  readonly comm: string;
  readonly state: string;
  readonly ppid: number;
  readonly pgrp: number;
  readonly startTicks: string;
  readonly isDead: boolean;
}

export interface ParsedMacOsPsEntry {
  readonly pgid?: number;
  readonly pid?: number;
  readonly stat?: string;
  readonly lstartUtc: string;
  readonly startedAtMs: number;
  readonly command: string;
  readonly isDefunct: boolean;
}

export interface ProcessGroupMemberSample {
  readonly pid: number;
  readonly startTicks?: string;
  readonly lstartUtc?: string;
  readonly startedAtMs?: number;
  readonly command?: string;
}

export interface CapturedProcessIdentity {
  readonly pid: number;
  readonly pgid: number;
  readonly platform: SupportedProcessPlatform;
  readonly boot_id?: string;
  readonly start_ticks?: string;
  readonly lstart_utc?: string;
  readonly command_fingerprint: string;
  readonly started_at: string;
}

export type PidGuardVerificationOutcome =
  | {
      readonly status: "verified_leader";
      readonly targetPgid: number;
      readonly leaderPid: number;
    }
  | {
      readonly status: "verified_group_only";
      readonly targetPgid: number;
      readonly survivingPids: readonly number[];
    }
  | {
      readonly status: "already_exited";
      readonly reason: string;
    }
  | {
      readonly status: "pid_reused";
      readonly reason: string;
    }
  | {
      readonly status: "unsafe_target";
      readonly reason: string;
    };

export type StopProcessGroupStatus = "stopped" | "killed" | "already_exited" | "skipped_stale_pid";

export interface StopProcessGroupResult {
  readonly status: StopProcessGroupStatus;
  readonly signal?: "SIGTERM" | "SIGKILL";
  readonly verificationsPerformed: number;
  readonly reason?: string;
  readonly durationMs: number;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly encoding?: "utf8";
    readonly timeout?: number;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface PidGuardOps {
  readonly platform?: NodeJS.Platform;
  readonly selfPid?: number;
  readonly selfPgid?: number | null;
  readonly readFileFn?: (filePath: string) => Promise<string>;
  readonly readdirFn?: (dirPath: string) => Promise<readonly string[]>;
  readonly execFileFn?: ExecFileLike;
  readonly killFn?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly nowFn?: () => number;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function defaultReadFile(filePath: string): Promise<string> {
  return readFile(filePath, "utf8");
}

function defaultReaddir(dirPath: string): Promise<readonly string[]> {
  return readdir(dirPath);
}

async function defaultExecFile(
  file: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly encoding?: "utf8";
    readonly timeout?: number;
  },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const res = await execFileAsync(file, [...args], {
    env: options.env,
    encoding: "utf8",
    timeout: options.timeout ?? 5_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return {
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function defaultKill(pid: number, signal: NodeJS.Signals | 0): void {
  process.kill(pid, signal);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Computes a credential-free command fingerprint (`<execName>:<sha256-prefix>`)
 * from the redacted command display string.
 */
export function computeCommandFingerprint(command: string, args: readonly string[] = []): string {
  const execName = path.basename(command.trim()) || "cmd";
  const safeExec = execName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48) || "cmd";
  const redactedDisplay = redactCommandDisplay(command, args);
  const hash12 = createHash("sha256").update(redactedDisplay).digest("hex").slice(0, 12);
  return `${safeExec}:${hash12}`;
}

/**
 * Parses Linux `/proc/<pid>/stat` safely by locating the LAST `)` so process
 * names (`comm`) containing spaces or nested parentheses never shift fields.
 *
 * After `)`:
 * - index 0: Field 3 `state` (`Z`/`X`/`x` => dead/zombie)
 * - index 1: Field 4 `ppid`
 * - index 2: Field 5 `pgrp` (PGID)
 * - index 19: Field 22 `starttime` (20th whitespace-separated token after `)`)
 */
export function parseLinuxProcStat(raw: string): ParsedLinuxProcStat | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const firstParen = trimmed.indexOf("(");
  const lastParen = trimmed.lastIndexOf(")");
  if (firstParen <= 0 || lastParen <= firstParen) {
    return null;
  }

  const pidStr = trimmed.slice(0, firstParen).trim();
  if (!/^\d+$/.test(pidStr)) {
    return null;
  }
  const pid = Number.parseInt(pidStr, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }

  const comm = trimmed.slice(firstParen + 1, lastParen);
  const rest = trimmed.slice(lastParen + 1).trim();
  if (rest.length === 0) {
    return null;
  }

  const fields = rest.split(/\s+/);
  // Field 22 (starttime) is index 19 (20th field after `)`).
  if (fields.length < 20) {
    return null;
  }

  const state = fields[0] ?? "";
  const ppidStr = fields[1] ?? "";
  const pgrpStr = fields[2] ?? "";
  const startTicks = fields[19] ?? "";

  if (!/^-?\d+$/.test(ppidStr) || !/^-?\d+$/.test(pgrpStr) || !/^\d+$/.test(startTicks)) {
    return null;
  }

  const ppid = Number.parseInt(ppidStr, 10);
  const pgrp = Number.parseInt(pgrpStr, 10);
  const upperState = state.toUpperCase();
  const isDead = upperState === "Z" || upperState === "X";

  return {
    pid,
    comm,
    state,
    ppid,
    pgrp,
    startTicks,
    isDead,
  };
}

/**
 * Normalizes a POSIX `LC_ALL=C TZ=UTC` `lstart` timestamp string (collapsing
 * internal spaces such as `Dec  5` -> `Dec 5`) and parses it to UTC epoch ms.
 */
export function normalizeMacOsLstart(rawLstart: string): {
  readonly normalized: string;
  readonly epochMs: number;
} | null {
  const normalized = rawLstart.trim().replace(/\s+/g, " ");
  // Format: "Sat Dec 5 05:52:01 2026"
  const match =
    /^([A-Z][a-z]{2})\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})$/.exec(
      normalized,
    );
  if (!match) {
    return null;
  }
  const epochMs = Date.parse(`${normalized} UTC`);
  if (!Number.isFinite(epochMs)) {
    return null;
  }
  return { normalized, epochMs };
}

const MACOS_PS_SINGLE_LINE_PATTERN =
  /^\s*(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/;

const MACOS_PS_GROUP_LINE_PATTERN =
  /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/;

function isMacOsZombieOrDefunct(stat: string, command: string): boolean {
  return (
    stat.toUpperCase().startsWith("Z") || command.includes("<defunct>") || command.length === 0
  );
}

/**
 * Parses a single output line from macOS BSD
 * `LC_ALL=C TZ=UTC ps -p <pid> -o pgid=,stat=,lstart=,command=`.
 */
export function parseMacOsPsSingleOutput(stdout: string): ParsedMacOsPsEntry | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return null;
  }
  const firstLine = lines[0] ?? "";
  const match = MACOS_PS_SINGLE_LINE_PATTERN.exec(firstLine);
  if (!match) {
    return null;
  }
  const pgid = Number.parseInt(match[1] ?? "", 10);
  const stat = (match[2] ?? "").trim();
  const rawLstart = match[3] ?? "";
  const command = (match[4] ?? "").trim();
  if (!Number.isSafeInteger(pgid) || pgid <= 0 || stat.length === 0) {
    return null;
  }
  const parsedLstart = normalizeMacOsLstart(rawLstart);
  if (!parsedLstart) {
    return null;
  }
  const isDefunct = isMacOsZombieOrDefunct(stat, command);
  return {
    pgid,
    stat,
    lstartUtc: parsedLstart.normalized,
    startedAtMs: parsedLstart.epochMs,
    command,
    isDefunct,
  };
}

/**
 * Parses multi-line output from macOS BSD
 * `LC_ALL=C TZ=UTC ps -axo pid=,pgid=,stat=,lstart=,command=`.
 */
export function parseMacOsPsGroupOutput(stdout: string): ParsedMacOsPsEntry[] {
  const entries: ParsedMacOsPsEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const match = MACOS_PS_GROUP_LINE_PATTERN.exec(trimmed);
    if (!match) {
      continue;
    }
    const pid = Number.parseInt(match[1] ?? "", 10);
    const pgid = Number.parseInt(match[2] ?? "", 10);
    const stat = (match[3] ?? "").trim();
    const rawLstart = match[4] ?? "";
    const command = (match[5] ?? "").trim();
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(pgid) || pgid <= 0) {
      continue;
    }
    const parsedLstart = normalizeMacOsLstart(rawLstart);
    if (!parsedLstart) {
      continue;
    }
    const isDefunct = isMacOsZombieOrDefunct(stat, command);
    entries.push({
      pid,
      pgid,
      stat,
      lstartUtc: parsedLstart.normalized,
      startedAtMs: parsedLstart.epochMs,
      command,
      isDefunct,
    });
  }
  return entries;
}

/**
 * Reads the Linux kernel boot identifier from `/proc/sys/kernel/random/boot_id`,
 * falling back to `/proc/stat`'s `btime` field when `boot_id` is unreadable.
 */
export async function readLinuxBootId(
  readFileFn: (filePath: string) => Promise<string> = defaultReadFile,
): Promise<string | null> {
  try {
    const raw = (await readFileFn("/proc/sys/kernel/random/boot_id")).trim();
    if (raw.length > 0) {
      return raw;
    }
  } catch {
    // Fallback to `/proc/stat` btime below.
  }

  try {
    const statRaw = await readFileFn("/proc/stat");
    const match = /^btime\s+(\d+)/m.exec(statRaw);
    if (match?.[1]) {
      return `btime:${match[1]}`;
    }
  } catch {
    // Unreadable /proc/stat.
  }

  return null;
}

export async function readLinuxCmdline(
  pid: number,
  readFileFn: (filePath: string) => Promise<string> = defaultReadFile,
): Promise<string> {
  try {
    const raw = await readFileFn(`/proc/${pid}/cmdline`);
    return raw
      .split("\0")
      .filter((part) => part.length > 0)
      .join(" ");
  } catch {
    return "";
  }
}

export async function readLinuxProcStat(
  pid: number,
  readFileFn: (filePath: string) => Promise<string> = defaultReadFile,
): Promise<ParsedLinuxProcStat | null> {
  try {
    const raw = await readFileFn(`/proc/${pid}/stat`);
    return parseLinuxProcStat(raw);
  } catch {
    return null;
  }
}

export async function listLinuxProcessGroupMembers(
  pgid: number,
  ops: Pick<PidGuardOps, "readFileFn" | "readdirFn"> = {},
): Promise<ProcessGroupMemberSample[]> {
  const readFileFn = ops.readFileFn ?? defaultReadFile;
  const readdirFn = ops.readdirFn ?? defaultReaddir;

  let entries: readonly string[];
  try {
    entries = await readdirFn("/proc");
  } catch {
    return [];
  }

  const members: ProcessGroupMemberSample[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    const pid = Number.parseInt(name, 10);
    if (!Number.isSafeInteger(pid) || pid <= 1) {
      continue;
    }
    const parsed = await readLinuxProcStat(pid, readFileFn);
    if (!parsed || parsed.isDead || parsed.pgrp !== pgid) {
      continue;
    }
    members.push({
      pid: parsed.pid,
      startTicks: parsed.startTicks,
    });
  }

  return members;
}

function buildMacOsPsEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LC_ALL: "C",
    TZ: "UTC",
  };
}

export async function inspectMacOsProcess(
  pid: number,
  execFileFn: ExecFileLike = defaultExecFile,
): Promise<ParsedMacOsPsEntry | null> {
  try {
    const { stdout } = await execFileFn(
      "ps",
      ["-p", String(pid), "-o", "pgid=,stat=,lstart=,command="],
      {
        env: buildMacOsPsEnv(),
        encoding: "utf8",
        timeout: 5_000,
      },
    );
    return parseMacOsPsSingleOutput(stdout);
  } catch {
    return null;
  }
}

export async function listMacOsProcessGroupMembers(
  pgid: number,
  execFileFn: ExecFileLike = defaultExecFile,
): Promise<ProcessGroupMemberSample[]> {
  try {
    const { stdout } = await execFileFn("ps", ["-axo", "pid=,pgid=,stat=,lstart=,command="], {
      env: buildMacOsPsEnv(),
      encoding: "utf8",
      timeout: 5_000,
    });
    return parseMacOsPsGroupOutput(stdout)
      .filter(
        (entry) =>
          entry.pgid === pgid && !entry.isDefunct && entry.pid !== undefined && entry.pid > 1,
      )
      .map((entry) => ({
        pid: entry.pid as number,
        lstartUtc: entry.lstartUtc,
        startedAtMs: entry.startedAtMs,
        command: entry.command,
      }));
  } catch {
    return [];
  }
}

const DEFAULT_LINUX_PAGE_SIZE_BYTES = 4096;

/**
 * Parses Linux `/proc/<pid>/statm` (`size resident shared ...`) and returns
 * resident set size (RSS) in bytes, or `null` if unparseable.
 */
export function parseLinuxStatmRssBytes(
  raw: string,
  pageSizeBytes: number = DEFAULT_LINUX_PAGE_SIZE_BYTES,
): number | null {
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 2) {
    return null;
  }
  const residentPages = Number.parseInt(parts[1] ?? "", 10);
  if (!Number.isFinite(residentPages) || residentPages < 0) {
    return null;
  }
  return residentPages * pageSizeBytes;
}

/**
 * Measures the total Resident Set Size (RSS) in bytes across all live members
 * of a process group (`pgid`):
 * - Linux: sums `/proc/<pid>/statm` resident pages × 4096 across group members.
 * - macOS: sums `ps -g <pgid> -o rss=` (KiB) × 1024.
 * Returns `null` if the process group cannot be inspected or has no live members.
 */
export async function measurePgidRssBytes(
  pgid: number,
  ops: Pick<PidGuardOps, "platform" | "readFileFn" | "readdirFn" | "execFileFn"> = {},
): Promise<number | null> {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) {
    return null;
  }
  const platform = ops.platform ?? process.platform;

  if (platform === "linux") {
    const readFileFn = ops.readFileFn ?? defaultReadFile;
    const members = await listLinuxProcessGroupMembers(pgid, ops);
    if (members.length === 0) {
      return null;
    }
    let total = 0;
    let counted = 0;
    await Promise.all(
      members.map(async (member) => {
        try {
          const statm = await readFileFn(`/proc/${member.pid}/statm`);
          const rss = parseLinuxStatmRssBytes(statm);
          if (rss !== null) {
            total += rss;
            counted += 1;
          }
        } catch {
          // Member may have exited between /proc scan and statm read.
        }
      }),
    );
    return counted > 0 ? total : null;
  }

  if (platform === "darwin") {
    const execFileFn = ops.execFileFn ?? defaultExecFile;
    try {
      const { stdout } = await execFileFn("ps", ["-g", String(pgid), "-o", "rss="], {
        env: buildMacOsPsEnv(),
        encoding: "utf8",
        timeout: 3_000,
      });
      let totalKiB = 0;
      let counted = 0;
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!/^\d+$/.test(trimmed)) {
          continue;
        }
        const kib = Number.parseInt(trimmed, 10);
        if (Number.isFinite(kib) && kib >= 0) {
          totalKiB += kib;
          counted += 1;
        }
      }
      return counted > 0 ? totalKiB * 1024 : null;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Batch-measures total RSS in bytes for multiple process groups (`pgids`) using a
 * single `/proc` scan (Linux) or single `ps -ax -o pgid=,rss=` invocation (macOS),
 * preventing N-process spawn storms during Control Tower snapshot polling.
 */
export async function measurePgidRssBytesBatch(
  pgids: readonly number[],
  ops: Pick<PidGuardOps, "platform" | "readFileFn" | "readdirFn" | "execFileFn"> = {},
): Promise<ReadonlyMap<number, number>> {
  const targets = new Set<number>();
  for (const pgid of pgids) {
    if (Number.isSafeInteger(pgid) && pgid > 1) {
      targets.add(pgid);
    }
  }
  const totals = new Map<number, number>();
  if (targets.size === 0) {
    return totals;
  }

  const platform = ops.platform ?? process.platform;

  if (platform === "linux") {
    const readdirFn = ops.readdirFn ?? defaultReaddir;
    const readFileFn = ops.readFileFn ?? defaultReadFile;
    let entries: readonly string[];
    try {
      entries = await readdirFn("/proc");
    } catch {
      return totals;
    }

    const numericPids = entries.filter((name) => /^\d+$/.test(name));
    await Promise.all(
      numericPids.map(async (pidStr) => {
        try {
          const statRaw = await readFileFn(`/proc/${pidStr}/stat`);
          const parsed = parseLinuxProcStat(statRaw);
          if (!parsed || parsed.isDead || !targets.has(parsed.pgrp)) {
            return;
          }
          const statmRaw = await readFileFn(`/proc/${pidStr}/statm`);
          const rss = parseLinuxStatmRssBytes(statmRaw);
          if (rss !== null) {
            totals.set(parsed.pgrp, (totals.get(parsed.pgrp) ?? 0) + rss);
          }
        } catch {
          // Process may have exited or belong to another user; ignore cleanly.
        }
      }),
    );
    return totals;
  }

  if (platform === "darwin") {
    const execFileFn = ops.execFileFn ?? defaultExecFile;
    try {
      const { stdout } = await execFileFn("ps", ["-ax", "-o", "pgid=,rss="], {
        env: buildMacOsPsEnv(),
        encoding: "utf8",
        timeout: 3_000,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (!match?.[1] || !match[2]) {
          continue;
        }
        const pgid = Number.parseInt(match[1], 10);
        if (!targets.has(pgid)) {
          continue;
        }
        const kib = Number.parseInt(match[2], 10);
        if (Number.isFinite(kib) && kib >= 0) {
          totals.set(pgid, (totals.get(pgid) ?? 0) + kib * 1024);
        }
      }
    } catch {
      return totals;
    }
    return totals;
  }

  return totals;
}

let cachedSelfPgid: number | null | undefined;

/**
 * Resolves the caller's own PGID so the hard safety guardrail can guarantee
 * we never send signals to our own process group.
 */
export async function resolveSelfPgid(ops: PidGuardOps = {}): Promise<number | null> {
  if (ops.selfPgid !== undefined) {
    return ops.selfPgid;
  }
  const hasCustomOps =
    ops.platform !== undefined ||
    ops.selfPid !== undefined ||
    ops.readFileFn !== undefined ||
    ops.execFileFn !== undefined;
  if (!hasCustomOps && cachedSelfPgid !== undefined) {
    return cachedSelfPgid;
  }

  const platform = ops.platform ?? process.platform;
  const selfPid = ops.selfPid ?? process.pid;
  let resolved: number | null = null;

  if (platform === "linux") {
    const stat = await readLinuxProcStat(selfPid, ops.readFileFn ?? defaultReadFile);
    if (stat && stat.pgrp > 1) {
      resolved = stat.pgrp;
    }
  } else if (platform === "darwin") {
    const info = await inspectMacOsProcess(selfPid, ops.execFileFn ?? defaultExecFile);
    if (info?.pgid && info.pgid > 1) {
      resolved = info.pgid;
    }
  }

  if (!hasCustomOps) {
    cachedSelfPgid = resolved;
  }
  return resolved;
}

/**
 * Captures the cross-platform 4-tuple process identity immediately after spawn.
 */
export async function captureProcessIdentity(
  params: {
    readonly pid: number;
    readonly pgid?: number;
    readonly command: string;
    readonly args?: readonly string[];
    readonly startedAt?: string;
  },
  ops: PidGuardOps = {},
): Promise<CapturedProcessIdentity | null> {
  const platform = ops.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin") {
    return null;
  }
  if (!Number.isSafeInteger(params.pid) || params.pid <= 1) {
    return null;
  }

  const startedAt = params.startedAt ?? new Date().toISOString();
  const commandFingerprint = computeCommandFingerprint(params.command, params.args ?? []);

  if (platform === "linux") {
    const readFileFn = ops.readFileFn ?? defaultReadFile;
    const [stat, bootId] = await Promise.all([
      readLinuxProcStat(params.pid, readFileFn),
      readLinuxBootId(readFileFn),
    ]);
    if (!stat || stat.isDead || !bootId) {
      return null;
    }
    const pgid = params.pgid ?? stat.pgrp;
    if (!Number.isSafeInteger(pgid) || pgid <= 1) {
      return null;
    }
    return {
      pid: params.pid,
      pgid,
      platform: "linux",
      boot_id: bootId,
      start_ticks: stat.startTicks,
      command_fingerprint: commandFingerprint,
      started_at: startedAt,
    };
  }

  // darwin
  const execFileFn = ops.execFileFn ?? defaultExecFile;
  const info = await inspectMacOsProcess(params.pid, execFileFn);
  if (!info || info.isDefunct) {
    return null;
  }
  const pgid = params.pgid ?? info.pgid ?? params.pid;
  if (!Number.isSafeInteger(pgid) || pgid <= 1) {
    return null;
  }
  return {
    pid: params.pid,
    pgid,
    platform: "darwin",
    lstart_utc: info.lstartUtc,
    command_fingerprint: commandFingerprint,
    started_at: startedAt,
  };
}

/**
 * Executes a strict cross-platform 4-tuple anti-PID-reuse verification against
 * a recorded process ledger entry.
 *
 * Guardrails:
 * 1. Rejects PID <= 1, PGID <= 1, self PID, or caller's own PGID.
 * 2. On Linux: verifies `boot_id`, `pgrp === pgid`, `start_ticks`, and non-zombie state.
 * 3. On macOS: verifies `pgid` and `LC_ALL=C TZ=UTC` `lstart_utc`.
 * 4. If leader is dead (ESRCH/Z), scans surviving `pgid` members and ONLY
 *    approves signaling `-pgid` when >= 1 surviving member exists AND every
 *    surviving member started at or after the recorded leader start time.
 */
export async function verifyProcessIdentity(
  record: ProcessIdentityRecord,
  ops: PidGuardOps = {},
): Promise<PidGuardVerificationOutcome> {
  const platform = ops.platform ?? process.platform;
  const selfPid = ops.selfPid ?? process.pid;

  if (
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 1 ||
    !Number.isSafeInteger(record.pgid) ||
    record.pgid <= 1
  ) {
    return {
      status: "unsafe_target",
      reason: `Refusing to target invalid pid=${record.pid} / pgid=${record.pgid}`,
    };
  }

  if (record.pid === selfPid) {
    return {
      status: "unsafe_target",
      reason: `Refusing to target current process pid=${selfPid}`,
    };
  }

  const selfPgid = await resolveSelfPgid(ops);
  if (selfPgid !== null && record.pgid === selfPgid) {
    return {
      status: "unsafe_target",
      reason: `Refusing to signal caller's own process group pgid=${selfPgid}`,
    };
  }

  if (platform !== record.platform) {
    return {
      status: "pid_reused",
      reason: `Platform mismatch: ledger recorded "${record.platform}", host is "${platform}"`,
    };
  }

  if (platform === "linux") {
    const readFileFn = ops.readFileFn ?? defaultReadFile;
    if (!record.boot_id || !record.start_ticks || !/^\d+$/.test(record.start_ticks)) {
      return {
        status: "pid_reused",
        reason: "Incomplete Linux 4-tuple identity (missing boot_id or start_ticks)",
      };
    }

    const currentBootId = await readLinuxBootId(readFileFn);
    if (!currentBootId) {
      return {
        status: "pid_reused",
        reason: "Unable to read Linux boot_id for PID reuse verification",
      };
    }
    if (currentBootId !== record.boot_id) {
      return {
        status: "pid_reused",
        reason: `Host rebooted (recorded boot_id=${record.boot_id}, current=${currentBootId})`,
      };
    }

    const leaderStat = await readLinuxProcStat(record.pid, readFileFn);
    if (leaderStat && !leaderStat.isDead) {
      if (leaderStat.pgrp !== record.pgid) {
        return {
          status: "pid_reused",
          reason: `PID ${record.pid} now belongs to pgid=${leaderStat.pgrp} (expected ${record.pgid})`,
        };
      }
      if (leaderStat.startTicks !== record.start_ticks) {
        return {
          status: "pid_reused",
          reason: `PID ${record.pid} starttime mismatch (recorded=${record.start_ticks}, current=${leaderStat.startTicks})`,
        };
      }
      return {
        status: "verified_leader",
        targetPgid: record.pgid,
        leaderPid: record.pid,
      };
    }

    // Leader exited (ESRCH) or is zombie (Z/X): check surviving members of the same pgid.
    const members = await listLinuxProcessGroupMembers(record.pgid, ops);
    if (members.length === 0) {
      return {
        status: "already_exited",
        reason: leaderStat?.isDead
          ? `Leader PID ${record.pid} is zombie (${leaderStat.state}) and no group members remain`
          : `Leader PID ${record.pid} and process group ${record.pgid} have exited`,
      };
    }

    const leaderTicks = BigInt(record.start_ticks);
    const survivingPids: number[] = [];
    for (const member of members) {
      if (member.pid === selfPid || member.pid <= 1) {
        return {
          status: "unsafe_target",
          reason: `Process group ${record.pgid} contains protected PID ${member.pid}`,
        };
      }
      if (!member.startTicks || !/^\d+$/.test(member.startTicks)) {
        return {
          status: "pid_reused",
          reason: `Unable to verify starttime of group member PID ${member.pid}`,
        };
      }
      if (BigInt(member.startTicks) < leaderTicks) {
        return {
          status: "pid_reused",
          reason: `Process group ${record.pgid} contains member PID ${member.pid} started earlier (${member.startTicks} < ${record.start_ticks})`,
        };
      }
      survivingPids.push(member.pid);
    }

    return {
      status: "verified_group_only",
      targetPgid: record.pgid,
      survivingPids,
    };
  }

  // darwin
  const execFileFn = ops.execFileFn ?? defaultExecFile;
  if (!record.lstart_utc) {
    return {
      status: "pid_reused",
      reason: "Incomplete macOS 4-tuple identity (missing lstart_utc)",
    };
  }
  const recordedLstart = normalizeMacOsLstart(record.lstart_utc);
  if (!recordedLstart) {
    return {
      status: "pid_reused",
      reason: `Unparseable recorded macOS lstart_utc "${record.lstart_utc}"`,
    };
  }

  const leaderInfo = await inspectMacOsProcess(record.pid, execFileFn);
  if (leaderInfo && !leaderInfo.isDefunct) {
    if (leaderInfo.pgid !== record.pgid) {
      return {
        status: "pid_reused",
        reason: `PID ${record.pid} now belongs to pgid=${leaderInfo.pgid ?? "unknown"} (expected ${record.pgid})`,
      };
    }
    if (leaderInfo.lstartUtc !== recordedLstart.normalized) {
      return {
        status: "pid_reused",
        reason: `PID ${record.pid} lstart mismatch (recorded="${recordedLstart.normalized}", current="${leaderInfo.lstartUtc}")`,
      };
    }
    return {
      status: "verified_leader",
      targetPgid: record.pgid,
      leaderPid: record.pid,
    };
  }

  // Leader exited on macOS: inspect surviving members of pgid.
  const members = await listMacOsProcessGroupMembers(record.pgid, execFileFn);
  if (members.length === 0) {
    return {
      status: "already_exited",
      reason: `Leader PID ${record.pid} and process group ${record.pgid} have exited`,
    };
  }

  const survivingPids: number[] = [];
  for (const member of members) {
    if (member.pid === selfPid || member.pid <= 1) {
      return {
        status: "unsafe_target",
        reason: `Process group ${record.pgid} contains protected PID ${member.pid}`,
      };
    }
    if (member.startedAtMs === undefined || !Number.isFinite(member.startedAtMs)) {
      return {
        status: "pid_reused",
        reason: `Unable to verify start time of macOS group member PID ${member.pid}`,
      };
    }
    if (member.startedAtMs < recordedLstart.epochMs) {
      return {
        status: "pid_reused",
        reason: `Process group ${record.pgid} contains member PID ${member.pid} started before leader (${member.lstartUtc} < ${recordedLstart.normalized})`,
      };
    }
    survivingPids.push(member.pid);
  }

  return {
    status: "verified_group_only",
    targetPgid: record.pgid,
    survivingPids,
  };
}

/**
 * Checks whether a recorded process ledger entry currently has any verified live
 * leader or grandchild members in its process group.
 */
export async function isTrackedProcessAlive(
  record: ProcessIdentityRecord,
  ops: PidGuardOps = {},
): Promise<{
  readonly alive: boolean;
  readonly outcome: PidGuardVerificationOutcome;
}> {
  const outcome = await verifyProcessIdentity(record, ops);
  const alive = outcome.status === "verified_leader" || outcome.status === "verified_group_only";
  return { alive, outcome };
}

/**
 * Two-phase re-verification process-group shutdown state machine:
 * 1. First 4-tuple verification before `SIGTERM` -> `kill(-pgid, "SIGTERM")`
 * 2. Poll every `pollIntervalMs` (default 100ms) until exited or `stopTimeoutMs` (default 5000ms)
 * 3. Second 4-tuple verification before `SIGKILL` -> `kill(-pgid, "SIGKILL")`
 *
 * If either verification returns `pid_reused` or `unsafe_target`, NEVER sends
 * any signal and returns `{ status: "skipped_stale_pid" }`.
 */
export async function stopProcessGroup(
  record: ProcessIdentityRecord,
  options: {
    readonly stopTimeoutMs?: number;
    readonly pollIntervalMs?: number;
    readonly killWaitMs?: number;
    readonly ops?: PidGuardOps;
  } = {},
): Promise<StopProcessGroupResult> {
  const ops = options.ops ?? {};
  const killFn = ops.killFn ?? defaultKill;
  const sleepFn = ops.sleepFn ?? defaultSleep;
  const nowFn = ops.nowFn ?? Date.now;
  const stopTimeoutMs = Math.max(0, options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_STOP_POLL_INTERVAL_MS);
  const killWaitMs = Math.max(0, options.killWaitMs ?? 500);

  const startedAtMs = nowFn();
  let verificationsPerformed = 0;

  // Phase 1: First 4-tuple verification BEFORE SIGTERM.
  verificationsPerformed += 1;
  const firstCheck = await verifyProcessIdentity(record, ops);
  if (firstCheck.status === "already_exited") {
    return {
      status: "already_exited",
      verificationsPerformed,
      reason: firstCheck.reason,
      durationMs: Math.max(0, nowFn() - startedAtMs),
    };
  }
  if (firstCheck.status === "pid_reused" || firstCheck.status === "unsafe_target") {
    return {
      status: "skipped_stale_pid",
      verificationsPerformed,
      reason: firstCheck.reason,
      durationMs: Math.max(0, nowFn() - startedAtMs),
    };
  }

  try {
    killFn(-firstCheck.targetPgid, "SIGTERM");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ESRCH") {
      return {
        status: "already_exited",
        verificationsPerformed,
        reason: `Process group ${firstCheck.targetPgid} exited before SIGTERM delivery`,
        durationMs: Math.max(0, nowFn() - startedAtMs),
      };
    }
    return {
      status: "skipped_stale_pid",
      verificationsPerformed,
      reason: `Failed to deliver SIGTERM to -${firstCheck.targetPgid}: ${error instanceof Error ? error.message : String(error)}`,
      durationMs: Math.max(0, nowFn() - startedAtMs),
    };
  }

  // Poll until all members of the verified group exit or timeout expires.
  const deadline = startedAtMs + stopTimeoutMs;
  while (nowFn() < deadline) {
    const remaining = deadline - nowFn();
    await sleepFn(Math.min(pollIntervalMs, Math.max(1, remaining)));
    const pollCheck = await verifyProcessIdentity(record, ops);
    if (pollCheck.status === "already_exited") {
      return {
        status: "stopped",
        signal: "SIGTERM",
        verificationsPerformed,
        durationMs: Math.max(0, nowFn() - startedAtMs),
      };
    }
    if (pollCheck.status === "pid_reused" || pollCheck.status === "unsafe_target") {
      return {
        status: "skipped_stale_pid",
        verificationsPerformed,
        reason: pollCheck.reason,
        durationMs: Math.max(0, nowFn() - startedAtMs),
      };
    }
  }

  // Phase 2: Second 4-tuple verification BEFORE SIGKILL.
  verificationsPerformed += 1;
  const secondCheck = await verifyProcessIdentity(record, ops);
  if (secondCheck.status === "already_exited") {
    return {
      status: "stopped",
      signal: "SIGTERM",
      verificationsPerformed,
      durationMs: Math.max(0, nowFn() - startedAtMs),
    };
  }
  if (secondCheck.status === "pid_reused" || secondCheck.status === "unsafe_target") {
    return {
      status: "skipped_stale_pid",
      verificationsPerformed,
      reason: secondCheck.reason,
      durationMs: Math.max(0, nowFn() - startedAtMs),
    };
  }

  try {
    killFn(-secondCheck.targetPgid, "SIGKILL");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ESRCH") {
      return {
        status: "stopped",
        signal: "SIGTERM",
        verificationsPerformed,
        durationMs: Math.max(0, nowFn() - startedAtMs),
      };
    }
    return {
      status: "skipped_stale_pid",
      verificationsPerformed,
      reason: `Failed to deliver SIGKILL to -${secondCheck.targetPgid}: ${error instanceof Error ? error.message : String(error)}`,
      durationMs: Math.max(0, nowFn() - startedAtMs),
    };
  }

  // Brief settle wait after SIGKILL so listening sockets and child processes finish reaping.
  const killDeadline = nowFn() + killWaitMs;
  while (nowFn() < killDeadline) {
    await sleepFn(Math.min(50, Math.max(1, killDeadline - nowFn())));
    const afterKill = await verifyProcessIdentity(record, ops);
    if (afterKill.status === "already_exited") {
      break;
    }
  }

  return {
    status: "killed",
    signal: "SIGKILL",
    verificationsPerformed,
    durationMs: Math.max(0, nowFn() - startedAtMs),
  };
}
