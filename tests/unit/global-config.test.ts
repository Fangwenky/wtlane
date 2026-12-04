import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigValidationError,
  DEFAULT_PORT_POOL,
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
  DEFAULT_SLOT_SIZE,
  getDefaultGlobalConfig,
  loadGlobalConfig,
  parseGlobalConfig,
} from "../../src/config/index.js";

describe("global config schema (~/.config/wtlane/config.toml)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "wtlane-global-cfg-"));
    tempDirs.push(dir);
    return dir;
  }

  it("returns clean defaults when config.toml does not exist", async () => {
    const dir = await makeTempDir();
    const missingPath = path.join(dir, "config.toml");

    const loaded = await loadGlobalConfig(missingPath);
    expect(loaded.exists).toBe(false);
    expect(loaded.path).toBe(missingPath);
    expect(loaded.config).toEqual(getDefaultGlobalConfig());
    expect(loaded.config).toEqual({
      version: 1,
      ports: {
        pool: [...DEFAULT_PORT_POOL],
        slot_size: DEFAULT_SLOT_SIZE,
      },
      proxy: {
        mode: DEFAULT_PROXY_MODE,
        port: DEFAULT_PROXY_PORT,
        domain: DEFAULT_PROXY_DOMAIN,
      },
      zero_config: {
        enabled: true,
        auto_compose: false,
      },
      hooks: {
        mode: "advise",
      },
    });
  });

  it("parses valid global config.toml including partial overrides", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "config.toml");
    await writeFile(
      configPath,
      `
version = 1

[ports]
pool = [30000, 39999]
slot_size = 20

[proxy]
mode = "builtin"
port = 2455
domain = "local.test"

[zero_config]
enabled = true
auto_compose = true

[hooks]
mode = "enforce"
`,
      "utf8",
    );

    const loaded = await loadGlobalConfig(configPath);
    expect(loaded.exists).toBe(true);
    expect(loaded.config).toEqual({
      version: 1,
      ports: { pool: [30000, 39999], slot_size: 20 },
      proxy: { mode: "builtin", port: 2455, domain: "local.test" },
      zero_config: { enabled: true, auto_compose: true },
      hooks: { mode: "enforce" },
    });

    // Empty file also returns defaults (version optional, defaults to 1)
    expect(parseGlobalConfig("")).toEqual(getDefaultGlobalConfig());
  });

  it("reports exact field paths for unknown fields, invalid DNS domain, port bounds, and bad modes", () => {
    let caught: unknown;
    try {
      parseGlobalConfig(
        `
version = 1
rogue_root = 1

[ports]
pool = [30000, 30005]
slot_size = 10

[proxy]
mode = "invalid_mode"
port = 70000
domain = "http://bad..domain"

[zero_config]
enabled = "yes"
extra_zero = true

[hooks]
mode = "block"
`,
        "config.toml",
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    const paths = err.issues.map((i) => i.path);
    expect(paths).toContain("rogue_root");
    expect(paths).toContain("proxy.mode");
    expect(paths).toContain("proxy.port");
    expect(paths).toContain("proxy.domain");
    expect(paths).toContain("zero_config.enabled");
    expect(paths).toContain("zero_config.extra_zero");
    expect(paths).toContain("hooks.mode");
  });

  it("validates slot_size <= pool capacity and formats TOML syntax errors with line/column", () => {
    expect(() =>
      parseGlobalConfig(`
[ports]
pool = [30000, 30005]
slot_size = 10
`),
    ).toThrow(/slot_size/);

    let syntaxErr: unknown;
    try {
      parseGlobalConfig("[proxy\nport = 1355\n", "config.toml");
    } catch (error) {
      syntaxErr = error;
    }
    expect(syntaxErr).toBeInstanceOf(ConfigValidationError);
    const err = syntaxErr as ConfigValidationError;
    expect(err.issues[0]?.line).toBe(1);
    expect(err.message).toContain("Invalid TOML syntax");
  });
});
