import { chmod } from "node:fs/promises";
import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    cli: "src/cli/index.ts",
    "proxy-daemon": "src/proxy/daemon-entry.ts",
  },
  format: ["esm"],
  target: "node22",
  platform: "node",
  clean: true,
  sourcemap: true,
  splitting: false,
  banner: {
    js: "#!/usr/bin/env node",
  },
  async onSuccess() {
    await chmod("dist/cli.js", 0o755);
    await chmod("dist/proxy-daemon.js", 0o755);
  },
});
