import { CommanderError } from "commander";
import { EXIT_ERROR, runCli } from "./program.js";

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
