import { readFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_HOOK_MODE,
  GLOBAL_CONFIG_FILENAME,
  HOOK_MODES,
  type HookMode,
  WTLANE_CONFIG_DIR_ENV,
  WTLANE_NAME,
  XDG_CONFIG_HOME_ENV,
} from "../config/constants.js";
import { detectLinkedWorktreeFast } from "./detect.js";
import { type HookCommandSeverity, matchRiskyUnwrappedCommand } from "./matcher.js";

async function resolveGlobalConfigPathLite(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly configDir?: string;
}): Promise<string> {
  const explicit = options.configDir?.trim();
  if (explicit) {
    return path.join(path.resolve(explicit), GLOBAL_CONFIG_FILENAME);
  }
  const env = options.env ?? process.env;
  const wtlaneConfigDir = env[WTLANE_CONFIG_DIR_ENV]?.trim();
  if (wtlaneConfigDir) {
    return path.join(path.resolve(wtlaneConfigDir), GLOBAL_CONFIG_FILENAME);
  }
  const xdgConfigHome = env[XDG_CONFIG_HOME_ENV]?.trim();
  if (xdgConfigHome) {
    return path.join(path.resolve(xdgConfigHome, WTLANE_NAME), GLOBAL_CONFIG_FILENAME);
  }
  const homeDir =
    options.homeDir ??
    env.HOME?.trim() ??
    env.USERPROFILE?.trim() ??
    (await import("node:os")).default.homedir();
  return path.join(path.resolve(homeDir, ".config", WTLANE_NAME), GLOBAL_CONFIG_FILENAME);
}

export const HOOK_EVENTS = [
  "claude-session-start",
  "claude-pre-tool",
  "cursor-before-shell",
  "codex-pre-tool",
  "gemini-before-tool",
  "antigravity-pre-tool",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];
type ShellInspectionHookEvent = Exclude<HookEvent, "claude-session-start">;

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
      process.stdin.pause();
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

function isValidHookMode(value: string): value is HookMode {
  return (HOOK_MODES as readonly string[]).includes(value);
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseQuotedOrBareTableHeader(rawHeader: string): string | null {
  const inner = rawHeader.slice(1, -1).trim();
  if (inner.length === 0) {
    return null;
  }
  // Support single bare key (`hooks`), dotted bare keys (`a.b`), and quoted headers (`"hooks"`, `'hooks'`)
  const segments: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i] ?? "")) i += 1;
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let seg = "";
      let closed = false;
      while (i < inner.length) {
        const c = inner[i] ?? "";
        if (quote === '"' && c === "\\" && i + 1 < inner.length) {
          seg += inner[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        seg += c;
        i += 1;
      }
      if (!closed) {
        return null;
      }
      segments.push(seg);
    } else {
      const start = i;
      while (i < inner.length && /[A-Za-z0-9_-]/.test(inner[i] ?? "")) i += 1;
      if (i === start) {
        return null;
      }
      segments.push(inner.slice(start, i));
    }
    while (i < inner.length && /\s/.test(inner[i] ?? "")) i += 1;
    if (i < inner.length) {
      if (inner[i] !== ".") {
        return null;
      }
      i += 1;
    }
  }
  return segments.join(".");
}

function updateMultilineBracketDepth(text: string, initialDepth: number): number {
  let depth = initialDepth;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "#") {
        break;
      }
      if (ch === "[" || ch === "{") {
        depth += 1;
      } else if (ch === "]" || ch === "}") {
        depth = Math.max(0, depth - 1);
      }
    }
  }
  return depth;
}

type FastTomlParseResult =
  | { readonly kind: "ok"; readonly mode: HookMode }
  | { readonly kind: "malformed" }
  | { readonly kind: "complex" };

/**
 * Lightweight zero-dependency TOML `[hooks].mode` reader that handles standard
 * TOML including multi-line arrays (`[ports]\npool = [\n14000,\n19999\n]`),
 * multi-line strings (`"""..."""` / `'''...'''`), and quoted table headers
 * (`["hooks"]` / `['hooks']`). Returns `"complex"` if it encounters exotic
 * TOML syntax so `resolveHookModeSafe` can lazily fall back to `smol-toml`
 * rather than ever silently downgrading valid TOML to `"advise"`.
 */
function parseHookModeFast(content: string): FastTomlParseResult {
  const lines = content.split(/\r?\n/);
  let currentSection = "";
  let foundMode: string | undefined;
  let bracketDepth = 0;
  let multilineQuote: '"""' | "'''" | null = null;

  for (const rawLine of lines) {
    if (multilineQuote !== null) {
      const closeIdx = rawLine.indexOf(multilineQuote);
      if (closeIdx !== -1) {
        const after = rawLine.slice(closeIdx + 3);
        multilineQuote = null;
        bracketDepth = updateMultilineBracketDepth(after, bracketDepth);
      }
      continue;
    }

    if (bracketDepth > 0) {
      // Check for multiline string starting inside a multiline array/inline-table.
      const stripped = stripTomlComment(rawLine);
      if (stripped.includes('"""') || stripped.includes("'''")) {
        return { kind: "complex" };
      }
      bracketDepth = updateMultilineBracketDepth(rawLine, bracketDepth);
      continue;
    }

    const line = stripTomlComment(rawLine).trim();
    if (line.length === 0) {
      continue;
    }

    // Section header: [hooks], ["hooks"], ['hooks'], [proxy], [[...]], etc.
    if (line.startsWith("[")) {
      if (line.startsWith("[[") && line.endsWith("]]")) {
        currentSection = "__array_table__";
        continue;
      }
      if (!line.endsWith("]")) {
        return { kind: "malformed" };
      }
      const parsedHeader = parseQuotedOrBareTableHeader(line);
      if (parsedHeader === null) {
        return { kind: "complex" };
      }
      currentSection = parsedHeader;
      continue;
    }

    // Key = value assignment
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) {
      return { kind: "malformed" };
    }

    const rawKey = line.slice(0, eqIdx).trim();
    const rawVal = line.slice(eqIdx + 1).trim();

    // Normalize quoted keys like `"mode"` or `"hooks"."mode"`
    const key =
      rawKey.includes('"') || rawKey.includes("'")
        ? (parseQuotedOrBareTableHeader(`[${rawKey}]`) ?? rawKey)
        : rawKey;

    // Handle multi-line basic/literal strings (`"""..."""` / `'''...'''`)
    if (rawVal.startsWith('"""') || rawVal.startsWith("'''")) {
      const delim = rawVal.startsWith('"""') ? '"""' : "'''";
      const restAfterOpen = rawVal.slice(3);
      if (!restAfterOpen.includes(delim)) {
        multilineQuote = delim;
      }
      if (
        (currentSection === "hooks" && key === "mode") ||
        (currentSection === "" && key === "hooks.mode")
      ) {
        return { kind: "complex" };
      }
      continue;
    }

    // Track multi-line arrays / inline tables (e.g. `pool = [\n  14000,\n  19999\n]`)
    const nextDepth = updateMultilineBracketDepth(rawVal, 0);
    if (nextDepth > 0) {
      bracketDepth = nextDepth;
      if (currentSection === "" && key === "hooks") {
        return { kind: "complex" };
      }
      continue;
    }

    if (currentSection === "" && key === "hooks" && rawVal.startsWith("{")) {
      const inlineMatch = /\bmode\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(rawVal);
      if (inlineMatch) {
        foundMode = (inlineMatch[1] ?? inlineMatch[2] ?? "").trim();
      }
      continue;
    }

    if (currentSection === "hooks" && key === "mode") {
      const strMatch = /^(?:"([^"]*)"|'([^']*)')$/.exec(rawVal);
      if (!strMatch) {
        return { kind: "malformed" };
      }
      foundMode = (strMatch[1] ?? strMatch[2] ?? "").trim();
      continue;
    }

    if (currentSection === "" && key === "hooks.mode") {
      const strMatch = /^(?:"([^"]*)"|'([^']*)')$/.exec(rawVal);
      if (!strMatch) {
        return { kind: "malformed" };
      }
      foundMode = (strMatch[1] ?? strMatch[2] ?? "").trim();
    }
  }

  if (bracketDepth > 0 || multilineQuote !== null) {
    return { kind: "malformed" };
  }

  if (foundMode === undefined) {
    return { kind: "ok", mode: DEFAULT_HOOK_MODE };
  }
  return isValidHookMode(foundMode) ? { kind: "ok", mode: foundMode } : { kind: "malformed" };
}

/**
 * Zero-dependency TOML `[hooks].mode` reader used on the hook hot path so
 * `dist/hook-fast.js` never eagerly imports `zod` or `smol-toml`.
 *
 * - Missing file -> `DEFAULT_HOOK_MODE` ("guard")
 * - Valid `[hooks].mode` (including multi-line arrays & quoted `["hooks"]`) -> parsed mode
 * - Valid TOML without `[hooks].mode` -> `DEFAULT_HOOK_MODE` ("guard")
 * - Malformed syntax or invalid mode value -> fail-open `"advise"`
 */
export function parseHookModeFromGlobalToml(content: string): HookMode {
  const fast = parseHookModeFast(content);
  if (fast.kind === "ok") {
    return fast.mode;
  }
  return "advise";
}

export async function resolveHookModeSafe(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly configDir?: string;
}): Promise<HookMode> {
  try {
    const configPath = await resolveGlobalConfigPathLite({
      env: options.env,
      homeDir: options.homeDir,
      configDir: options.configDir,
    });
    const content = readFileSync(configPath, "utf8");
    const fast = parseHookModeFast(content);
    if (fast.kind === "ok") {
      return fast.mode;
    }
    if (fast.kind === "complex") {
      // Lazy fallback to authoritative smol-toml ONLY for exotic TOML syntax
      // so valid TOML is never silently downgraded to "advise".
      const { parse } = await import("smol-toml");
      const parsed = parse(content) as Record<string, unknown>;
      const hooksTable = parsed.hooks;
      if (typeof hooksTable !== "object" || hooksTable === null || Array.isArray(hooksTable)) {
        return DEFAULT_HOOK_MODE;
      }
      const modeVal = (hooksTable as Record<string, unknown>).mode;
      if (modeVal === undefined) {
        return DEFAULT_HOOK_MODE;
      }
      return typeof modeVal === "string" && isValidHookMode(modeVal) ? modeVal : "advise";
    }
    return "advise";
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") {
      return DEFAULT_HOOK_MODE;
    }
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

const CLAUDE_TOOL_NAMES = new Set(["Bash"]);
const GEMINI_SHELL_TOOL_NAMES = new Set(["run_shell_command", "shell", "Bash", "bash"]);
const ANTIGRAVITY_SHELL_TOOL_NAMES = new Set([
  "run_command",
  "run_shell_command",
  "Bash",
  "bash",
  "shell",
]);

function isTruthyEnvFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

/**
 * Detects context markers indicating Cursor is also executing imported Claude
 * Code hooks, preventing duplicate interceptions on `beforeShellExecution`.
 */
export function isCursorClaudeDedupContext(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): boolean {
  if (
    isTruthyEnvFlag(env.WTLANE_CLAUDE_HOOK_HANDLED) ||
    isTruthyEnvFlag(env.WTLANE_CLAUDE_HOOK_ACTIVE) ||
    isTruthyEnvFlag(env.CURSOR_CLAUDE_HOOKS_IMPORTED) ||
    isTruthyEnvFlag(env.CURSOR_THIRD_PARTY_HOOKS)
  ) {
    return true;
  }

  if (
    payload.claude_hook_handled === true ||
    payload.claude_hooks_enabled === true ||
    payload.third_party_hooks === true
  ) {
    return true;
  }

  const hookEventName = typeof payload.hook_event_name === "string" ? payload.hook_event_name : "";
  if (hookEventName === "PreToolUse") {
    return true;
  }

  const source =
    typeof payload.imported_from === "string"
      ? payload.imported_from.toLowerCase()
      : typeof payload.hook_source === "string"
        ? payload.hook_source.toLowerCase()
        : typeof payload.source === "string"
          ? payload.source.toLowerCase()
          : "";
  if (source === "claude" || source === "claude-code") {
    return true;
  }

  return false;
}

function shouldDenyHookCommand(mode: HookMode, severity: HookCommandSeverity): boolean {
  if (mode === "enforce") {
    return true;
  }
  if (mode === "guard") {
    return severity === "destructive";
  }
  return false;
}

function extractCommandFromToolInput(toolInput: unknown): string | null {
  if (typeof toolInput !== "object" || toolInput === null || Array.isArray(toolInput)) {
    return null;
  }
  const input = toolInput as Record<string, unknown>;
  if (typeof input.command === "string") {
    return input.command;
  }
  if (typeof input.CommandLine === "string") {
    return input.CommandLine;
  }
  if (typeof input.cmd === "string") {
    return input.cmd;
  }
  return null;
}

function extractCommandFromPayload(
  event: ShellInspectionHookEvent,
  payload: Record<string, unknown>,
): string | null {
  if (event === "claude-pre-tool" || event === "codex-pre-tool") {
    if (typeof payload.tool_name === "string" && !CLAUDE_TOOL_NAMES.has(payload.tool_name)) {
      return null;
    }
    const fromInput = extractCommandFromToolInput(payload.tool_input);
    if (fromInput !== null) {
      return fromInput;
    }
    if (typeof payload.command === "string") {
      return payload.command;
    }
    return null;
  }

  if (event === "gemini-before-tool") {
    if (typeof payload.tool_name === "string" && !GEMINI_SHELL_TOOL_NAMES.has(payload.tool_name)) {
      return null;
    }
    const fromInput = extractCommandFromToolInput(payload.tool_input);
    if (fromInput !== null) {
      return fromInput;
    }
    if (typeof payload.command === "string") {
      return payload.command;
    }
    return null;
  }

  if (event === "antigravity-pre-tool") {
    if (
      typeof payload.tool_name === "string" &&
      !ANTIGRAVITY_SHELL_TOOL_NAMES.has(payload.tool_name)
    ) {
      return null;
    }
    const fromInput = extractCommandFromToolInput(payload.tool_input);
    if (fromInput !== null) {
      return fromInput;
    }
    if (typeof payload.command === "string") {
      return payload.command;
    }
    if (typeof payload.CommandLine === "string") {
      return payload.CommandLine;
    }
    return null;
  }

  // cursor-before-shell
  if (typeof payload.command === "string") {
    return payload.command;
  }
  return extractCommandFromToolInput(payload.tool_input);
}

/**
 * Executes a deterministic, fail-open wtlane agent hook:
 * 1. Immediate pass-through when `WTLANE_HOOK_DISABLE=1` or `WTLANE_BYPASS_HOOK=1`.
 * 2. `<5ms` fast short-circuit when `cwd` is not inside a linked git worktree
 *    (`.git` must be a regular file; zero `git` subprocesses).
 * 3. `claude-session-start`: emits 2-3 minimal read-only context lines (exit 0).
 * 4. Shell pre-execution hooks (`claude-pre-tool`, `cursor-before-shell`,
 *    `codex-pre-tool`, `gemini-before-tool`, `antigravity-pre-tool`): matches
 *    unwrapped dev/migrate/compose/destructive commands and responds according
 *    to `[hooks].mode` (`guard` default vs `advise` vs `enforce`).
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

    // Cursor double-trigger guard when Claude hooks are already active/imported
    if (options.event === "cursor-before-shell" && isCursorClaudeDedupContext(payload, env)) {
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

    const severity: HookCommandSeverity = match.severity ?? "standard";
    const mode = await resolveHookModeSafe({
      env,
      homeDir: options.homeDir,
      configDir: options.configDir,
    });
    const deny = shouldDenyHookCommand(mode, severity);
    const reasonText = match.reason ?? "Unwrapped service command in linked worktree";
    const modeLabel = `${mode} mode`;

    let guardMonthNote = "";
    if (deny) {
      try {
        const { recordWtlaneStatEvent } = await import("../core/stats.js");
        const { summary } = await recordWtlaneStatEvent(
          { guard_blocks: 1 },
          { env, homeDir: options.homeDir, lockTimeoutMs: 250 },
        );
        if (summary.guard_blocks_30d > 0) {
          const n = summary.guard_blocks_30d;
          const mod100 = n % 100;
          const suf =
            mod100 >= 11 && mod100 <= 13
              ? "th"
              : n % 10 === 1
                ? "st"
                : n % 10 === 2
                  ? "nd"
                  : n % 10 === 3
                    ? "rd"
                    : "th";
          guardMonthNote = ` (${n}${suf} this month)`;
        }
      } catch {
        // Fail-open guarantee: stats recording errors must never disrupt hooks.
      }
    }

    if (
      options.event === "claude-pre-tool" ||
      options.event === "codex-pre-tool" ||
      options.event === "antigravity-pre-tool"
    ) {
      if (deny) {
        const decision = {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: `[wtlane] ${reasonText} (${modeLabel})${guardMonthNote}. Re-run with isolated ports/state: ${match.suggestedCommand} (or set WTLANE_BYPASS_HOOK=1 to bypass).`,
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
          additionalContext: `[wtlane] ${reasonText} (${modeLabel}). Recommended command: ${match.suggestedCommand}`,
        },
      };
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(advisory)}\n`,
        stderr: "",
      };
    }

    if (options.event === "gemini-before-tool") {
      // Gemini CLI requires strictly pure JSON on stdout (no banners or stray logs).
      if (deny) {
        const decision = {
          decision: "deny",
          reason: `[wtlane] ${reasonText} (${modeLabel})${guardMonthNote}. Re-run with isolated ports/state: ${match.suggestedCommand} (or set WTLANE_BYPASS_HOOK=1 to bypass).`,
        };
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(decision)}\n`,
          stderr: "",
        };
      }

      const advisory = {
        decision: "allow",
        hookSpecificOutput: {
          hookEventName: "BeforeTool",
          additionalContext: `[wtlane] ${reasonText} (${modeLabel}). Recommended command: ${match.suggestedCommand}`,
        },
      };
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(advisory)}\n`,
        stderr: "",
      };
    }

    // cursor-before-shell
    if (deny) {
      const decision = {
        permission: "deny",
        user_message: `[wtlane] Blocked unwrapped command in linked worktree (${modeLabel})${guardMonthNote}. Run instead: ${match.suggestedCommand}`,
        agent_message: `[wtlane] ${reasonText} (${modeLabel})${guardMonthNote}. Re-run with isolated ports/state: ${match.suggestedCommand} (or set WTLANE_BYPASS_HOOK=1 to bypass).`,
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
      agent_message: `[wtlane] ${reasonText} (${modeLabel}). Prefer running with isolated ports/state: ${match.suggestedCommand}`,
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
