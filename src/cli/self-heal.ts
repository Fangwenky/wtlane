import { runInit, runUp, type UpOptions, type UpResult } from "../core/orchestrator.js";
import { PrimaryFuseError } from "../core/primary-fuse.js";
import { detectWorktree } from "../core/worktree.js";
import { CliError } from "./output.js";

export type SelfHealDecision = "yes" | "no" | "always";

export interface StdinPromptLike {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
  resume?: () => void;
  pause?: () => void;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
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

export function isColorEnabled(options: {
  readonly isTTY?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): boolean {
  const env = options.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return false;
  }
  if (env.TERM === "dumb") {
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
  if (env.CI === "1" || env.CI === "true" || env.WTLANE_NON_INTERACTIVE === "1") {
    return false;
  }
  if (options.isTTY !== undefined) {
    return options.isTTY;
  }
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * Formats the single-key interactive DB isolation prompt (Designer spec §12).
 * Always uses sanitized violation targets — never leaks plaintext credentials.
 */
export function formatPrimaryDbSelfHealPrompt(
  slug: string,
  error: PrimaryFuseError,
  color: boolean,
): string {
  const first = error.violations[0];
  const keyLabel = first?.candidateKey ?? "DATABASE_URL";
  const targetLabel = first?.target ?? "primary database";
  const arrow = color ? "→" : "->";
  const qGlyph = color ? "\x1b[33m?\x1b[0m" : "?";
  const boldY = color ? "\x1b[1mY\x1b[0m" : "Y";
  const dim = (t: string): string => (color ? `\x1b[2m${t}\x1b[0m` : t);

  const line1 = `${qGlyph} ${slug} reads ${keyLabel} ${arrow} ${targetLabel} ${dim("(your primary DB)")}`;
  const line2 = `  Give this lane its own copy?  y yes · n share it (writes blocked by fuse) · a always in this repo  [${boldY}/n/a] `;
  return `${line1}\n${line2}`;
}

export function parseSelfHealKey(rawChunk: string): SelfHealDecision | null {
  if (rawChunk === "\r" || rawChunk === "\n" || rawChunk === "y" || rawChunk === "Y") {
    return "yes";
  }
  if (rawChunk === "a" || rawChunk === "A") {
    return "always";
  }
  if (rawChunk === "n" || rawChunk === "N" || rawChunk === "\x1b" || rawChunk === "\x03") {
    return "no";
  }
  const trimmed = rawChunk.trim().toLowerCase();
  if (trimmed === "" || trimmed === "y" || trimmed === "yes") {
    return "yes";
  }
  if (trimmed === "a" || trimmed === "always") {
    return "always";
  }
  if (trimmed === "n" || trimmed === "no") {
    return "no";
  }
  return null;
}

async function defaultReadSingleKeyDecision(
  promptText: string,
  stdin: StdinPromptLike,
  writeStderr: (text: string) => void,
): Promise<SelfHealDecision> {
  writeStderr(promptText);

  const prevRaw = Boolean(stdin.isRaw);
  const canSetRaw = typeof stdin.setRawMode === "function" && Boolean(stdin.isTTY);

  return new Promise<SelfHealDecision>((resolve) => {
    const cleanup = (): void => {
      stdin.off("data", onData);
      if (canSetRaw) {
        try {
          stdin.setRawMode?.(prevRaw);
        } catch {
          // Ignore terminal restore error
        }
      }
      stdin.pause?.();
    };

    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const decision = parseSelfHealKey(text);
      if (decision !== null) {
        cleanup();
        writeStderr(`${decision === "yes" ? "y" : decision === "always" ? "a" : "n"}\n`);
        resolve(decision);
      }
    };

    if (canSetRaw) {
      try {
        stdin.setRawMode?.(true);
      } catch {
        // Fallback to cooked mode if raw mode unavailable
      }
    }
    stdin.resume?.();
    stdin.on("data", onData);
  });
}

function isEligibleForZeroConfigAutoIsolate(error: PrimaryFuseError): boolean {
  return error.nextSteps.some((step) => step.includes("wtlane init --global --auto-isolate"));
}

/**
 * Runs `runUp()` and, when a linked worktree trips `PrimaryFuseError` in
 * zero-config mode on an interactive TTY, offers one-key `[Y/n/a]` self-healing
 * auto-isolation. In non-TTY / CI / `--non-interactive` / `--json`, strictly
 * stays fail-closed with a single copyable recovery command.
 */
export async function runUpWithPrimaryDbSelfHeal(
  upOptions: UpOptions,
  selfHealOptions: SelfHealOptions = {},
): Promise<UpResult> {
  const upFn = selfHealOptions.upRunner ?? runUp;
  const initFn = selfHealOptions.initRunner ?? runInit;
  const env = selfHealOptions.env ?? upOptions.env ?? process.env;
  const writeStderr = selfHealOptions.writeStderr ?? ((text: string) => process.stderr.write(text));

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
          writeStderr,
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
          await initFn({
            cwd: worktree.primaryWorktreePath,
            global: true,
            autoIsolate: true,
            force: true,
            env,
            configDir: upOptions.configDir,
            homeDir: upOptions.homeDir,
          });
          writeStderr("  Updated sidecar auto-isolation config. Continuing...\n");
        } else {
          throw initErr;
        }
      }
    } else {
      await initFn({
        cwd: worktree.primaryWorktreePath,
        global: true,
        autoIsolate: true,
        force: true,
        env,
        configDir: upOptions.configDir,
        homeDir: upOptions.homeDir,
      });
      writeStderr("  Created zero-pollution sidecar auto-isolation config. Continuing...\n");
    }

    return await upFn(upOptions);
  }
}
