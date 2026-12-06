import { runInit, runUp, type UpOptions, type UpResult } from "../core/orchestrator.js";
import { PrimaryFuseError } from "../core/primary-fuse.js";
import { detectWorktree } from "../core/worktree.js";
import { sanitizeTerminalText } from "../utils/terminal.js";
import { CliError } from "./output.js";

export type SelfHealDecision = "yes" | "no" | "always";

export interface StdinPromptLike {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
  resume?: () => void;
  pause?: () => void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface SelfHealOptions {
  readonly isTTY?: boolean;
  readonly nonInteractive?: boolean;
  readonly asJson?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: StdinPromptLike;
  readonly writeStderr?: (text: string) => void;
  readonly promptFn?: (promptText: string) => Promise<SelfHealDecision>;
  readonly upRunner?: (options: UpOptions) => Promise<UpResult>;
  readonly initRunner?: typeof runInit;
}

export function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function isColorEnabled(options: {
  readonly isTTY?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): boolean {
  const env = options.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return false;
  }
  if (env.TERM?.trim().toLowerCase() === "dumb") {
    return false;
  }
  return Boolean(options.isTTY);
}

export function isInteractiveTerminal(options: {
  readonly isTTY?: boolean;
  readonly nonInteractive?: boolean;
  readonly asJson?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): boolean {
  const env = options.env ?? process.env;
  if (options.nonInteractive || options.asJson) {
    return false;
  }
  if (isTruthyEnvFlag(env.CI) || isTruthyEnvFlag(env.WTLANE_NON_INTERACTIVE)) {
    return false;
  }
  if (options.isTTY !== undefined) {
    return options.isTTY;
  }
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/**
 * Formats the single-key interactive DB isolation prompt (Designer spec §12).
 * Always uses sanitized violation targets and strips all ANSI/C0/C1 sequences.
 */
export function formatPrimaryDbSelfHealPrompt(
  slug: string,
  error: PrimaryFuseError,
  color: boolean,
): string {
  const first = error.violations[0];
  const safeSlug = sanitizeTerminalText(slug);
  const keyLabel = sanitizeTerminalText(first?.candidateKey ?? "DATABASE_URL");
  const targetLabel = sanitizeTerminalText(first?.target ?? "primary database");
  const arrow = color ? "→" : "->";
  const qGlyph = color ? "\x1b[33m?\x1b[0m" : "?";
  const boldY = color ? "\x1b[1mY\x1b[0m" : "Y";
  const dim = (t: string): string => (color ? `\x1b[2m${t}\x1b[0m` : t);

  const line1 = `${qGlyph} ${safeSlug} reads ${keyLabel} ${arrow} ${targetLabel} ${dim("(your primary DB)")}`;
  const line2 = `  Give this lane its own copy?  y yes · n share it (writes blocked by fuse) · a always in this repo  [${boldY}/n/a] `;
  return `${line1}\n${line2}`;
}

/**
 * Parses a single-key (or cooked-line) self-heal decision.
 * Rejects Space/Tab so accidental whitespace NEVER confirms DB config writes,
 * and treats Ctrl+C (`\x03`), Ctrl+D / EOF (`\x04`), and Esc (`\x1b`) as `"no"`.
 */
export function parseSelfHealKey(rawChunk: string): SelfHealDecision | null {
  if (rawChunk.length === 0) {
    return null;
  }
  if (rawChunk === "\r" || rawChunk === "\n" || rawChunk === "\r\n") {
    return "yes";
  }
  if (rawChunk === "\x1b" || rawChunk === "\x03" || rawChunk === "\x04") {
    return "no";
  }
  // Reject space/tab-only inputs so accidental whitespace does not confirm.
  if (/^[ \t]+$/.test(rawChunk)) {
    return null;
  }
  // Strip trailing CR/LF only (preserving leading/trailing spaces to reject `" \n"`).
  const withoutEol = rawChunk.replace(/(?:\r\n|\r|\n)$/, "");
  if (withoutEol.length === 0) {
    return "yes";
  }
  const lower = withoutEol.toLowerCase();
  if (lower === "y" || lower === "yes") {
    return "yes";
  }
  if (lower === "a" || lower === "always") {
    return "always";
  }
  if (lower === "n" || lower === "no") {
    return "no";
  }
  return null;
}

async function defaultReadSingleKeyDecision(
  promptText: string,
  stdin: StdinPromptLike,
  writeStderr: (text: string) => void,
): Promise<SelfHealDecision> {
  try {
    writeStderr(promptText);
  } catch {
    return "no";
  }

  const prevRaw = Boolean(stdin.isRaw);
  const canSetRaw = typeof stdin.setRawMode === "function" && Boolean(stdin.isTTY);

  return new Promise<SelfHealDecision>((resolve) => {
    let settled = false;

    const cleanup = (): void => {
      stdin.off("data", onData);
      stdin.off("end", onAbort);
      stdin.off("close", onAbort);
      stdin.off("error", onAbort);
      process.off("SIGINT", onAbort);
      process.off("SIGTERM", onAbort);
      process.off("SIGHUP", onAbort);
      if (canSetRaw) {
        try {
          stdin.setRawMode?.(prevRaw);
        } catch {
          // Ignore terminal restore error
        }
      }
      stdin.pause?.();
    };

    const finish = (decision: SelfHealDecision, echo: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        cleanup();
      } finally {
        try {
          if (echo) {
            writeStderr(`${decision === "yes" ? "y" : decision === "always" ? "a" : "n"}\n`);
          } else {
            writeStderr("\n");
          }
        } catch {
          // Ignore stderr write errors (e.g. EPIPE) so the prompt promise always settles.
        }
        resolve(decision);
      }
    };

    const onAbort = (): void => {
      finish("no", false);
    };

    const onData = (chunk: unknown): void => {
      const text =
        typeof chunk === "string"
          ? chunk
          : Buffer.isBuffer(chunk)
            ? chunk.toString("utf8")
            : String(chunk ?? "");
      const decision = parseSelfHealKey(text);
      if (decision !== null) {
        finish(decision, true);
      }
    };

    try {
      if (canSetRaw) {
        try {
          stdin.setRawMode?.(true);
        } catch {
          // Fallback to cooked mode if raw mode unavailable
        }
      }
      stdin.resume?.();
      stdin.on("data", onData);
      stdin.on("end", onAbort);
      stdin.on("close", onAbort);
      stdin.on("error", onAbort);
      process.on("SIGINT", onAbort);
      process.on("SIGTERM", onAbort);
      process.on("SIGHUP", onAbort);
    } catch {
      finish("no", false);
    }
  });
}

function isEligibleForZeroConfigAutoIsolate(error: PrimaryFuseError): boolean {
  // Strictly allow self-healing ONLY for genuine zero-config sessions; never overwrite
  // an existing sidecar or repository wtlane.toml configuration.
  return error.configSource === "zero-config";
}

/**
 * Runs `runUp()` and, when a linked worktree trips `PrimaryFuseError` in
 * `zero-config` mode on an interactive TTY, offers one-key `[Y/n/a]` self-healing
 * auto-isolation. In non-TTY / CI / `--non-interactive` / `--json` (or when a
 * sidecar/repo config already exists), strictly stays fail-closed.
 */
export async function runUpWithPrimaryDbSelfHeal(
  upOptions: UpOptions,
  selfHealOptions: SelfHealOptions = {},
): Promise<UpResult> {
  const upFn = selfHealOptions.upRunner ?? runUp;
  const initFn = selfHealOptions.initRunner ?? runInit;
  const env = selfHealOptions.env ?? upOptions.env ?? process.env;
  const rawWriteStderr =
    selfHealOptions.writeStderr ?? ((text: string) => process.stderr.write(text));
  const writeStderr = (text: string): void => {
    try {
      rawWriteStderr(text);
    } catch {
      // Ignore stderr write failures (e.g. EPIPE) so control flow never breaks or loses PrimaryFuseError.
    }
  };

  try {
    return await upFn(upOptions);
  } catch (error) {
    if (!(error instanceof PrimaryFuseError)) {
      throw error;
    }

    const interactive = isInteractiveTerminal({
      isTTY: selfHealOptions.isTTY,
      nonInteractive: selfHealOptions.nonInteractive ?? upOptions.nonInteractive,
      asJson: selfHealOptions.asJson,
      env,
    });

    if (!interactive || !isEligibleForZeroConfigAutoIsolate(error)) {
      throw error;
    }

    const worktree = await detectWorktree(upOptions.worktreePath);
    const color = isColorEnabled({ isTTY: true, env });
    const promptText = formatPrimaryDbSelfHealPrompt(worktree.baseSlug, error, color);

    const decision = selfHealOptions.promptFn
      ? await selfHealOptions.promptFn(promptText)
      : await defaultReadSingleKeyDecision(
          promptText,
          selfHealOptions.stdin ?? process.stdin,
          rawWriteStderr,
        );

    if (decision === "no") {
      writeStderr("  Aborted. Run: wtlane init --global --auto-isolate\n");
      throw error;
    }

    if (decision === "always") {
      try {
        await initFn({
          cwd: worktree.primaryWorktreePath,
          global: false,
          autoIsolate: true,
          force: false,
          env,
          configDir: upOptions.configDir,
          homeDir: upOptions.homeDir,
        });
        writeStderr("  Created wtlane.toml with auto-isolated state drivers. Continuing...\n");
      } catch (initErr) {
        if (initErr instanceof CliError && initErr.code === "FILE_EXISTS") {
          writeStderr(
            "  Existing wtlane.toml found; refusing to overwrite automatically. Edit it or run wtlane init --auto-isolate --force.\n",
          );
          throw error;
        }
        throw initErr;
      }
    } else {
      try {
        await initFn({
          cwd: worktree.primaryWorktreePath,
          global: true,
          autoIsolate: true,
          force: false,
          env,
          configDir: upOptions.configDir,
          homeDir: upOptions.homeDir,
        });
        writeStderr("  Created zero-pollution sidecar auto-isolation config. Continuing...\n");
      } catch (initErr) {
        if (initErr instanceof CliError && initErr.code === "FILE_EXISTS") {
          writeStderr(
            "  Existing sidecar config found; refusing to overwrite automatically. Run wtlane init --global --auto-isolate --force to regenerate.\n",
          );
          throw error;
        }
        throw initErr;
      }
    }

    return await upFn(upOptions);
  }
}
