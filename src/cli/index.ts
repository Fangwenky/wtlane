import pkg from "../../package.json" with { type: "json" };

const FAST_HOOK_EVENTS = new Set([
  "claude-session-start",
  "claude-pre-tool",
  "cursor-before-shell",
  "codex-pre-tool",
  "gemini-before-tool",
  "antigravity-pre-tool",
]);

function hasHelpFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === "-h" || arg === "--help");
}

function isCommanderError(error: unknown): error is { readonly exitCode: number } {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "CommanderError" &&
    "exitCode" in error &&
    typeof (error as { exitCode?: unknown }).exitCode === "number"
  );
}

const cmd = process.argv[2];

if (process.argv.length === 3 && (cmd === "-V" || cmd === "--version")) {
  // Zero third-party dependency fast path (< 70ms cold start).
  process.stdout.write(`${pkg.version}\n`);
} else if (
  cmd === "hook" &&
  process.argv[3] !== undefined &&
  FAST_HOOK_EVENTS.has(process.argv[3]) &&
  !hasHelpFlag(process.argv.slice(3))
) {
  // Zero third-party dependency hook fast path (< 65ms cold start).
  const { runFastHookCli } = await import("../hooks/fast-entry.js");
  await runFastHookCli(process.argv.slice(3));
} else if (cmd === "__proxy-daemon") {
  const { runProxyDaemonCli } = await import("../proxy/daemon.js");
  await runProxyDaemonCli(process.argv.slice(3));
} else if (cmd === "__proc-daemon") {
  const { runProcDaemonCli } = await import("../core/process-manager.js");
  await runProcDaemonCli();
} else {
  const { EXIT_ERROR, runCli } = await import("./program.js");
  try {
    await runCli(process.argv);
  } catch (error) {
    if (isCommanderError(error)) {
      process.exitCode = error.exitCode || EXIT_ERROR;
    } else {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`wtlane: ${message}\n`);
      process.exitCode = EXIT_ERROR;
    }
  }
}
