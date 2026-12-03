import { runProxyDaemonCli } from "./daemon.js";

await runProxyDaemonCli(process.argv.slice(2));
