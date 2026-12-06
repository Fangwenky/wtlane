import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonEnvelope } from "../../src/cli/output.js";
import { createProgram, EXIT_ERROR, EXIT_OK } from "../../src/cli/program.js";
import {
  type DoctorCheck,
  type DoctorRedisClientLike,
  findHardcodedPortsInCommand,
  runDoctor,
  writeRegistry,
} from "../../src/core/index.js";
import type { PostgresClientLike } from "../../src/drivers/index.js";
import { PortlessBackend, ProxyManager } from "../../src/proxy/index.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const canonical = await realpath(dir);
  tempDirs.push(canonical);
  return canonical;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

async function initGitRepo(dir: string): Promise<void> {
  await git(dir, ["init", "-b", "main"]);
  await writeFile(path.join(dir, "README.md"), "# demo\n", "utf8");
  await git(dir, ["add", "README.md"]);
  await git(dir, ["commit", "-m", "initial commit"]);
}

function createUnusedPortlessManager(): ProxyManager {
  return new ProxyManager({
    portless: new PortlessBackend({
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "not installed" }),
    }),
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("wtlane doctor", () => {
  it("checks git ignore protection and idempotently auto-fixes .gitignore while preserving content", async () => {
    const repoDir = await makeTempDir("wtlane-doc-git-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);

    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1

[project]
name = "doc-demo"

[env]
output_mode = "file"
target = ".env.wtlane"

[proxy]
mode = "off"
`,
      "utf8",
    );
    await writeFile(path.join(repoDir, ".gitignore"), "node_modules/\ndist/", "utf8");

    // First run without --fix: both .wtlane/ and .env.wtlane should be errors.
    const before = await runDoctor({
      worktreePath: repoDir,
      fix: false,
      registry: { stateDir },
      proxyManager: createUnusedPortlessManager(),
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    expect(before.hasErrors).toBe(true);
    const wtlaneErr = before.checks.find((c) => c.id === "git.ignore.wtlane");
    const envTargetErr = before.checks.find((c) => c.id === "git.ignore.env_target");
    expect(wtlaneErr?.severity).toBe("error");
    expect(envTargetErr?.severity).toBe("error");
    expect(wtlaneErr?.fix_hint).toContain("--fix");

    // Second run with --fix: appends both entries atomically & marks fixed=true, severity=pass.
    const fixed = await runDoctor({
      worktreePath: repoDir,
      fix: true,
      registry: { stateDir },
      proxyManager: createUnusedPortlessManager(),
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    expect(fixed.hasErrors).toBe(false);
    expect(fixed.summary.fixed).toBe(2);
    expect(fixed.checks.find((c) => c.id === "git.ignore.wtlane")).toMatchObject({
      severity: "pass",
      fixed: true,
    });
    expect(fixed.checks.find((c) => c.id === "git.ignore.env_target")).toMatchObject({
      severity: "pass",
      fixed: true,
    });

    const gitignoreAfterFirstFix = await readFile(path.join(repoDir, ".gitignore"), "utf8");
    expect(gitignoreAfterFirstFix).toBe("node_modules/\ndist/\n.wtlane/\n.env.wtlane\n");

    // Third run with --fix is strictly idempotent (no duplicate lines added).
    const secondFix = await runDoctor({
      worktreePath: repoDir,
      fix: true,
      registry: { stateDir },
      proxyManager: createUnusedPortlessManager(),
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    expect(secondFix.hasErrors).toBe(false);
    expect(secondFix.summary.fixed).toBe(0);
    const gitignoreAfterSecondFix = await readFile(path.join(repoDir, ".gitignore"), "utf8");
    expect(gitignoreAfterSecondFix).toBe(gitignoreAfterFirstFix);
  });

  it("refuses --fix when .gitignore is a symlink escaping the worktree root", async () => {
    const repoDir = await makeTempDir("wtlane-doc-sym-");
    const outsideDir = await makeTempDir("wtlane-doc-outside-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);

    const outsideFile = path.join(outsideDir, "outside-gitignore");
    await writeFile(outsideFile, "# untouched\n", "utf8");
    await symlink(outsideFile, path.join(repoDir, ".gitignore"));

    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "symlink-test"
[proxy]
mode = "off"
`,
      "utf8",
    );

    const res = await runDoctor({
      worktreePath: repoDir,
      fix: true,
      registry: { stateDir },
      proxyManager: createUnusedPortlessManager(),
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    expect(res.hasErrors).toBe(true);
    const ignoreCheck = res.checks.find((c) => c.id === "git.ignore.wtlane");
    expect(ignoreCheck?.severity).toBe("error");
    expect(ignoreCheck?.message).toContain("auto-fix refused");
    expect(await readFile(outsideFile, "utf8")).toBe("# untouched\n");
  });

  it("detects orphaned workspace records in registry.json via M4 gc scan", async () => {
    const repoDir = await makeTempDir("wtlane-doc-orphan-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);
    await writeFile(path.join(repoDir, ".gitignore"), ".wtlane/\n.env.local\n", "utf8");
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "orphan-test"
[proxy]
mode = "off"
`,
      "utf8",
    );

    const gitCommonDir = await realpath(path.join(repoDir, ".git"));
    await writeRegistry(
      {
        version: 1,
        workspaces: {
          "orphan-id-1": {
            workspace_id: "orphan-id-1",
            repo_common_dir: gitCommonDir,
            worktree_path: path.join(repoDir, "deleted-wt"),
            slug: "feat-ghost",
            state: "active",
            slot: 0,
            ports: { web: 40000 },
            resources: {},
            routes: {},
            updated_at: new Date().toISOString(),
          },
        },
        updated_at: new Date().toISOString(),
      },
      { stateDir },
    );

    const res = await runDoctor({
      worktreePath: repoDir,
      registry: { stateDir },
      proxyManager: createUnusedPortlessManager(),
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    const orphanCheck = res.checks.find((c) => c.id === "git.registry.orphans");
    expect(orphanCheck?.severity).toBe("warn");
    expect(orphanCheck?.message).toContain("feat-ghost");
    expect(orphanCheck?.fix_hint).toContain("wtlane gc");
  });

  it("reuses M3 analyzeComposeFiles to report container_name errors, unmanaged ports, and volume policy", async () => {
    const repoDir = await makeTempDir("wtlane-doc-compose-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);
    await writeFile(path.join(repoDir, ".gitignore"), ".wtlane/\n.env.local\n", "utf8");

    await writeFile(
      path.join(repoDir, "docker-compose.yml"),
      `services:
  db:
    image: postgres:16-alpine
    container_name: fixed_db_container
    ports:
      - "5432:5432"
volumes:
  shared_data:
    external: true
`,
      "utf8",
    );

    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "compose-scan"
[proxy]
mode = "off"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
project_name_prefix = "wtlane_scan_"

[state.infra.volumes]
external_policy = "error"
`,
      "utf8",
    );

    const res = await runDoctor({
      worktreePath: repoDir,
      registry: { stateDir },
      proxyManager: createUnusedPortlessManager(),
      dockerRunner: async (_cmd, args) => {
        if (args[0] === "info") {
          return { stdout: "27.1.0\n", stderr: "" };
        }
        return { stdout: "v2.29.1\n", stderr: "" };
      },
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    const composeChecks = res.checks.filter((c) => c.category === "compose");
    expect(
      composeChecks.some(
        (c) => c.id.includes("hardcoded_container_name") && c.severity === "error",
      ),
    ).toBe(true);
    expect(
      composeChecks.some((c) => c.id.includes("unmanaged_host_port") && c.severity === "warn"),
    ).toBe(true);
    expect(
      composeChecks.some(
        (c) => c.id.includes("external_or_fixed_volume") && c.severity === "error",
      ),
    ).toBe(true);
  });

  it("scans package.json, Makefile, and pyproject.toml for hardcoded ports without false positives on $PORT", async () => {
    expect(findHardcodedPortsInCommand("next dev -p $PORT", "test")).toEqual([]);
    expect(findHardcodedPortsInCommand(`vite --port=\${PORT:-5173}`, "test")).toEqual([]);
    expect(findHardcodedPortsInCommand(`PORT=\${PORT:-3000} node server.js`, "test")).toEqual([]);
    expect(findHardcodedPortsInCommand("mkdir -p dist", "test")).toEqual([]);

    const repoDir = await makeTempDir("wtlane-doc-scripts-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);
    await writeFile(path.join(repoDir, ".gitignore"), ".wtlane/\n.env.local\n", "utf8");
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "scripts-scan"
[proxy]
mode = "off"
`,
      "utf8",
    );

    await writeFile(
      path.join(repoDir, "package.json"),
      JSON.stringify(
        {
          name: "scripts-scan",
          scripts: {
            dev: "next dev -p 3000",
            web: "vite --port=5173",
            safe: `PORT=\${PORT:-3000} vite --port $PORT`,
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      path.join(repoDir, "Makefile"),
      `# comment with --port 9999 ignored
dev:
\tPORT=8080 node api.mjs
safe:
\tPORT=\${PORT:-8080} node api.mjs
`,
      "utf8",
    );

    await writeFile(
      path.join(repoDir, "pyproject.toml"),
      `[project]
name = "demo"
version = "0.1.0"

[tool.poe.tasks]
serve = "uvicorn app.main:app --port 8000"
serve_safe = "uvicorn app.main:app --port \${PORT:-8000}"
`,
      "utf8",
    );

    const res = await runDoctor({
      worktreePath: repoDir,
      registry: { stateDir },
      proxyManager: createUnusedPortlessManager(),
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    const scriptWarns = res.checks.filter((c) => c.category === "scripts" && c.severity === "warn");
    expect(scriptWarns.length).toBe(4);
    expect(scriptWarns.map((w) => w.message).join("\n")).toContain("-p 3000");
    expect(scriptWarns.map((w) => w.message).join("\n")).toContain("--port=5173");
    expect(scriptWarns.map((w) => w.message).join("\n")).toContain("PORT=8080");
    expect(scriptWarns.map((w) => w.message).join("\n")).toContain("--port 8000");
    expect(scriptWarns.map((w) => w.message).join("\n")).not.toContain("9999");
  });

  it("checks PostgreSQL, Redis (with ACL fallback), SQLite, and Docker drivers while sanitizing credentials", async () => {
    const repoDir = await makeTempDir("wtlane-doc-drivers-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);
    await writeFile(path.join(repoDir, ".gitignore"), ".wtlane/\n.env.local\n", "utf8");
    await mkdir(path.join(repoDir, "data"), { recursive: true });
    await writeFile(path.join(repoDir, "data", "dev.db"), "sqlite-placeholder", "utf8");
    await writeFile(path.join(repoDir, "data", "dev.db-wal"), "non-empty-wal", "utf8");
    await writeFile(
      path.join(repoDir, "docker-compose.yml"),
      "services:\n  app:\n    image: alpine\n",
      "utf8",
    );

    await writeFile(
      path.join(repoDir, ".env"),
      [
        "DATABASE_URL=postgres://pguser:pg_super_secret@127.0.0.1:5432/app_tmpl",
        "REDIS_URL=redis://default:redis_super_secret@127.0.0.1:6379/0",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "drivers-check"
[proxy]
mode = "off"

[state.pg]
driver = "postgres"
strategy = "template"
template = "app_tmpl"

[state.cache]
driver = "redis"
db_range = [1, 15]

[state.local]
driver = "sqlite"
strategy = "copy"
source = "data/dev.db"
target = ".wtlane/dev.db"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
`,
      "utf8",
    );

    const fakePgFactory = (): PostgresClientLike => ({
      connect: async () => {},
      query: async (sql: string) => {
        if (sql.includes("SHOW server_version_num")) {
          return { rows: [{ server_version_num: "160004" }], rowCount: 1 };
        }
        if (sql.includes("pg_roles")) {
          return { rows: [{ rolsuper: false, rolcreatedb: true }], rowCount: 1 };
        }
        if (sql.includes("FROM pg_database")) {
          return { rows: [{ "?column?": 1 }], rowCount: 1 };
        }
        if (sql.includes("pg_stat_activity")) {
          return { rows: [{ active_count: 2 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      end: async () => {},
    });

    const fakeRedisFactory = (): DoctorRedisClientLike => ({
      connect: async () => {},
      ping: async () => "PONG",
      command: async (args) => {
        if (args[0] === "CONFIG") {
          throw new Error("NOPERM this user has no permissions to run the 'config|get' command");
        }
        return "OK";
      },
      close: async () => {},
    });

    const res = await runDoctor({
      worktreePath: repoDir,
      registry: { stateDir },
      proxyManager: createUnusedPortlessManager(),
      pgClientFactory: fakePgFactory,
      redisClientFactory: fakeRedisFactory,
      dockerRunner: async (_cmd, args) => {
        if (args[0] === "info") {
          return { stdout: "27.0.0\n", stderr: "" };
        }
        return { stdout: "v2.29.0\n", stderr: "" };
      },
      probeNodeSqlite: async () => true,
      probeSqliteCli: async () => false,
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("pg_super_secret");
    expect(serialized).not.toContain("redis_super_secret");

    expect(res.checks.find((c) => c.id === "drivers.pg.postgres.connect")?.message).toContain(
      "PG>=13",
    );
    expect(res.checks.find((c) => c.id === "drivers.pg.postgres.privileges")?.severity).toBe(
      "pass",
    );
    expect(res.checks.find((c) => c.id === "drivers.pg.postgres.template")?.severity).toBe("warn");

    expect(res.checks.find((c) => c.id === "drivers.cache.redis.connect")?.severity).toBe("pass");
    // Redis ACL restriction must degrade gracefully to warn instead of crashing.
    expect(res.checks.find((c) => c.id === "drivers.cache.redis.databases")?.severity).toBe("warn");

    expect(res.checks.find((c) => c.id === "drivers.local.sqlite.backup")?.severity).toBe("pass");
    expect(res.checks.find((c) => c.id === "drivers.docker.daemon")?.severity).toBe("pass");
    expect(res.checks.find((c) => c.id === "drivers.docker.compose_version")?.severity).toBe(
      "pass",
    );
    expect(res.hasErrors).toBe(false);
  });

  it("reports driver errors for PG<13 schema privilege loss, insufficient Redis databases, SQLite WAL without backup, Compose <2.20, and non-loopback DNS", async () => {
    const repoDir = await makeTempDir("wtlane-doc-drv-err-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);
    await writeFile(path.join(repoDir, ".gitignore"), ".wtlane/\n.env.local\n", "utf8");
    await writeFile(path.join(repoDir, "dev.db"), "sqlite", "utf8");
    await writeFile(path.join(repoDir, "dev.db-wal"), "wal-data", "utf8");
    await writeFile(
      path.join(repoDir, "docker-compose.yml"),
      "services:\n  app:\n    image: alpine\n",
      "utf8",
    );
    await writeFile(
      path.join(repoDir, ".env"),
      [
        "DATABASE_URL=postgres://user:secret_pg_pw@127.0.0.1:5432/mydb",
        "REDIS_URL=redis://:secret_redis_pw@127.0.0.1:6379/0",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "driver-errors"
[proxy]
mode = "auto"

[state.pg]
driver = "postgres"
strategy = "schema"

[state.cache]
driver = "redis"
db_range = [1, 15]

[state.local]
driver = "sqlite"
strategy = "copy"
source = "dev.db"
target = ".wtlane/dev.db"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
`,
      "utf8",
    );

    const res = await runDoctor({
      worktreePath: repoDir,
      registry: { stateDir },
      proxyManager: new ProxyManager({
        portless: new PortlessBackend({
          runner: async (_bin, args) => {
            if (args[0] === "--help") {
              return { exitCode: 0, stdout: "Commands: proxy alias", stderr: "" };
            }
            return {
              exitCode: 0,
              stdout: '{"running": true, "protocol": "https", "port": 443}',
              stderr: "",
            };
          },
        }),
      }),
      pgClientFactory: () => ({
        connect: async () => {},
        query: async (sql: string) => {
          if (sql.includes("SHOW server_version_num")) {
            return { rows: [{ server_version_num: "120018" }], rowCount: 1 };
          }
          if (sql.includes("has_database_privilege")) {
            return { rows: [{ can_create: false }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        end: async () => {},
      }),
      redisClientFactory: () => ({
        connect: async () => {},
        ping: async () => "PONG",
        command: async () => ["databases", "8"],
        close: async () => {},
      }),
      dockerRunner: async (_cmd, args) =>
        args[0] === "info"
          ? { stdout: "24.0.0\n", stderr: "" }
          : { stdout: "v2.19.1\n", stderr: "" },
      probeNodeSqlite: async () => false,
      probeSqliteCli: async () => false,
      probePortAvailable: async () => true,
      lookupLocalhost: async () => [{ address: "203.0.113.5", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("secret_pg_pw");
    expect(serialized).not.toContain("secret_redis_pw");

    expect(res.hasErrors).toBe(true);
    expect(res.checks.find((c) => c.id === "drivers.pg.postgres.connect")?.message).toContain(
      "3-step terminate+DROP fallback",
    );
    expect(res.checks.find((c) => c.id === "drivers.pg.postgres.privileges")?.severity).toBe(
      "error",
    );
    expect(res.checks.find((c) => c.id === "drivers.cache.redis.databases")?.severity).toBe(
      "error",
    );
    expect(res.checks.find((c) => c.id === "drivers.local.sqlite.backup")?.severity).toBe("error");
    expect(res.checks.find((c) => c.id === "drivers.docker.compose_version")?.severity).toBe(
      "error",
    );
    expect(res.checks.find((c) => c.id === "network.localhost_dns")?.severity).toBe("error");
  });

  it("checks proxy port conflict and degrades IPv6-unavailable loopback to warn", async () => {
    const repoDir = await makeTempDir("wtlane-doc-net-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);
    await writeFile(path.join(repoDir, ".gitignore"), ".wtlane/\n.env.local\n", "utf8");

    // Occupy an ephemeral TCP port on 127.0.0.1 to simulate a non-wtlane process holding proxy.port.
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen({ host: "127.0.0.1", port: 0 }, () => resolve());
    });
    const addr = blocker.address();
    const occupiedPort = addr && typeof addr === "object" ? addr.port : 0;

    try {
      await writeFile(
        path.join(repoDir, "wtlane.toml"),
        `version = 1
[project]
name = "proxy-conflict"
[proxy]
mode = "builtin"
port = ${occupiedPort}
`,
        "utf8",
      );

      const res = await runDoctor({
        worktreePath: repoDir,
        registry: { stateDir },
        proxyManager: createUnusedPortlessManager(),
        lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
        probeLoopbackBind: async (host) =>
          host === "::1"
            ? { ok: false, error: "EADDRNOTAVAIL: address not available ::1" }
            : { ok: true },
      });

      expect(res.hasErrors).toBe(true);
      expect(res.checks.find((c) => c.id === "proxy.port_conflict")?.severity).toBe("error");
      expect(res.checks.find((c) => c.id === "network.loopback_ipv4")?.severity).toBe("pass");
      const ipv6Check = res.checks.find((c) => c.id === "network.loopback_ipv6");
      expect(ipv6Check?.severity).toBe("warn");
      expect(ipv6Check?.message).toContain("IPv4-only");
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("emits a strict --json envelope on stdout and returns non-zero exit code on unfixed errors", async () => {
    const repoDir = await makeTempDir("wtlane-doc-cli-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);

    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "cli-doc"
[env]
output_mode = "file"
target = ".env.wtlane"
[proxy]
mode = "off"
`,
      "utf8",
    );

    const runCliDoctor = async (args: string[]) => {
      let stdout = "";
      let stderr = "";
      let exitCode: number | undefined;
      const program = createProgram({
        cwd: repoDir,
        stateDir,
        stdout: (m) => {
          stdout += m;
        },
        stderr: (m) => {
          stderr += m;
        },
        onExitCode: (c) => {
          exitCode = c;
        },
      });
      await program.parseAsync(["node", "wtlane", "doctor", ...args]);
      return { stdout, stderr, exitCode };
    };

    const failRun = await runCliDoctor(["--json"]);
    expect(failRun.exitCode).toBe(EXIT_ERROR);
    expect(failRun.stderr).toBe("");
    const failEnv = JSON.parse(failRun.stdout) as JsonEnvelope<{
      checks: DoctorCheck[];
      summary: { error: number; fixed: number };
    }>;
    expect(failEnv.ok).toBe(false);
    expect(failEnv.command).toBe("doctor");
    expect(failEnv.error?.code).toBe("DOCTOR_CHECKS_FAILED");
    expect(failEnv.data?.summary.error).toBeGreaterThan(0);

    const fixRun = await runCliDoctor(["--fix", "--json"]);
    expect(fixRun.exitCode).toBe(EXIT_OK);
    expect(fixRun.stderr).toBe("");
    const fixEnv = JSON.parse(fixRun.stdout) as JsonEnvelope<{
      checks: DoctorCheck[];
      summary: { error: number; fixed: number };
    }>;
    expect(fixEnv.ok).toBe(true);
    expect(fixEnv.command).toBe("doctor");
    expect(fixEnv.data?.summary.error).toBe(0);
    expect(fixEnv.data?.summary.fixed).toBe(2);
  });

  it("handles non-ENOENT script/SQLite errors, base_files path security violations, and sanitizes host Compose env", async () => {
    const repoDir = await makeTempDir("wtlane-doc-resilience-");
    const stateDir = await makeTempDir("wtlane-doc-state-");
    await initGitRepo(repoDir);
    await writeFile(path.join(repoDir, ".gitignore"), ".wtlane/\n.env.local\n", "utf8");

    // 1. Create a directory named `package.json` so readFile triggers non-ENOENT `EISDIR`.
    await mkdir(path.join(repoDir, "package.json"), { recursive: true });
    // 2. Create a regular file named `not-a-dir` so `stat("not-a-dir/dev.db")` triggers non-ENOENT `ENOTDIR`.
    await writeFile(path.join(repoDir, "not-a-dir"), "blocking file\n", "utf8");
    await writeFile(
      path.join(repoDir, "docker-compose.yml"),
      "services:\n  app:\n    image: alpine\n",
      "utf8",
    );

    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "resilience-test"

[env]
base_files = ["../outside-escape.env"]
output_mode = "file"
target = ".env.local"

[proxy]
mode = "off"

[state.local]
driver = "sqlite"
strategy = "copy"
source = "not-a-dir/dev.db"
target = ".wtlane/dev.db"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]
`,
      "utf8",
    );

    const capturedDockerEnvs: Array<NodeJS.ProcessEnv | undefined> = [];

    const res = await runDoctor({
      worktreePath: repoDir,
      registry: { stateDir },
      env: {
        ...process.env,
        COMPOSE_FILE: "/tmp/evil-compose.yml",
        COMPOSE_PATH_SEPARATOR: ";",
        COMPOSE_PROFILES: "evil",
        COMPOSE_ENV_FILES: "/tmp/evil.env",
      },
      proxyManager: createUnusedPortlessManager(),
      dockerRunner: async (_cmd, args, opts) => {
        capturedDockerEnvs.push(opts?.env);
        return args[0] === "info"
          ? { stdout: "27.0.0\n", stderr: "" }
          : { stdout: "v2.29.0\n", stderr: "" };
      },
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });

    // Non-ENOENT script error produces a warn check without crashing doctor.
    expect(res.checks.find((c) => c.id === "scripts.package_json.read_error")?.severity).toBe(
      "warn",
    );

    // base_files EnvPathSecurityError produces drivers.base_env error while remaining checks still run.
    expect(res.checks.find((c) => c.id === "drivers.base_env")?.severity).toBe("error");

    // SQLite non-ENOENT stat error (ENOTDIR) produces drivers.local.sqlite.source error without crashing.
    expect(res.checks.find((c) => c.id === "drivers.local.sqlite.source")?.severity).toBe("error");

    // Remaining driver, proxy, and network checks all ran cleanly.
    expect(res.checks.find((c) => c.id === "drivers.docker.daemon")?.severity).toBe("pass");
    expect(res.checks.find((c) => c.id === "drivers.docker.compose_version")?.severity).toBe(
      "pass",
    );
    expect(res.checks.find((c) => c.id === "network.loopback_ipv4")?.severity).toBe("pass");

    // Host Compose control env vars were stripped before invoking docker / docker compose
    // (across both driver checks and runGc dry-run label scanning).
    expect(capturedDockerEnvs.length).toBeGreaterThanOrEqual(2);
    for (const env of capturedDockerEnvs) {
      expect(env?.COMPOSE_FILE).toBeUndefined();
      expect(env?.COMPOSE_PATH_SEPARATOR).toBeUndefined();
      expect(env?.COMPOSE_PROFILES).toBeUndefined();
      expect(env?.COMPOSE_ENV_FILES).toBeUndefined();
    }
  });
});
