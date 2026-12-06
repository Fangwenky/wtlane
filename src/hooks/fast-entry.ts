import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HOOK_EVENTS, type HookEvent, runHook } from "./runner.js";

const FAST_HOOK_EVENT_SET = new Set<string>(HOOK_EVENTS);

export function isFastHookEvent(event: string | undefined): event is HookEvent {
  return typeof event === "string" && FAST_HOOK_EVENT_SET.has(event);
}

/**
 * Zero-third-party-dependency CLI runner for fast agent hooks.
 * Invoked directly by `dist/hook-fast.js` (via the POSIX `sh` wrapper) or
 * dynamically imported by the thin `dist/cli.js` router for `wtlane hook <event>`.
 */
export async function runFastHookCli(argv: readonly string[]): Promise<number> {
  const event = argv[0];
  if (!isFastHookEvent(event)) {
    return 0;
  }

  const result = await runHook({
    event,
    cwd: process.cwd(),
    env: process.env,
  });

  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
  return result.exitCode;
}

function isInvokedAsDirectEntry(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) {
    return false;
  }
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(path.resolve(arg1));
    return selfPath === entryPath;
  } catch {
    try {
      return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(arg1);
    } catch {
      return false;
    }
  }
}

if (isInvokedAsDirectEntry()) {
  await runFastHookCli(process.argv.slice(2));
}
