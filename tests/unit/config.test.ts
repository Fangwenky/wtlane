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
  formatConfigError,
  loadWtlaneConfig,
  PROXY_MODES,
  parseWtlaneConfig,
  WTLANE_DB_PREFIX,
} from "../../src/config/index.js";

describe("wtlane.toml configuration parser & schema", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses a minimal valid config and populates all defaults", () => {
    const config = parseWtlaneConfig(`
version = 1

[project]
name = "acme-app"
`);

    expect(config.version).toBe(1);
    expect(config.project).toEqual({ name: "acme-app" });
    expect(config.ports).toEqual({
      pool: [...DEFAULT_PORT_POOL],
      slot_size: DEFAULT_SLOT_SIZE,
      services: {},
    });
    expect(config.env).toEqual({
      base_files: [".env"],
      output_mode: "file",
      target: ".env.local",
      vars: {},
      protect_main_db: true,
    });
    expect(config.state).toEqual({});
    expect(config.proxy).toEqual({
      mode: DEFAULT_PROXY_MODE,
      port: DEFAULT_PROXY_PORT,
      domain: DEFAULT_PROXY_DOMAIN,
    });
    expect(config.routes).toEqual({});
  });

  it("parses a full configuration with all 4 state drivers and routes", async () => {
    const toml = `
version = 1

[project]
name = "polyglot-stack"
description = "Full stack worktree isolation"

[ports]
pool = [15000, 15999]
slot_size = 8

[ports.services]
web = 0
api = { offset = 1, env = "API_PORT", protocol = "http" }
worker = 2

[env]
base_files = [".env", ".env.development"]
output_mode = "managed-block"
target = ".env.local"
protect_main_db = true

[env.vars]
APP_ENV = "worktree"

[state.db]
driver = "postgres"
mode = "database"
admin_url_env = "WTLANE_PG_ADMIN_URL"
url_env = "DATABASE_URL"
prefix = "wtlane_poly_"
migrate_cmd = "pnpm db:migrate"

[state.local_sqlite]
driver = "sqlite"
mode = "copy"
source = "prisma/dev.db"
target = ".wtlane/dev.db"
url_env = "SQLITE_URL"

[state.cache]
driver = "redis"
mode = "db-index"
url_env = "REDIS_URL"
db_min = 1
db_max = 12

[state.infra]
driver = "docker-compose"
files = ["docker-compose.yml", "docker-compose.dev.yml"]
project_prefix = "wtlane_poly"
services = ["minio", "mailhog"]
remove_volumes = true

[proxy]
mode = "builtin"
port = 1355
domain = "localhost"

[routes.web]
service = "web"
path = "/"
websocket = true

[routes.api]
service = "api"
subdomain = "api"
path = "/api"
`;

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-cfg-"));
    tempDirs.push(tmpDir);
    const configPath = path.join(tmpDir, "wtlane.toml");
    await writeFile(configPath, toml, "utf8");

    const config = await loadWtlaneConfig(configPath);
    expect(config.project.name).toBe("polyglot-stack");
    expect(config.ports.pool).toEqual([15000, 15999]);
    expect(config.ports.slot_size).toBe(8);
    expect(config.ports.services.web).toBe(0);
    expect(config.ports.services.api).toEqual({
      offset: 1,
      env: "API_PORT",
      protocol: "http",
    });
    expect(config.env.output_mode).toBe("managed-block");
    expect(config.env.vars.APP_ENV).toBe("worktree");
    expect(config.state.db?.driver).toBe("postgres");
    expect(config.state.local_sqlite?.driver).toBe("sqlite");
    expect(config.state.cache?.driver).toBe("redis");
    expect(config.state.infra?.driver).toBe("docker-compose");
    expect(config.proxy).toEqual({ mode: "builtin", port: 1355, domain: "localhost" });
    expect(config.routes.api?.subdomain).toBe("api");
  });

  it.each(PROXY_MODES)("accepts proxy mode %s", (mode) => {
    const config = parseWtlaneConfig(`
version = 1

[project]
name = "proxy-test"

[proxy]
mode = "${mode}"
`);
    expect(config.proxy.mode).toBe(mode);
    expect(config.proxy.port).toBe(1355);
  });

  it("supports sqlite driver in empty mode without source", () => {
    const config = parseWtlaneConfig(`
version = 1

[project]
name = "sqlite-empty"

[state.local]
driver = "sqlite"
mode = "empty"
target = ".wtlane/test.sqlite"
`);

    expect(config.state.local).toEqual({
      driver: "sqlite",
      mode: "empty",
      target: ".wtlane/test.sqlite",
    });
  });

  it("formats TOML syntax errors with line and column numbers", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig('version = 1\n[project\nname = "oops"\n', "wtlane.toml");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    expect(err.issues[0]?.line).toBe(2);
    expect(err.issues[0]?.column).toBeGreaterThan(0);

    const formatted = formatConfigError(err, "wtlane.toml");
    expect(formatted).toContain("wtlane.toml:2:");
    expect(formatted).toContain("Invalid TOML syntax");
  });

  it("rejects unknown top-level and nested fields with exact field paths", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig(
        `
version = 1
unexpected_root = true

[project]
name = "strict-test"
typo_field = "bad"

[proxy]
mode = "auto"
extra_proxy = 42
`,
        "wtlane.toml",
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    const paths = err.issues.map((i) => i.path);
    expect(paths).toContain("unexpected_root");
    expect(paths).toContain("project.typo_field");
    expect(paths).toContain("proxy.extra_proxy");
    expect(err.message).toContain("project.typo_field");
    expect(err.message).toContain("proxy.extra_proxy");
  });

  it("reports exact path for invalid state driver discriminator and driver fields", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig(`
version = 1

[project]
name = "driver-err"

[state.db]
driver = "mysql"
`);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    expect(err.issues.some((i) => i.path === "state.db.driver")).toBe(true);
    expect(err.message).toContain("state.db.driver");
  });

  it("enforces wtlane_ database safety prefix on postgres and redis", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig(`
version = 1

[project]
name = "prefix-check"

[state.db]
driver = "postgres"
prefix = "prod_"
`);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    expect(err.issues.some((i) => i.path === "state.db.prefix")).toBe(true);
    expect(err.message).toContain(WTLANE_DB_PREFIX);
  });

  it("validates proxy.port range, ports.pool bounds, service offsets, redis range, and route references", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig(`
version = 1

[project]
name = "cross-field-checks"

[ports]
pool = [20000, 19000]
slot_size = 4

[ports.services]
web = 0
api = 4
dup = 0

[state.cache]
driver = "redis"
db_min = 10
db_max = 2

[state.local]
driver = "sqlite"
mode = "copy"
target = ".wtlane/dev.db"

[proxy]
mode = "auto"
port = 70000

[routes.missing]
service = "nonexistent"
`);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    const paths = err.issues.map((i) => i.path);
    expect(paths).toContain("ports.pool");
    expect(paths).toContain("ports.services.api");
    expect(paths).toContain("ports.services.dup");
    expect(paths).toContain("state.cache.db_min");
    expect(paths).toContain("state.local.source");
    expect(paths).toContain("proxy.port");
    expect(paths).toContain("routes.missing.service");
  });

  it("rejects unsupported config versions", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig(`
version = 2

[project]
name = "future"
`);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    expect(err.issues.some((i) => i.path === "version")).toBe(true);
  });
});
