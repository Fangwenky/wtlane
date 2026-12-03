import { CommanderError } from "commander";
import { runProxyDaemonCli } from "../proxy/daemon.js";
import { EXIT_ERROR, runCli } from "./program.js";

if (process.argv[2] === "__proxy-daemon") {
  await runProxyDaemonCli(process.argv.slice(3));
} else {
  try {
    await runCli(process.argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      process.exitCode = error.exitCode || EXIT_ERROR;
    } else {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`wtlane: ${message}\n`);
      process.exitCode = EXIT_ERROR;
    }
  }
}
