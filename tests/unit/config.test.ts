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

  it("populates docker-compose defaults when only driver is specified", () => {
    const config = parseWtlaneConfig(`
version = 1

[project]
name = "compose-defaults"

[state.infra]
driver = "docker-compose"
`);

    expect(config.state.infra).toEqual({
      driver: "docker-compose",
      compose_files: ["docker-compose.yml"],
      project_name_prefix: WTLANE_DB_PREFIX,
      override_file: ".wtlane/docker-compose.override.yml",
      up_args: [],
      profiles: [],
      volumes: {
        strategy: "project_scoped",
        external_policy: "warn",
        down_volumes: false,
      },
      services: {},
    });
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
minio = 2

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
compose_files = ["docker-compose.yml", "docker-compose.dev.yml"]
project_name_prefix = "wtlane_poly_"
override_file = ".wtlane/compose.override.yml"
up_args = ["--wait"]
profiles = ["dev"]

[state.infra.volumes]
strategy = "project_scoped"
external_policy = "error"
down_volumes = true

[state.infra.services.minio]
ports = [{ container = 9000, port_ref = "minio", bind_host = "127.0.0.1" }]

[proxy]
mode = "builtin"
port = 1355
domain = "localhost"

[routes.web]
subdomain = "{slug}"
port_ref = "web"
path = "/"
websocket = true

[routes.api]
subdomain = "api-{slug}"
port_ref = "api"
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
    expect(config.state.infra).toEqual({
      driver: "docker-compose",
      compose_files: ["docker-compose.yml", "docker-compose.dev.yml"],
      project_name_prefix: "wtlane_poly_",
      override_file: ".wtlane/compose.override.yml",
      up_args: ["--wait"],
      profiles: ["dev"],
      volumes: {
        strategy: "project_scoped",
        external_policy: "error",
        down_volumes: true,
      },
      services: {
        minio: {
          ports: [{ container: 9000, port_ref: "minio", bind_host: "127.0.0.1" }],
        },
      },
    });
    expect(config.proxy).toEqual({ mode: "builtin", port: 1355, domain: "localhost" });
    expect(config.routes.web).toEqual({
      subdomain: "{slug}",
      port_ref: "web",
      path: "/",
      websocket: true,
    });
    expect(config.routes.api).toEqual({
      subdomain: "api-{slug}",
      port_ref: "api",
      path: "/api",
      websocket: true,
    });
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

  it("rejects unknown top-level, nested, and union-object fields with exact field paths", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig(
        `
version = 1
unexpected_root = true

[project]
name = "strict-test"
typo_field = "bad"

[ports.services]
api = { offset = 0, unknown_svc_flag = true }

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
    expect(paths).toContain("ports.services.api.unknown_svc_flag");
    expect(paths).toContain("proxy.extra_proxy");
  });

  it("expands union type errors cleanly for invalid ports.services values", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig(`
version = 1

[project]
name = "union-err"

[ports.services]
api = "not-a-port"
`);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    const issue = err.issues.find((i) => i.path === "ports.services.api");
    expect(issue).toBeDefined();
    expect(issue?.message).toContain("number");
    expect(issue?.message).toContain("object");
  });

  it("reports exact path for invalid state driver discriminator", () => {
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

  it("enforces wtlane_ safety prefix on postgres, redis, and docker-compose", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig(`
version = 1

[project]
name = "prefix-check"

[state.db]
driver = "postgres"
prefix = "prod_"

[state.cache]
driver = "redis"
prefix = "cache_"

[state.infra]
driver = "docker-compose"
project_name_prefix = "myproj_"
`);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    const paths = err.issues.map((i) => i.path);
    expect(paths).toContain("state.db.prefix");
    expect(paths).toContain("state.cache.prefix");
    expect(paths).toContain("state.infra.project_name_prefix");
    expect(err.message).toContain(WTLANE_DB_PREFIX);
  });

  it("validates docker-compose and route port_ref with Object.hasOwn (guarding prototype keys)", () => {
    let caught: unknown;
    try {
      parseWtlaneConfig(`
version = 1

[project]
name = "port-ref-check"

[ports.services]
web = 0

[state.infra]
driver = "docker-compose"

[state.infra.services.minio]
ports = [
  { container = 9000, port_ref = "missing_ref" },
  { container = 9001, port_ref = "toString" }
]

[routes.bad_ref]
subdomain = "app"
port_ref = "constructor"

[routes.bad_sub]
subdomain = "http://invalid-host"
port_ref = "web"
`);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigValidationError);
    const err = caught as ConfigValidationError;
    const paths = err.issues.map((i) => i.path);
    expect(paths).toContain("state.infra.services.minio.ports[0].port_ref");
    expect(paths).toContain("state.infra.services.minio.ports[1].port_ref");
    expect(paths).toContain("routes.bad_ref.port_ref");
    expect(paths).toContain("routes.bad_sub.subdomain");
  });

  it("validates proxy.port range, ports.pool bounds, service offsets, redis range, and sqlite source", () => {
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

  it("accepts dotted mustache templates like {{worktree.slug}} in route subdomains", () => {
    const config = parseWtlaneConfig(`
version = 1

[project]
name = "dotted-route-template"

[ports.services]
web = 0
api = 1

[routes.web]
subdomain = "{{worktree.slug}}"
port_ref = "web"

[routes.api]
subdomain = "api-{{worktree.slug}}"
port_ref = "api"
`);

    expect(config.routes.web?.subdomain).toBe("{{worktree.slug}}");
    expect(config.routes.api?.subdomain).toBe("api-{{worktree.slug}}");
  });

  it("rejects unsafe or invalid environment variable names in env.vars and ports.services.*.env", () => {
    const invalidNames = [
      "BAD KEY",
      "FOO;rm",
      "$(whoami)",
      "`id`",
      "A=B",
      "1LEADING_DIGIT",
      "LINE1\\nLINE2",
    ];

    for (const badName of invalidNames) {
      expect(
        () =>
          parseWtlaneConfig(`
version = 1
[project]
name = "invalid-env-key"
[env.vars]
"${badName}" = "value"
`),
        `expected env.vars key ${badName} to fail schema validation`,
      ).toThrow(ConfigValidationError);

      expect(
        () =>
          parseWtlaneConfig(`
version = 1
[project]
name = "invalid-service-env"
[ports.services]
api = { offset = 0, env = "${badName}" }
`),
        `expected ports.services.api.env ${badName} to fail schema validation`,
      ).toThrow(ConfigValidationError);
    }
  });
});
