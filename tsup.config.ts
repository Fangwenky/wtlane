import { chmod } from "node:fs/promises";
import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    cli: "src/cli/index.ts",
    "hook-fast": "src/hooks/fast-entry.ts",
    "proxy-daemon": "src/proxy/daemon-entry.ts",
    "proc-daemon": "src/core/proc-daemon-entry.ts",
  },
  format: ["esm"],
  target: "node22",
  platform: "node",
  clean: true,
  sourcemap: true,
  splitting: true,
  banner: {
    js: "#!/usr/bin/env node",
  },
  async onSuccess() {
    await Promise.all([
      chmod("dist/cli.js", 0o755),
      chmod("dist/hook-fast.js", 0o755),
      chmod("dist/proxy-daemon.js", 0o755),
      chmod("dist/proc-daemon.js", 0o755),
    ]);
  },
});
