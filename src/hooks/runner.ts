import type { HookMode } from "../config/constants.js";
import { loadGlobalConfig } from "../config/global-schema.js";
import { resolveGlobalConfigPath } from "../utils/xdg.js";
import { detectLinkedWorktreeFast } from "./detect.js";
import { matchRiskyUnwrappedCommand } from "./matcher.js";

export const HOOK_EVENTS = [
  "claude-session-start",
  "claude-pre-tool",
  "cursor-before-shell",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface RunHookOptions {
  readonly event: HookEvent;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly configDir?: string;
  /** Optional raw stdin text (used in unit tests; falls back to reading process.stdin). */
  readonly stdin?: string;
}

export interface RunHookResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const PASS_THROUGH: RunHookResult = {
  exitCode: 0,
  stdout: "",
  stderr: "",
};

export function isHookBypassedByEnv(env: NodeJS.ProcessEnv): boolean {
  const disable = env.WTLANE_HOOK_DISABLE?.trim().toLowerCase();
  const bypass = env.WTLANE_BYPASS_HOOK?.trim().toLowerCase();
  return disable === "1" || disable === "true" || bypass === "1" || bypass === "true";
}

async function readProcessStdinSafe(timeoutMs = 1500): Promise<string> {
  if (process.stdin.isTTY) {
    return "";
  }

  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = (value: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("error", onError);
      resolve(value);
    };

    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    };
    const onEnd = (): void => {
      finish(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (): void => {
      finish("");
    };

    const timer = setTimeout(() => {
      finish(Buffer.concat(chunks).toString("utf8"));
    }, timeoutMs);

    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
  });
}

async function resolveHookModeSafe(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly configDir?: string;
}): Promise<HookMode> {
  try {
    const configPath = resolveGlobalConfigPath({
      env: options.env,
      homeDir: options.homeDir,
      configDir: options.configDir,
    });
    const loaded = await loadGlobalConfig(configPath);
    return loaded.config.hooks.mode;
  } catch {
    // Fail-open to non-blocking advise mode on any config parse/read issue.
    return "advise";
  }
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function extractCommandFromPayload(
  event: "claude-pre-tool" | "cursor-before-shell",
  payload: Record<string, unknown>,
): string | null {
  if (event === "claude-pre-tool") {
    if (typeof payload.tool_name === "string" && payload.tool_name !== "Bash") {
      return null;
    }
    const toolInput = payload.tool_input;
    if (
      typeof toolInput === "object" &&
      toolInput !== null &&
      !Array.isArray(toolInput) &&
      typeof (toolInput as Record<string, unknown>).command === "string"
    ) {
      return (toolInput as Record<string, unknown>).command as string;
    }
    if (typeof payload.command === "string") {
      return payload.command;
    }
    return null;
  }

  // cursor-before-shell
  if (typeof payload.command === "string") {
    return payload.command;
  }
  const toolInput = payload.tool_input;
  if (
    typeof toolInput === "object" &&
    toolInput !== null &&
    !Array.isArray(toolInput) &&
    typeof (toolInput as Record<string, unknown>).command === "string"
  ) {
    return (toolInput as Record<string, unknown>).command as string;
  }
  return null;
}

/**
 * Executes a deterministic, fail-open wtlane agent hook:
 * 1. Immediate pass-through when `WTLANE_HOOK_DISABLE=1` or `WTLANE_BYPASS_HOOK=1`.
 * 2. `<5ms` fast short-circuit when `cwd` is not inside a linked git worktree
 *    (`.git` must be a regular file; zero `git` subprocesses).
 * 3. `claude-session-start`: emits 2-3 minimal read-only context lines (exit 0).
 * 4. `claude-pre-tool` / `cursor-before-shell`: matches unwrapped dev/migrate/compose
 *    commands and responds according to `[hooks].mode` (`advise` default vs `enforce`).
 * 5. Fail-open on any invalid stdin, JSON error, or unexpected exception.
 */
export async function runHook(options: RunHookOptions): Promise<RunHookResult> {
  try {
    const env = options.env ?? process.env;

    // 1. Escape hatch
    if (isHookBypassedByEnv(env)) {
      return PASS_THROUGH;
    }

    // 2. Ultra-fast linked-worktree check (zero git subprocesses)
    const cwd = options.cwd ?? process.cwd();
    const wtCheck = detectLinkedWorktreeFast(cwd);
    if (!wtCheck.isLinkedWorktree) {
      return PASS_THROUGH;
    }

    // 3. SessionStart read-only context reminder (never blocks)
    if (options.event === "claude-session-start") {
      const lines = [
        `[wtlane] Linked git worktree detected (${wtCheck.worktreeRoot ?? cwd}).`,
        "[wtlane] Check isolated ports and routes first via wtlane_status(cwd) (or `wtlane status --json`) instead of guessing default ports.",
        "[wtlane] Launch dev servers, DB migrations, tests, and Docker Compose via `wtlane exec -- <cmd>`.",
      ];
      return {
        exitCode: 0,
        stdout: `${lines.join("\n")}\n`,
        stderr: "",
      };
    }

    // 4. Pre-tool / Before-shell inspection
    const rawStdin = options.stdin !== undefined ? options.stdin : await readProcessStdinSafe();
    const payload = parseJsonObjectSafe(rawStdin);
    if (!payload) {
      return PASS_THROUGH;
    }

    const command = extractCommandFromPayload(options.event, payload);
    if (!command) {
      return PASS_THROUGH;
    }

    const match = matchRiskyUnwrappedCommand(command);
    if (!match.matched || !match.suggestedCommand) {
      return PASS_THROUGH;
    }

    const mode = await resolveHookModeSafe({
      env,
      homeDir: options.homeDir,
      configDir: options.configDir,
    });

    if (options.event === "claude-pre-tool") {
      if (mode === "enforce") {
        const decision = {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: `[wtlane] ${match.reason ?? "Unwrapped service command in linked worktree"}. Re-run with isolated ports/state: ${match.suggestedCommand} (or set WTLANE_BYPASS_HOOK=1 to bypass).`,
          },
        };
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(decision)}\n`,
          stderr: "",
        };
      }

      const advisory = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          additionalContext: `[wtlane] ${match.reason ?? "Unwrapped service command in linked worktree"} (advise mode). Recommended command: ${match.suggestedCommand}`,
        },
      };
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(advisory)}\n`,
        stderr: "",
      };
    }

    // cursor-before-shell
    if (mode === "enforce") {
      const decision = {
        permission: "deny",
        user_message: `[wtlane] Blocked unwrapped command in linked worktree. Run instead: ${match.suggestedCommand}`,
        agent_message: `[wtlane] ${match.reason ?? "Unwrapped service command in linked worktree"} (enforce mode). Re-run with isolated ports/state: ${match.suggestedCommand} (or set WTLANE_BYPASS_HOOK=1 to bypass).`,
      };
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(decision)}\n`,
        stderr: "",
      };
    }

    const advisory = {
      permission: "allow",
      user_message: `[wtlane] Linked worktree detected. Recommended command: ${match.suggestedCommand}`,
      agent_message: `[wtlane] ${match.reason ?? "Unwrapped service command in linked worktree"} (advise mode). Prefer running with isolated ports/state: ${match.suggestedCommand}`,
    };
    return {
      exitCode: 0,
      stdout: `${JSON.stringify(advisory)}\n`,
      stderr: "",
    };
  } catch {
    // Fail-open guarantee: never stall or break an agent session on unexpected errors.
    return PASS_THROUGH;
  }
}
