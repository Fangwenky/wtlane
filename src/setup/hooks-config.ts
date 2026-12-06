import path from "node:path";
import { CliError } from "../cli/output.js";
import { resolvePathInsideRootOrFuture } from "../config/env-renderer.js";
import { writeFileAtomic } from "../utils/atomic-file.js";
import type { StatePathOptions } from "../utils/xdg.js";
import { createConfigBackup } from "./backup.js";
import { buildHookFastPathCommand, isManagedWtlaneHookCommand } from "./hook-fastpath-sh.js";
import { isPlainObject, type JsonRecord, readJsonObjectFile } from "./json-merge.js";

export const CLAUDE_SESSION_START_CMD = "wtlane hook claude-session-start" as const;
export const CLAUDE_PRE_TOOL_CMD = "wtlane hook claude-pre-tool" as const;
export const CLAUDE_WORKTREE_CREATE_CMD = "wtlane hook claude-worktree-create" as const;
export const CLAUDE_WORKTREE_REMOVE_CMD = "wtlane hook claude-worktree-remove" as const;
export const CURSOR_BEFORE_SHELL_CMD = "wtlane hook cursor-before-shell" as const;
export const CODEX_PRE_TOOL_CMD = "wtlane hook codex-pre-tool" as const;
export const GEMINI_BEFORE_TOOL_CMD = "wtlane hook gemini-before-tool" as const;
export const ANTIGRAVITY_PRE_TOOL_CMD = "wtlane hook antigravity-pre-tool" as const;
export const CODEX_HOOKS_TRUST_HINT = "Run /hooks in Codex CLI to trust wtlane" as const;

export const CLAUDE_HOOKS_MANUAL_SNIPPET = JSON.stringify(
  {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: CLAUDE_SESSION_START_CMD,
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: CLAUDE_PRE_TOOL_CMD,
            },
          ],
        },
      ],
    },
  },
  null,
  2,
);

export const CURSOR_HOOKS_MANUAL_SNIPPET = JSON.stringify(
  {
    version: 1,
    hooks: {
      beforeShellExecution: [
        {
          command: CURSOR_BEFORE_SHELL_CMD,
        },
      ],
    },
  },
  null,
  2,
);

export const CODEX_HOOKS_MANUAL_SNIPPET = JSON.stringify(
  {
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: CODEX_PRE_TOOL_CMD,
            },
          ],
        },
      ],
    },
  },
  null,
  2,
);

export const GEMINI_HOOKS_MANUAL_SNIPPET = JSON.stringify(
  {
    hooks: {
      BeforeTool: [
        {
          matcher: "run_shell_command",
          hooks: [
            {
              name: "wtlane",
              type: "command",
              command: GEMINI_BEFORE_TOOL_CMD,
            },
          ],
        },
      ],
    },
  },
  null,
  2,
);

export const ANTIGRAVITY_HOOKS_MANUAL_SNIPPET = JSON.stringify(
  {
    hooks: {
      PreToolUse: [
        {
          name: "wtlane",
          matcher: "run_command|Bash",
          hooks: [
            {
              type: "command",
              command: ANTIGRAVITY_PRE_TOOL_CMD,
            },
          ],
        },
      ],
    },
  },
  null,
  2,
);

export interface HooksConfigMutationResult {
  readonly status: "installed" | "updated" | "unchanged" | "skipped" | "removed" | "planned";
  readonly backupPath?: string;
  readonly events: readonly string[];
  readonly message: string;
  readonly manualSnippet?: string;
}

function resolveHookCommandForEvent(
  event: string,
  fallbackCommand: string,
  wrapperPath?: string,
): string {
  return wrapperPath ? buildHookFastPathCommand(wrapperPath, event) : fallbackCommand;
}

function hasClaudeCommandEntry(entries: unknown[], command: string, matcher?: string): boolean {
  for (const item of entries) {
    if (!isPlainObject(item)) {
      continue;
    }
    if (matcher !== undefined && item.matcher !== matcher) {
      continue;
    }
    const innerHooks = item.hooks;
    if (!Array.isArray(innerHooks)) {
      continue;
    }
    for (const h of innerHooks) {
      if (isPlainObject(h) && h.type === "command" && h.command === command) {
        return true;
      }
    }
  }
  return false;
}

function hasManagedClaudeEventEntry(entries: unknown[], event: string, matcher?: string): boolean {
  for (const item of entries) {
    if (!isPlainObject(item)) {
      continue;
    }
    if (matcher !== undefined && item.matcher !== matcher) {
      continue;
    }
    const innerHooks = item.hooks;
    if (!Array.isArray(innerHooks)) {
      continue;
    }
    for (const h of innerHooks) {
      if (
        isPlainObject(h) &&
        h.type === "command" &&
        isManagedWtlaneHookCommand(h.command, event)
      ) {
        return true;
      }
    }
  }
  return false;
}

function removeClaudeCommandFromEventArray(
  entries: unknown[],
  matchFn: (command: unknown) => boolean,
): { next: unknown[]; removed: boolean } {
  let removed = false;
  const next: unknown[] = [];

  for (const item of entries) {
    if (!isPlainObject(item) || !Array.isArray(item.hooks)) {
      next.push(item);
      continue;
    }

    const filteredInner = item.hooks.filter((h) => {
      if (isPlainObject(h) && h.type === "command" && matchFn(h.command)) {
        removed = true;
        return false;
      }
      return true;
    });

    if (filteredInner.length > 0) {
      next.push({ ...item, hooks: filteredInner });
    } else if (item.hooks.length === 0) {
      // Preserve an originally empty group untouched.
      next.push(item);
    }
    // If all inner hooks were wtlane hooks we just removed, drop the now-empty wrapper group.
  }

  return { next, removed };
}

function upgradeManagedClaudeEventEntries(
  entries: unknown[],
  event: string,
  targetCommand: string,
  matcher?: string,
): { next: unknown[]; replaced: boolean } {
  let replaced = false;
  const next: unknown[] = [];

  for (const item of entries) {
    if (
      !isPlainObject(item) ||
      !Array.isArray(item.hooks) ||
      (matcher !== undefined && item.matcher !== matcher)
    ) {
      next.push(item);
      continue;
    }

    let itemChanged = false;
    const nextInner = item.hooks.map((h) => {
      if (
        isPlainObject(h) &&
        h.type === "command" &&
        isManagedWtlaneHookCommand(h.command, event) &&
        h.command !== targetCommand
      ) {
        itemChanged = true;
        replaced = true;
        return { ...h, command: targetCommand };
      }
      return h;
    });

    next.push(itemChanged ? { ...item, hooks: nextInner } : item);
  }

  return { next, replaced };
}

export async function inspectClaudeHooksInstalled(settingsPath: string): Promise<boolean> {
  const existing = await readJsonObjectFile(settingsPath);
  if (existing.kind !== "ok") {
    return false;
  }
  const hooksObj = existing.data.hooks;
  if (!isPlainObject(hooksObj)) {
    return false;
  }
  const sessionStart = Array.isArray(hooksObj.SessionStart) ? hooksObj.SessionStart : [];
  const preToolUse = Array.isArray(hooksObj.PreToolUse) ? hooksObj.PreToolUse : [];
  return (
    hasManagedClaudeEventEntry(sessionStart, "claude-session-start") ||
    hasManagedClaudeEventEntry(preToolUse, "claude-pre-tool", "Bash")
  );
}

/**
 * Safely merges Claude Code `SessionStart` and `PreToolUse` (matcher "Bash")
 * hooks into `~/.claude/settings.json`. Preserves all existing settings and
 * hooks. Strictly NEVER registers `WorktreeCreate`.
 */
export async function installClaudeHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
  readonly wrapperPath?: string;
}): Promise<HooksConfigMutationResult> {
  const sessionCmd = resolveHookCommandForEvent(
    "claude-session-start",
    CLAUDE_SESSION_START_CMD,
    options.wrapperPath,
  );
  const preToolCmd = resolveHookCommandForEvent(
    "claude-pre-tool",
    CLAUDE_PRE_TOOL_CMD,
    options.wrapperPath,
  );

  const existing = await readJsonObjectFile(options.filePath);
  if (existing.kind === "invalid") {
    return {
      status: "skipped",
      events: [],
      message: `Skipped Claude hooks in ${options.filePath}: ${existing.reason}. Refusing to overwrite.`,
      manualSnippet: CLAUDE_HOOKS_MANUAL_SNIPPET,
    };
  }

  const existed = existing.kind === "ok";
  const fileMode = existing.kind === "ok" ? existing.mode : 0o644;
  const root: JsonRecord = existing.kind === "ok" ? { ...existing.data } : {};

  const rawHooks = root.hooks;
  if (rawHooks !== undefined && !isPlainObject(rawHooks)) {
    return {
      status: "skipped",
      events: [],
      message: `Skipped Claude hooks in ${options.filePath}: "hooks" is not a JSON object.`,
      manualSnippet: CLAUDE_HOOKS_MANUAL_SNIPPET,
    };
  }

  const hooksObj: JsonRecord = rawHooks ? { ...rawHooks } : {};
  const rawSessionStart = hooksObj.SessionStart;
  const rawPreToolUse = hooksObj.PreToolUse;

  if (
    (rawSessionStart !== undefined && !Array.isArray(rawSessionStart)) ||
    (rawPreToolUse !== undefined && !Array.isArray(rawPreToolUse))
  ) {
    return {
      status: "skipped",
      events: [],
      message: `Skipped Claude hooks in ${options.filePath}: "hooks.SessionStart" or "hooks.PreToolUse" is not an array.`,
      manualSnippet: CLAUDE_HOOKS_MANUAL_SNIPPET,
    };
  }

  let sessionStart = rawSessionStart ? [...rawSessionStart] : [];
  let preToolUse = rawPreToolUse ? [...rawPreToolUse] : [];

  const hasExactSession = hasClaudeCommandEntry(sessionStart, sessionCmd);
  const hasExactPreTool = hasClaudeCommandEntry(preToolUse, preToolCmd, "Bash");

  if (hasExactSession && hasExactPreTool) {
    return {
      status: "unchanged",
      events: ["SessionStart", "PreToolUse"],
      message: `Claude Code hooks already configured in ${options.filePath}`,
    };
  }

  const hadAnyManaged =
    hasManagedClaudeEventEntry(sessionStart, "claude-session-start") ||
    hasManagedClaudeEventEntry(preToolUse, "claude-pre-tool", "Bash");

  if (options.dryRun) {
    return {
      status: "planned",
      events: ["SessionStart", "PreToolUse"],
      message: existed
        ? `Would back up and register SessionStart + PreToolUse(Bash) hooks in ${options.filePath}`
        : `Would create ${options.filePath} with SessionStart + PreToolUse(Bash) hooks`,
    };
  }

  let backupPath: string | undefined;
  if (existed) {
    backupPath = await createConfigBackup(options.filePath, options.stateOpts);
  }

  if (!hasExactSession) {
    const upgraded = upgradeManagedClaudeEventEntries(
      sessionStart,
      "claude-session-start",
      sessionCmd,
    );
    sessionStart = upgraded.next;
    if (!upgraded.replaced) {
      sessionStart.push({
        hooks: [
          {
            type: "command",
            command: sessionCmd,
          },
        ],
      });
    }
  }
  if (!hasExactPreTool) {
    const upgraded = upgradeManagedClaudeEventEntries(
      preToolUse,
      "claude-pre-tool",
      preToolCmd,
      "Bash",
    );
    preToolUse = upgraded.next;
    if (!upgraded.replaced) {
      preToolUse.push({
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: preToolCmd,
          },
        ],
      });
    }
  }

  hooksObj.SessionStart = sessionStart;
  hooksObj.PreToolUse = preToolUse;
  root.hooks = hooksObj;

  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: fileMode,
  });

  return {
    status: hadAnyManaged ? "updated" : "installed",
    backupPath,
    events: ["SessionStart", "PreToolUse"],
    message: `Registered Claude Code SessionStart + PreToolUse(Bash) hooks in ${options.filePath}`,
  };
}

export async function uninstallClaudeHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}): Promise<HooksConfigMutationResult> {
  const existing = await readJsonObjectFile(options.filePath);
  if (existing.kind === "missing") {
    return {
      status: "unchanged",
      events: [],
      message: `${options.filePath} does not exist (no Claude hooks to remove)`,
    };
  }
  if (existing.kind === "invalid") {
    return {
      status: "skipped",
      events: [],
      message: `Skipped Claude hooks uninstall in ${options.filePath}: ${existing.reason}`,
    };
  }

  const rawHooks = existing.data.hooks;
  if (!isPlainObject(rawHooks)) {
    return {
      status: "unchanged",
      events: [],
      message: `No wtlane Claude hooks found in ${options.filePath}`,
    };
  }

  const hooksObj: JsonRecord = { ...rawHooks };
  let changed = false;
  const removedEvents: string[] = [];

  if (Array.isArray(hooksObj.SessionStart)) {
    const res = removeClaudeCommandFromEventArray(hooksObj.SessionStart, (cmd) =>
      isManagedWtlaneHookCommand(cmd, "claude-session-start"),
    );
    if (res.removed) {
      changed = true;
      removedEvents.push("SessionStart");
      if (res.next.length > 0) {
        hooksObj.SessionStart = res.next;
      } else {
        delete hooksObj.SessionStart;
      }
    }
  }

  if (Array.isArray(hooksObj.PreToolUse)) {
    const res = removeClaudeCommandFromEventArray(hooksObj.PreToolUse, (cmd) =>
      isManagedWtlaneHookCommand(cmd, "claude-pre-tool"),
    );
    if (res.removed) {
      changed = true;
      removedEvents.push("PreToolUse");
      if (res.next.length > 0) {
        hooksObj.PreToolUse = res.next;
      } else {
        delete hooksObj.PreToolUse;
      }
    }
  }

  if (!changed) {
    return {
      status: "unchanged",
      events: [],
      message: `No wtlane Claude hooks found in ${options.filePath}`,
    };
  }

  if (options.dryRun) {
    return {
      status: "planned",
      events: removedEvents,
      message: `Would back up and remove wtlane hooks (${removedEvents.join(", ")}) from ${options.filePath}`,
    };
  }

  const backupPath = await createConfigBackup(options.filePath, options.stateOpts);
  const root: JsonRecord = { ...existing.data, hooks: hooksObj };
  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: existing.mode,
  });

  return {
    status: "removed",
    backupPath,
    events: removedEvents,
    message: `Removed wtlane hooks (${removedEvents.join(", ")}) from ${options.filePath}`,
  };
}

function hasCursorCommandEntry(entries: unknown[], command: string): boolean {
  return entries.some((item) => isPlainObject(item) && item.command === command);
}

function hasManagedCursorEntry(entries: unknown[]): boolean {
  return entries.some(
    (item) =>
      isPlainObject(item) && isManagedWtlaneHookCommand(item.command, "cursor-before-shell"),
  );
}

export async function inspectCursorHooksInstalled(hooksPath: string): Promise<boolean> {
  const existing = await readJsonObjectFile(hooksPath);
  if (existing.kind !== "ok") {
    return false;
  }
  const hooksObj = existing.data.hooks;
  if (!isPlainObject(hooksObj)) {
    return false;
  }
  const beforeShell = Array.isArray(hooksObj.beforeShellExecution)
    ? hooksObj.beforeShellExecution
    : [];
  return hasManagedCursorEntry(beforeShell);
}

export async function installCursorHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
  readonly wrapperPath?: string;
}): Promise<HooksConfigMutationResult> {
  const targetCommand = resolveHookCommandForEvent(
    "cursor-before-shell",
    CURSOR_BEFORE_SHELL_CMD,
    options.wrapperPath,
  );
  const existing = await readJsonObjectFile(options.filePath);
  if (existing.kind === "invalid") {
    return {
      status: "skipped",
      events: [],
      message: `Skipped Cursor hooks in ${options.filePath}: ${existing.reason}. Refusing to overwrite.`,
      manualSnippet: CURSOR_HOOKS_MANUAL_SNIPPET,
    };
  }

  const existed = existing.kind === "ok";
  const fileMode = existing.kind === "ok" ? existing.mode : 0o644;
  const root: JsonRecord = existing.kind === "ok" ? { ...existing.data } : { version: 1 };

  const rawHooks = root.hooks;
  if (rawHooks !== undefined && !isPlainObject(rawHooks)) {
    return {
      status: "skipped",
      events: [],
      message: `Skipped Cursor hooks in ${options.filePath}: "hooks" is not a JSON object.`,
      manualSnippet: CURSOR_HOOKS_MANUAL_SNIPPET,
    };
  }

  const hooksObj: JsonRecord = rawHooks ? { ...rawHooks } : {};
  const rawBeforeShell = hooksObj.beforeShellExecution;
  if (rawBeforeShell !== undefined && !Array.isArray(rawBeforeShell)) {
    return {
      status: "skipped",
      events: [],
      message: `Skipped Cursor hooks in ${options.filePath}: "hooks.beforeShellExecution" is not an array.`,
      manualSnippet: CURSOR_HOOKS_MANUAL_SNIPPET,
    };
  }

  const beforeShell = rawBeforeShell ? [...rawBeforeShell] : [];
  if (hasCursorCommandEntry(beforeShell, targetCommand)) {
    return {
      status: "unchanged",
      events: ["beforeShellExecution"],
      message: `Cursor hooks already configured in ${options.filePath}`,
    };
  }

  const hadExistingManaged = hasManagedCursorEntry(beforeShell);

  if (options.dryRun) {
    return {
      status: "planned",
      events: ["beforeShellExecution"],
      message: existed
        ? `Would back up and register beforeShellExecution hook in ${options.filePath}`
        : `Would create ${options.filePath} with beforeShellExecution hook`,
    };
  }

  let backupPath: string | undefined;
  if (existed) {
    backupPath = await createConfigBackup(options.filePath, options.stateOpts);
  }

  if (root.version === undefined) {
    root.version = 1;
  }

  let replaced = false;
  const nextBeforeShell = beforeShell.map((item) => {
    if (isPlainObject(item) && isManagedWtlaneHookCommand(item.command, "cursor-before-shell")) {
      replaced = true;
      return { ...item, command: targetCommand };
    }
    return item;
  });
  if (!replaced) {
    nextBeforeShell.push({ command: targetCommand });
  }
  hooksObj.beforeShellExecution = nextBeforeShell;
  root.hooks = hooksObj;

  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: fileMode,
  });

  return {
    status: hadExistingManaged ? "updated" : "installed",
    backupPath,
    events: ["beforeShellExecution"],
    message: `Registered Cursor beforeShellExecution hook in ${options.filePath}`,
  };
}

export async function uninstallCursorHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}): Promise<HooksConfigMutationResult> {
  const existing = await readJsonObjectFile(options.filePath);
  if (existing.kind === "missing") {
    return {
      status: "unchanged",
      events: [],
      message: `${options.filePath} does not exist (no Cursor hooks to remove)`,
    };
  }
  if (existing.kind === "invalid") {
    return {
      status: "skipped",
      events: [],
      message: `Skipped Cursor hooks uninstall in ${options.filePath}: ${existing.reason}`,
    };
  }

  const rawHooks = existing.data.hooks;
  if (!isPlainObject(rawHooks) || !Array.isArray(rawHooks.beforeShellExecution)) {
    return {
      status: "unchanged",
      events: [],
      message: `No wtlane Cursor hooks found in ${options.filePath}`,
    };
  }

  const remaining = rawHooks.beforeShellExecution.filter(
    (item) =>
      !(isPlainObject(item) && isManagedWtlaneHookCommand(item.command, "cursor-before-shell")),
  );

  if (remaining.length === rawHooks.beforeShellExecution.length) {
    return {
      status: "unchanged",
      events: [],
      message: `No wtlane Cursor hooks found in ${options.filePath}`,
    };
  }

  if (options.dryRun) {
    return {
      status: "planned",
      events: ["beforeShellExecution"],
      message: `Would back up and remove wtlane beforeShellExecution hook from ${options.filePath}`,
    };
  }

  const backupPath = await createConfigBackup(options.filePath, options.stateOpts);
  const hooksObj: JsonRecord = { ...rawHooks };
  if (remaining.length > 0) {
    hooksObj.beforeShellExecution = remaining;
  } else {
    delete hooksObj.beforeShellExecution;
  }
  const root: JsonRecord = { ...existing.data, hooks: hooksObj };

  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: existing.mode,
  });

  return {
    status: "removed",
    backupPath,
    events: ["beforeShellExecution"],
    message: `Removed wtlane beforeShellExecution hook from ${options.filePath}`,
  };
}

interface SingleEventHookSpec {
  readonly label: string;
  readonly eventName: string;
  readonly hookEvent: string;
  readonly command: string;
  readonly matcher: string;
  readonly entryName?: string;
  readonly innerName?: string;
  readonly manualSnippet: string;
  readonly postInstallHint?: string;
}

async function inspectSingleEventHooksInstalled(
  filePath: string,
  eventName: string,
  hookEvent: string,
): Promise<boolean> {
  const existing = await readJsonObjectFile(filePath);
  if (existing.kind !== "ok") {
    return false;
  }
  const hooksObj = existing.data.hooks;
  if (!isPlainObject(hooksObj)) {
    return false;
  }
  const eventArray = Array.isArray(hooksObj[eventName]) ? hooksObj[eventName] : [];
  return hasManagedClaudeEventEntry(eventArray, hookEvent);
}

async function installSingleEventHooks(
  spec: SingleEventHookSpec,
  options: {
    readonly filePath: string;
    readonly dryRun: boolean;
    readonly stateOpts: StatePathOptions;
    readonly wrapperPath?: string;
  },
): Promise<HooksConfigMutationResult> {
  const targetCommand = resolveHookCommandForEvent(
    spec.hookEvent,
    spec.command,
    options.wrapperPath,
  );
  const existing = await readJsonObjectFile(options.filePath);
  if (existing.kind === "invalid") {
    return {
      status: "skipped",
      events: [],
      message: `Skipped ${spec.label} hooks in ${options.filePath}: ${existing.reason}. Refusing to overwrite.`,
      manualSnippet: spec.manualSnippet,
    };
  }

  const existed = existing.kind === "ok";
  const fileMode = existing.kind === "ok" ? existing.mode : 0o644;
  const root: JsonRecord = existing.kind === "ok" ? { ...existing.data } : {};

  const rawHooks = root.hooks;
  if (rawHooks !== undefined && !isPlainObject(rawHooks)) {
    return {
      status: "skipped",
      events: [],
      message: `Skipped ${spec.label} hooks in ${options.filePath}: "hooks" is not a JSON object.`,
      manualSnippet: spec.manualSnippet,
    };
  }

  const hooksObj: JsonRecord = rawHooks ? { ...rawHooks } : {};
  const rawEventEntries = hooksObj[spec.eventName];
  if (rawEventEntries !== undefined && !Array.isArray(rawEventEntries)) {
    return {
      status: "skipped",
      events: [],
      message: `Skipped ${spec.label} hooks in ${options.filePath}: "hooks.${spec.eventName}" is not an array.`,
      manualSnippet: spec.manualSnippet,
    };
  }

  let eventEntries = rawEventEntries ? [...rawEventEntries] : [];
  if (hasClaudeCommandEntry(eventEntries, targetCommand)) {
    return {
      status: "unchanged",
      events: [spec.eventName],
      message: `${spec.label} hooks already configured in ${options.filePath}`,
    };
  }

  const hadExistingManaged = hasManagedClaudeEventEntry(eventEntries, spec.hookEvent);
  const hintSuffix = spec.postInstallHint ? ` (${spec.postInstallHint})` : "";

  if (options.dryRun) {
    return {
      status: "planned",
      events: [spec.eventName],
      message: existed
        ? `Would back up and register ${spec.eventName} hook in ${options.filePath}${hintSuffix}`
        : `Would create ${options.filePath} with ${spec.eventName} hook${hintSuffix}`,
    };
  }

  let backupPath: string | undefined;
  if (existed) {
    backupPath = await createConfigBackup(options.filePath, options.stateOpts);
  }

  const upgraded = upgradeManagedClaudeEventEntries(eventEntries, spec.hookEvent, targetCommand);
  eventEntries = upgraded.next;
  if (!upgraded.replaced) {
    const innerHook: JsonRecord = {
      ...(spec.innerName ? { name: spec.innerName } : {}),
      type: "command",
      command: targetCommand,
    };
    eventEntries.push({
      ...(spec.entryName ? { name: spec.entryName } : {}),
      matcher: spec.matcher,
      hooks: [innerHook],
    });
  }

  hooksObj[spec.eventName] = eventEntries;
  root.hooks = hooksObj;

  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: fileMode,
  });

  return {
    status: hadExistingManaged ? "updated" : "installed",
    backupPath,
    events: [spec.eventName],
    message: `Registered ${spec.label} ${spec.eventName} hook in ${options.filePath}${hintSuffix}`,
  };
}

async function uninstallSingleEventHooks(
  spec: Pick<SingleEventHookSpec, "label" | "eventName" | "hookEvent">,
  options: {
    readonly filePath: string;
    readonly dryRun: boolean;
    readonly stateOpts: StatePathOptions;
  },
): Promise<HooksConfigMutationResult> {
  const existing = await readJsonObjectFile(options.filePath);
  if (existing.kind === "missing") {
    return {
      status: "unchanged",
      events: [],
      message: `${options.filePath} does not exist (no ${spec.label} hooks to remove)`,
    };
  }
  if (existing.kind === "invalid") {
    return {
      status: "skipped",
      events: [],
      message: `Skipped ${spec.label} hooks uninstall in ${options.filePath}: ${existing.reason}`,
    };
  }

  const rawHooks = existing.data.hooks;
  if (!isPlainObject(rawHooks) || !Array.isArray(rawHooks[spec.eventName])) {
    return {
      status: "unchanged",
      events: [],
      message: `No wtlane ${spec.label} hooks found in ${options.filePath}`,
    };
  }

  const res = removeClaudeCommandFromEventArray(rawHooks[spec.eventName] as unknown[], (cmd) =>
    isManagedWtlaneHookCommand(cmd, spec.hookEvent),
  );
  if (!res.removed) {
    return {
      status: "unchanged",
      events: [],
      message: `No wtlane ${spec.label} hooks found in ${options.filePath}`,
    };
  }

  if (options.dryRun) {
    return {
      status: "planned",
      events: [spec.eventName],
      message: `Would back up and remove wtlane ${spec.eventName} hook from ${options.filePath}`,
    };
  }

  const backupPath = await createConfigBackup(options.filePath, options.stateOpts);
  const hooksObj: JsonRecord = { ...rawHooks };
  if (res.next.length > 0) {
    hooksObj[spec.eventName] = res.next;
  } else {
    delete hooksObj[spec.eventName];
  }
  const root: JsonRecord = { ...existing.data, hooks: hooksObj };

  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: existing.mode,
  });

  return {
    status: "removed",
    backupPath,
    events: [spec.eventName],
    message: `Removed wtlane ${spec.eventName} hook from ${options.filePath}`,
  };
}

const CODEX_HOOK_SPEC: SingleEventHookSpec = {
  label: "Codex CLI",
  eventName: "PreToolUse",
  hookEvent: "codex-pre-tool",
  command: CODEX_PRE_TOOL_CMD,
  matcher: "Bash",
  manualSnippet: CODEX_HOOKS_MANUAL_SNIPPET,
  postInstallHint: CODEX_HOOKS_TRUST_HINT,
};

const GEMINI_HOOK_SPEC: SingleEventHookSpec = {
  label: "Gemini CLI",
  eventName: "BeforeTool",
  hookEvent: "gemini-before-tool",
  command: GEMINI_BEFORE_TOOL_CMD,
  matcher: "run_shell_command",
  innerName: "wtlane",
  manualSnippet: GEMINI_HOOKS_MANUAL_SNIPPET,
};

const ANTIGRAVITY_HOOK_SPEC: SingleEventHookSpec = {
  label: "Antigravity",
  eventName: "PreToolUse",
  hookEvent: "antigravity-pre-tool",
  command: ANTIGRAVITY_PRE_TOOL_CMD,
  matcher: "run_command|Bash",
  entryName: "wtlane",
  manualSnippet: ANTIGRAVITY_HOOKS_MANUAL_SNIPPET,
};

export async function inspectCodexHooksInstalled(hooksPath: string): Promise<boolean> {
  return inspectSingleEventHooksInstalled(hooksPath, "PreToolUse", "codex-pre-tool");
}

export async function installCodexHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
  readonly wrapperPath?: string;
}): Promise<HooksConfigMutationResult> {
  return installSingleEventHooks(CODEX_HOOK_SPEC, options);
}

export async function uninstallCodexHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}): Promise<HooksConfigMutationResult> {
  return uninstallSingleEventHooks(CODEX_HOOK_SPEC, options);
}

export async function inspectGeminiHooksInstalled(settingsPath: string): Promise<boolean> {
  return inspectSingleEventHooksInstalled(settingsPath, "BeforeTool", "gemini-before-tool");
}

export async function installGeminiHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
  readonly wrapperPath?: string;
}): Promise<HooksConfigMutationResult> {
  return installSingleEventHooks(GEMINI_HOOK_SPEC, options);
}

export async function uninstallGeminiHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}): Promise<HooksConfigMutationResult> {
  return uninstallSingleEventHooks(GEMINI_HOOK_SPEC, options);
}

export async function inspectAntigravityHooksInstalled(hooksPath: string): Promise<boolean> {
  return inspectSingleEventHooksInstalled(hooksPath, "PreToolUse", "antigravity-pre-tool");
}

export async function installAntigravityHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
  readonly wrapperPath?: string;
}): Promise<HooksConfigMutationResult> {
  return installSingleEventHooks(ANTIGRAVITY_HOOK_SPEC, options);
}

export async function uninstallAntigravityHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}): Promise<HooksConfigMutationResult> {
  return uninstallSingleEventHooks(ANTIGRAVITY_HOOK_SPEC, options);
}

export interface ClaudeLocalWorktreeHooksOptions {
  readonly projectRoot: string;
  readonly dryRun?: boolean;
}

export interface ClaudeLocalWorktreeHooksResult {
  readonly status: "created" | "updated" | "unchanged" | "planned";
  readonly filePath: string;
  readonly events: readonly ["WorktreeCreate", "WorktreeRemove"];
  readonly message: string;
}

/**
 * Non-destructively creates or merges project-level `.claude/settings.local.json`
 * with opt-in `WorktreeCreate` and `WorktreeRemove` hooks.
 * Strictly NEVER writes to global `~/.claude/settings.json` and strictly refuses
 * to overwrite malformed JSON files.
 */
export async function mergeClaudeLocalWorktreeHooks(
  options: ClaudeLocalWorktreeHooksOptions,
): Promise<ClaudeLocalWorktreeHooksResult> {
  const projectRoot = path.resolve(options.projectRoot);
  let filePath: string;
  try {
    filePath = await resolvePathInsideRootOrFuture(
      projectRoot,
      path.join(".claude", "settings.local.json"),
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CliError(
      "INVALID_CONFIG",
      `Refusing to write Claude local worktree hooks outside project root "${projectRoot}": ${msg}`,
    );
  }
  const dryRun = Boolean(options.dryRun);

  const existing = await readJsonObjectFile(filePath);
  if (existing.kind === "invalid") {
    throw new CliError(
      "INVALID_CONFIG",
      `Refusing to overwrite invalid JSON in ${filePath}: ${existing.reason}`,
    );
  }

  const existed = existing.kind === "ok";
  const fileMode = existing.kind === "ok" ? existing.mode : 0o644;
  const root: JsonRecord = existing.kind === "ok" ? { ...existing.data } : {};

  const rawHooks = root.hooks;
  if (rawHooks !== undefined && !isPlainObject(rawHooks)) {
    throw new CliError(
      "INVALID_CONFIG",
      `Refusing to overwrite ${filePath}: "hooks" must be a JSON object.`,
    );
  }

  const hooksObj: JsonRecord = rawHooks ? { ...rawHooks } : {};
  const rawCreate = hooksObj.WorktreeCreate;
  const rawRemove = hooksObj.WorktreeRemove;
  if (
    (rawCreate !== undefined && !Array.isArray(rawCreate)) ||
    (rawRemove !== undefined && !Array.isArray(rawRemove))
  ) {
    throw new CliError(
      "INVALID_CONFIG",
      `Refusing to overwrite ${filePath}: "hooks.WorktreeCreate" and "hooks.WorktreeRemove" must be arrays.`,
    );
  }

  const createEntries = rawCreate ? [...rawCreate] : [];
  const removeEntries = rawRemove ? [...rawRemove] : [];

  const hasCreate = hasClaudeCommandEntry(createEntries, CLAUDE_WORKTREE_CREATE_CMD);
  const hasRemove = hasClaudeCommandEntry(removeEntries, CLAUDE_WORKTREE_REMOVE_CMD);

  if (hasCreate && hasRemove) {
    return {
      status: "unchanged",
      filePath,
      events: ["WorktreeCreate", "WorktreeRemove"],
      message: `${filePath} already configures WorktreeCreate and WorktreeRemove hooks`,
    };
  }

  if (dryRun) {
    return {
      status: "planned",
      filePath,
      events: ["WorktreeCreate", "WorktreeRemove"],
      message: existed
        ? `Would merge WorktreeCreate + WorktreeRemove hooks into ${filePath}`
        : `Would create ${filePath} with WorktreeCreate + WorktreeRemove hooks`,
    };
  }

  if (!hasCreate) {
    createEntries.push({
      hooks: [{ type: "command", command: CLAUDE_WORKTREE_CREATE_CMD }],
    });
  }
  if (!hasRemove) {
    removeEntries.push({
      hooks: [{ type: "command", command: CLAUDE_WORKTREE_REMOVE_CMD }],
    });
  }

  hooksObj.WorktreeCreate = createEntries;
  hooksObj.WorktreeRemove = removeEntries;
  root.hooks = hooksObj;

  await writeFileAtomic(filePath, `${JSON.stringify(root, null, 2)}\n`, { mode: fileMode });

  return {
    status: existed ? "updated" : "created",
    filePath,
    events: ["WorktreeCreate", "WorktreeRemove"],
    message: existed
      ? `Updated ${filePath} with Claude Code WorktreeCreate + WorktreeRemove hooks`
      : `Created ${filePath} with Claude Code WorktreeCreate + WorktreeRemove hooks`,
  };
}
