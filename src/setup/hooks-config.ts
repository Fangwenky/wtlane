import { writeFileAtomic } from "../utils/atomic-file.js";
import type { StatePathOptions } from "../utils/xdg.js";
import { createConfigBackup } from "./backup.js";
import { isPlainObject, type JsonRecord, readJsonObjectFile } from "./json-merge.js";

export const CLAUDE_SESSION_START_CMD = "wtlane hook claude-session-start" as const;
export const CLAUDE_PRE_TOOL_CMD = "wtlane hook claude-pre-tool" as const;
export const CURSOR_BEFORE_SHELL_CMD = "wtlane hook cursor-before-shell" as const;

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

export interface HooksConfigMutationResult {
  readonly status: "installed" | "updated" | "unchanged" | "skipped" | "removed" | "planned";
  readonly backupPath?: string;
  readonly events: readonly string[];
  readonly message: string;
  readonly manualSnippet?: string;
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

function removeClaudeCommandFromEventArray(
  entries: unknown[],
  command: string,
): { next: unknown[]; removed: boolean } {
  let removed = false;
  const next: unknown[] = [];

  for (const item of entries) {
    if (!isPlainObject(item) || !Array.isArray(item.hooks)) {
      next.push(item);
      continue;
    }

    const filteredInner = item.hooks.filter((h) => {
      if (isPlainObject(h) && h.type === "command" && h.command === command) {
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
    hasClaudeCommandEntry(sessionStart, CLAUDE_SESSION_START_CMD) ||
    hasClaudeCommandEntry(preToolUse, CLAUDE_PRE_TOOL_CMD, "Bash")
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
}): Promise<HooksConfigMutationResult> {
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

  const sessionStart = rawSessionStart ? [...rawSessionStart] : [];
  const preToolUse = rawPreToolUse ? [...rawPreToolUse] : [];

  const hasSession = hasClaudeCommandEntry(sessionStart, CLAUDE_SESSION_START_CMD);
  const hasPreTool = hasClaudeCommandEntry(preToolUse, CLAUDE_PRE_TOOL_CMD, "Bash");

  if (hasSession && hasPreTool) {
    return {
      status: "unchanged",
      events: ["SessionStart", "PreToolUse"],
      message: `Claude Code hooks already configured in ${options.filePath}`,
    };
  }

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

  if (!hasSession) {
    sessionStart.push({
      hooks: [
        {
          type: "command",
          command: CLAUDE_SESSION_START_CMD,
        },
      ],
    });
  }
  if (!hasPreTool) {
    preToolUse.push({
      matcher: "Bash",
      hooks: [
        {
          type: "command",
          command: CLAUDE_PRE_TOOL_CMD,
        },
      ],
    });
  }

  hooksObj.SessionStart = sessionStart;
  hooksObj.PreToolUse = preToolUse;
  root.hooks = hooksObj;

  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: fileMode,
  });

  return {
    status: hasSession || hasPreTool ? "updated" : "installed",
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
    const res = removeClaudeCommandFromEventArray(hooksObj.SessionStart, CLAUDE_SESSION_START_CMD);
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
    const res = removeClaudeCommandFromEventArray(hooksObj.PreToolUse, CLAUDE_PRE_TOOL_CMD);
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
  return hasCursorCommandEntry(beforeShell, CURSOR_BEFORE_SHELL_CMD);
}

export async function installCursorHooks(options: {
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly stateOpts: StatePathOptions;
}): Promise<HooksConfigMutationResult> {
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
  if (hasCursorCommandEntry(beforeShell, CURSOR_BEFORE_SHELL_CMD)) {
    return {
      status: "unchanged",
      events: ["beforeShellExecution"],
      message: `Cursor hooks already configured in ${options.filePath}`,
    };
  }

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
  beforeShell.push({ command: CURSOR_BEFORE_SHELL_CMD });
  hooksObj.beforeShellExecution = beforeShell;
  root.hooks = hooksObj;

  await writeFileAtomic(options.filePath, `${JSON.stringify(root, null, 2)}\n`, {
    mode: fileMode,
  });

  return {
    status: "installed",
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
    (item) => !(isPlainObject(item) && item.command === CURSOR_BEFORE_SHELL_CMD),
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
