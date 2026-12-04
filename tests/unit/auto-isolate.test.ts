import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { loadWtlaneConfig } from "../../src/config/index.js";
import {
  assertPrimaryFuse,
  PRIMARY_FUSE_REPO_HINT,
  PRIMARY_FUSE_SIDECAR_HINT,
  PrimaryFuseError,
  runInit,
} from "../../src/core/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

describe("P0-1: wtlane init --auto-isolate & PrimaryFuseError recovery guidance", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(raw);
    return realpath(raw);
  }

  async function initRepo(repoDir: string, files: Record<string, string>): Promise<string> {
    await mkdir(repoDir, { recursive: true });
    await git(repoDir, ["init", "-b", "main"]);
    for (const [relPath, content] of Object.entries(files)) {
      const full = path.join(repoDir, relPath);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
    }
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);
    return realpath(repoDir);
  }

  it("auto-isolates Postgres + Redis in global sidecar mode without leaking plaintext credentials or dirtying git", async () => {
    const root = await makeTempDir("wtlane-auto-iso-pg-redis-");
    const configDir = path.join(root, "xdg-config");
    const pgPassword = "UltraSecretPgPassword_918273";
    const redisPassword = "UltraSecretRedisToken_564738";
    const pgHost = "pg-internal-host.example.local";

    const repoDir = await initRepo(path.join(root, "fullstack-pg"), {
      "README.md": "# demo\n",
      ".gitignore": ".env\n.env.local\n",
    });
    await writeFile(
      path.join(repoDir, ".env"),
      [
        `DATABASE_URL=postgres://pgadmin:${pgPassword}@${pgHost}:5432/prod_dev`,
        `REDIS_URL=rediss://default:${redisPassword}@redis-internal.local:6380/0`,
      ].join("\n"),
      "utf8",
    );

    const initRes = await runInit({
      cwd: repoDir,
      global: true,
      autoIsolate: true,
      configDir,
      env: { WTLANE_CONFIG_DIR: configDir },
    });

    expect(initRes.configSource).toBe("sidecar");
    expect(initRes.artifactStorage).toBe("state-dir");
    expect(initRes.autoIsolated).toBe(true);
    expect(initRes.isolatedStates).toEqual([
      { stateName: "db", driver: "postgres", strategy: "schema", urlEnv: "DATABASE_URL" },
      { stateName: "cache", driver: "redis", strategy: "db-index", urlEnv: "REDIS_URL" },
    ]);

    // Zero repo pollution
    expect(await git(repoDir, ["status", "--porcelain"])).toBe("");

    // Generated TOML must parse cleanly via loadWtlaneConfig / Zod schema
    const rawToml = await readFile(initRes.configPath, "utf8");
    const loaded = await loadWtlaneConfig(initRes.configPath);
    expect(loaded.state.db).toMatchObject({
      driver: "postgres",
      strategy: "schema",
      url_env: "DATABASE_URL",
    });
    expect(loaded.state.cache).toMatchObject({
      driver: "redis",
      mode: "db-index",
      url_env: "REDIS_URL",
    });

    // Strict security: NEVER write plaintext credentials, passwords, or real URLs to TOML!
    expect(rawToml).not.toContain(pgPassword);
    expect(rawToml).not.toContain(redisPassword);
    expect(rawToml).not.toContain(pgHost);
    expect(rawToml).not.toContain("redis-internal.local");
    expect(rawToml).not.toContain("postgres://");
    expect(rawToml).not.toContain("rediss://");

    // Existing file protection: re-running without --force must fail with FILE_EXISTS
    await expect(
      runInit({
        cwd: repoDir,
        global: true,
        autoIsolate: true,
        configDir,
        env: { WTLANE_CONFIG_DIR: configDir },
      }),
    ).rejects.toMatchObject({ code: "FILE_EXISTS" });

    // With --force: overwrites cleanly
    const forced = await runInit({
      cwd: repoDir,
      global: true,
      autoIsolate: true,
      force: true,
      configDir,
      env: { WTLANE_CONFIG_DIR: configDir },
    });
    expect(forced.overwritten).toBe(true);
  });

  it("auto-isolates SQLite in both global sidecar mode and local wtlane.toml mode with valid target handling", async () => {
    const root = await makeTempDir("wtlane-auto-iso-sqlite-");
    const configDir = path.join(root, "xdg-config");

    const repoDir = await initRepo(path.join(root, "sqlite-app"), {
      "README.md": "# sqlite\n",
      "prisma/dev.db": "fake-sqlite",
      ".gitignore": ".env\nwtlane.toml\n",
    });
    await writeFile(path.join(repoDir, ".env"), "DATABASE_URL=file:./prisma/dev.db\n", "utf8");

    // 1. Global sidecar mode (omits target -> state-dir storage, zero repo pollution)
    const globalRes = await runInit({
      cwd: repoDir,
      global: true,
      autoIsolate: true,
      configDir,
      env: { WTLANE_CONFIG_DIR: configDir },
    });
    const globalCfg = await loadWtlaneConfig(globalRes.configPath);
    expect(globalCfg.state.db).toMatchObject({
      driver: "sqlite",
      strategy: "copy",
      source: "prisma/dev.db",
      url_env: "DATABASE_URL",
    });
    expect(
      globalCfg.state.db?.driver === "sqlite" ? globalCfg.state.db.target : "unexpected",
    ).toBeUndefined();
    expect(await git(repoDir, ["status", "--porcelain"])).toBe("");

    // 2. Local repo mode (includes explicit .wtlane/db.sqlite target so SqliteDriver works in worktree mode)
    const localRes = await runInit({
      cwd: repoDir,
      global: false,
      autoIsolate: true,
    });
    const localCfg = await loadWtlaneConfig(localRes.configPath);
    expect(localCfg.state.db).toMatchObject({
      driver: "sqlite",
      strategy: "copy",
      source: "prisma/dev.db",
      target: ".wtlane/db.sqlite",
      url_env: "DATABASE_URL",
    });

    // Existing file protection in local mode
    await expect(
      runInit({
        cwd: repoDir,
        global: false,
        autoIsolate: true,
      }),
    ).rejects.toMatchObject({ code: "FILE_EXISTS" });

    const localForced = await runInit({
      cwd: repoDir,
      global: false,
      autoIsolate: true,
      force: true,
    });
    expect(localForced.overwritten).toBe(true);
  });

  it("handles .env.local Postgres signals and deduplicates combined Postgres + SQLite + Redis cleanly", async () => {
    const root = await makeTempDir("wtlane-auto-iso-multi-");
    const configDir = path.join(root, "xdg-config");
    const pgPw = "EnvLocalPgSecret_4455";

    const repoDir = await initRepo(path.join(root, "multi-db"), {
      "README.md": "# multi\n",
      "data/local.sqlite": "bytes",
      ".gitignore": ".env\n.env.local\n",
    });
    await writeFile(
      path.join(repoDir, ".env.local"),
      [
        `POSTGRES_URL=postgresql://dev:${pgPw}@127.0.0.1:5432/main_app`,
        "SQLITE_PATH=data/local.sqlite",
        "REDIS_URL=redis://127.0.0.1:6379/0",
      ].join("\n"),
      "utf8",
    );

    const res = await runInit({
      cwd: repoDir,
      global: true,
      autoIsolate: true,
      configDir,
      env: { WTLANE_CONFIG_DIR: configDir },
    });
    const raw = await readFile(res.configPath, "utf8");
    const loaded = await loadWtlaneConfig(res.configPath);

    expect(loaded.env.base_files).toEqual([".env", ".env.local"]);
    expect(loaded.state.db).toMatchObject({
      driver: "postgres",
      strategy: "schema",
      url_env: "POSTGRES_URL",
    });
    expect(loaded.state.local).toMatchObject({
      driver: "sqlite",
      strategy: "copy",
      source: "data/local.sqlite",
      url_env: "SQLITE_PATH",
    });
    expect(loaded.state.cache).toMatchObject({
      driver: "redis",
      mode: "db-index",
      url_env: "REDIS_URL",
    });
    expect(raw).not.toContain(pgPw);
  });

  it("recommends `wtlane init --global --auto-isolate` first in Zero-Config PrimaryFuseError and keeps repo-mode guidance distinct", async () => {
    const config = await loadWtlaneConfig(
      await (async () => {
        const dir = await makeTempDir("wtlane-fuse-cfg-");
        const p = path.join(dir, "wtlane.toml");
        await writeFile(p, 'version = 1\n[project]\nname = "fuse-hint"\n', "utf8");
        return p;
      })(),
    );

    const sharedEnv = {
      DATABASE_URL: "postgres://user:secretpw@127.0.0.1:5432/app_main",
    };

    let zeroErr: unknown;
    try {
      await assertPrimaryFuse({
        config,
        isPrimary: false,
        primaryWorktreePath: "/repo/main",
        worktreePath: "/repo/wt-feat",
        primaryEnv: sharedEnv,
        candidateEnv: sharedEnv,
        configSource: "zero-config",
      });
    } catch (error) {
      zeroErr = error;
    }

    expect(zeroErr).toBeInstanceOf(PrimaryFuseError);
    const zf = zeroErr as PrimaryFuseError;
    expect(zf.message).toContain(PRIMARY_FUSE_SIDECAR_HINT);
    expect(zf.message).toContain("wtlane init --global --auto-isolate");
    expect(zf.nextSteps[0]).toBe("wtlane init --global --auto-isolate");
    expect(zf.message).not.toContain("secretpw");

    let repoErr: unknown;
    try {
      await assertPrimaryFuse({
        config,
        isPrimary: false,
        primaryWorktreePath: "/repo/main",
        worktreePath: "/repo/wt-feat",
        primaryEnv: sharedEnv,
        candidateEnv: sharedEnv,
        configSource: "repo",
      });
    } catch (error) {
      repoErr = error;
    }

    expect(repoErr).toBeInstanceOf(PrimaryFuseError);
    const rf = repoErr as PrimaryFuseError;
    expect(rf.message).toContain(PRIMARY_FUSE_REPO_HINT);
    expect(rf.message).not.toContain("wtlane init --global");
  });
});
