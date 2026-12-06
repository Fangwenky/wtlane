import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { redactEnvValue, redactTextLine } from "../utils/redact.js";
import {
  assertValidWorkspaceId,
  ensureWorkspaceArtifactDir,
  resolveStateDir,
  resolveWorkspaceArtifactDir,
  resolveWorkspacesArtifactsRoot,
  type StatePathOptions,
  WORKSPACE_AUDIT_LOG_FILENAME,
  XdgPathSecurityError,
} from "../utils/xdg.js";

export type AuditOutcome = "allowed" | "denied" | "error";

export interface WorkspaceAuditEvent {
  readonly ts: string;
  readonly action: string;
  readonly workspace_id: string;
  readonly outcome: AuditOutcome;
  readonly actor: string;
  readonly reason?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface AppendWorkspaceAuditInput {
  readonly ts?: string;
  readonly action: string;
  readonly outcome: AuditOutcome;
  readonly actor?: string;
  readonly reason?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Recursively redacts any string values inside audit records so zero plaintext
 * secrets (passwords, tokens, credential URIs, PEM keys) ever land in `audit.jsonl`.
 */
export function redactAuditValue(value: unknown, keyHint?: string): unknown {
  if (typeof value === "string") {
    const byKey = redactEnvValue(keyHint ?? "VALUE", value).value;
    return redactTextLine(byKey);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactAuditValue(item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactAuditValue(v, k);
    }
    return out;
  }
  return value;
}

async function assertSafeAuditFile(realWsDir: string, auditPath: string): Promise<void> {
  try {
    const st = await lstat(auditPath);
    if (st.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        auditPath,
        `Refusing to access workspace audit log "${auditPath}": path is a symbolic link`,
      );
    }
    if (!st.isFile()) {
      throw new XdgPathSecurityError(
        auditPath,
        `Refusing to access workspace audit log "${auditPath}": path is not a regular file`,
      );
    }
    const realFile = await realpath(auditPath);
    if (
      path.dirname(realFile) !== realWsDir ||
      path.basename(realFile) !== WORKSPACE_AUDIT_LOG_FILENAME
    ) {
      throw new XdgPathSecurityError(
        auditPath,
        `Refusing to access workspace audit log "${auditPath}": resolved path escapes "${realWsDir}"`,
      );
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

function getNoFollowFlag(): number {
  return typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
}

/**
 * Verifies that `$WTLANE_STATE_DIR/workspaces/<workspaceId>/audit.jsonl` (and all
 * ancestor workspace state directories) are safe, non-symlink paths before any
 * destructive or audited operation executes. Throws `XdgPathSecurityError` if compromised.
 */
export async function assertSafeWorkspaceAuditTarget(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<{ readonly realWsDir: string; readonly auditPath: string }> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const realWsDir = await ensureWorkspaceArtifactDir(validWsId, options);
  const auditPath = path.join(realWsDir, WORKSPACE_AUDIT_LOG_FILENAME);
  await assertSafeAuditFile(realWsDir, auditPath);
  return { realWsDir, auditPath };
}

/**
 * Appends a single redacted JSONL audit record to
 * `$WTLANE_STATE_DIR/workspaces/<workspaceId>/audit.jsonl` (strict `0o600` mode,
 * `O_NOFOLLOW` + handle-level `chmod` to prevent symlink/TOCTOU races).
 */
export async function appendWorkspaceAuditEvent(
  workspaceId: string,
  input: AppendWorkspaceAuditInput,
  options: StatePathOptions = {},
): Promise<WorkspaceAuditEvent> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const { auditPath } = await assertSafeWorkspaceAuditTarget(validWsId, options);

  const event: WorkspaceAuditEvent = {
    ts: input.ts ?? new Date().toISOString(),
    action: redactTextLine(input.action),
    workspace_id: validWsId,
    outcome: input.outcome,
    actor: redactTextLine(input.actor ?? "mcp"),
    ...(input.reason !== undefined ? { reason: redactTextLine(input.reason) } : {}),
    ...(input.details !== undefined
      ? { details: redactAuditValue(input.details) as Readonly<Record<string, unknown>> }
      : {}),
  };

  const line = `${JSON.stringify(event)}\n`;
  const openFlags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | getNoFollowFlag();
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(auditPath, openFlags, 0o600);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ELOOP") {
      throw new XdgPathSecurityError(
        auditPath,
        `Refusing to write workspace audit log "${auditPath}": path is a symbolic link`,
      );
    }
    throw error;
  }
  try {
    await handle.chmod(0o600).catch(() => {});
    await handle.writeFile(line, "utf8");
  } finally {
    await handle.close();
  }

  return event;
}

/**
 * Reads all valid JSONL audit entries from
 * `$WTLANE_STATE_DIR/workspaces/<workspaceId>/audit.jsonl`.
 * Returns `[]` if the file or workspace artifact dir does not exist yet.
 */
export async function readWorkspaceAuditEvents(
  workspaceId: string,
  options: StatePathOptions = {},
): Promise<WorkspaceAuditEvent[]> {
  const validWsId = assertValidWorkspaceId(workspaceId);
  const stateDir = resolveStateDir(options);
  const workspacesRoot = resolveWorkspacesArtifactsRoot(options);
  const wsDir = resolveWorkspaceArtifactDir(validWsId, options);

  for (const dirPath of [stateDir, workspacesRoot, wsDir]) {
    try {
      const st = await lstat(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new XdgPathSecurityError(
          dirPath,
          `Refusing to read workspace audit log: "${dirPath}" is a symbolic link or not a directory`,
        );
      }
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  const realWsDir = await realpath(wsDir);
  const auditPath = path.join(realWsDir, WORKSPACE_AUDIT_LOG_FILENAME);
  await assertSafeAuditFile(realWsDir, auditPath);

  let raw: string;
  try {
    const readFlags = fsConstants.O_RDONLY | getNoFollowFlag();
    const handle = await open(auditPath, readFlags);
    try {
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return [];
    }
    if (isErrnoException(error) && error.code === "ELOOP") {
      throw new XdgPathSecurityError(
        auditPath,
        `Refusing to read workspace audit log "${auditPath}": path is a symbolic link`,
      );
    }
    throw error;
  }

  const events: WorkspaceAuditEvent[] = [];
  for (const rawLine of raw.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        isPlainObject(parsed) &&
        typeof parsed.ts === "string" &&
        typeof parsed.action === "string" &&
        typeof parsed.workspace_id === "string" &&
        typeof parsed.outcome === "string" &&
        typeof parsed.actor === "string"
      ) {
        events.push(parsed as unknown as WorkspaceAuditEvent);
      }
    } catch {
      // Skip malformed line without crashing audit reader.
    }
  }

  return events;
}
