import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseWtlaneConfig } from "../../src/config/index.js";
import {
  assertPrimaryFuse,
  evaluatePrimaryFuse,
  PrimaryFuseError,
  sanitizeUrlCredentials,
} from "../../src/core/index.js";

describe("primary database & compose safety fuse", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "wtlane-fuse-test-"));
    tempDirs.push(dir);
    return dir;
  }

  const defaultConfig = parseWtlaneConfig(`
version = 1

[project]
name = "fuse-app"
`);

  it("trips on equivalent PostgreSQL targets across localhost/127.0.0.1/::1, default port, schema, and split PG vars without leaking passwords", async () => {
    const secretPw = "SuperSecretPgPass_999";
    const primaryEnv = {
      DATABASE_URL: `postgres://admin:${secretPw}@localhost/myapp`,
    };

    const equivalentCandidates: Record<string, string>[] = [
      { DATABASE_URL: `postgresql://other:${secretPw}@127.0.0.1:5432/myapp` },
      { DATABASE_URL: `postgres://admin:${secretPw}@[::1]:5432/myapp?schema=public` },
      {
        DATABASE_URL: `postgres://admin:${secretPw}@127.0.0.1/myapp?options=-c%20search_path%3Dpublic`,
      },
      { PGHOST: "127.0.0.1", PGPORT: "5432", PGDATABASE: "myapp" },
      { PGHOST: "::1", PGDATABASE: "myapp", PGOPTIONS: "-c search_path=public" },
    ];

    for (const candidateEnv of equivalentCandidates) {
      let caught: unknown;
      try {
        await assertPrimaryFuse({
          config: defaultConfig,
          isPrimary: false,
          primaryWorktreePath: "/repo/main",
          worktreePath: "/repo/wt-feat",
          primaryEnv,
          candidateEnv,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(PrimaryFuseError);
      const err = caught as PrimaryFuseError;
      expect(err.violations[0]?.kind).toBe("postgres");
      expect(err.message).not.toContain(secretPw);
      expect(JSON.stringify(err.violations)).not.toContain(secretPw);
    }

    // Isolated database name or isolated search_path / schema MUST pass.
    const isolatedCandidates: Record<string, string>[] = [
      { DATABASE_URL: `postgres://admin:${secretPw}@localhost:5432/wtlane_feat` },
      { DATABASE_URL: `postgres://admin:${secretPw}@localhost:5432/myapp?schema=wtlane_feat` },
      {
        DATABASE_URL: `postgres://admin:${secretPw}@localhost:5432/myapp?options=-c%20search_path%3Dwtlane_feat`,
      },
      { PGHOST: "localhost", PGDATABASE: "myapp", PGOPTIONS: "-c search_path=wtlane_feat" },
    ];

    for (const candidateEnv of isolatedCandidates) {
      const res = await evaluatePrimaryFuse({
        config: defaultConfig,
        isPrimary: false,
        primaryWorktreePath: "/repo/main",
        worktreePath: "/repo/wt-feat",
        primaryEnv,
        candidateEnv,
      });
      expect(res.blocked).toBe(false);
      expect(res.violations).toHaveLength(0);
    }
  });

  it("trips on equivalent Redis targets across loopback hosts, default port 6379, and default DB 0 without leaking passwords", async () => {
    const redisSecret = "RedisSecretToken_777";
    const primaryEnv = {
      REDIS_URL: `redis://:${redisSecret}@localhost`,
    };

    const equivalentCandidates: Record<string, string>[] = [
      { REDIS_URL: `redis://:${redisSecret}@127.0.0.1:6379/0` },
      { REDIS_URL: `rediss://default:${redisSecret}@[::1]:6379?db=0` },
      { REDIS_HOST: "127.0.0.1", REDIS_PORT: "6379", REDIS_DB: "0" },
      { REDIS_HOST: "localhost" },
    ];

    for (const candidateEnv of equivalentCandidates) {
      let caught: unknown;
      try {
        await assertPrimaryFuse({
          config: defaultConfig,
          isPrimary: false,
          primaryWorktreePath: "/repo/main",
          worktreePath: "/repo/wt-feat",
          primaryEnv,
          candidateEnv,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(PrimaryFuseError);
      const err = caught as PrimaryFuseError;
      expect(err.violations[0]?.kind).toBe("redis");
      expect(err.message).not.toContain(redisSecret);
    }

    // Isolated DB index passes.
    const isolated = await evaluatePrimaryFuse({
      config: defaultConfig,
      isPrimary: false,
      primaryWorktreePath: "/repo/main",
      worktreePath: "/repo/wt-feat",
      primaryEnv,
      candidateEnv: { REDIS_URL: `redis://:${redisSecret}@127.0.0.1:6379/4` },
    });
    expect(isolated.blocked).toBe(false);
  });

  it("trips on equivalent SQLite paths including relative paths, absolute paths, and symlinks while ignoring :memory:", async () => {
    const root = await makeTempDir();
    const primaryDir = path.join(root, "primary");
    const linkedDir = path.join(root, "linked");
    const primaryDb = path.join(primaryDir, "dev.db");
    const symlinkDb = path.join(linkedDir, "linked-pointer.db");

    await writeFile(path.join(root, ".keep"), "", "utf8");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(primaryDir, { recursive: true });
    await mkdir(linkedDir, { recursive: true });
    await writeFile(primaryDb, "sqlite-bytes", "utf8");
    await symlink(primaryDb, symlinkDb);

    // 1. Relative path in linked pointing back to primary's dev.db
    const relTrip = await evaluatePrimaryFuse({
      config: defaultConfig,
      isPrimary: false,
      primaryWorktreePath: primaryDir,
      worktreePath: linkedDir,
      primaryEnv: { DATABASE_URL: "file:./dev.db" },
      candidateEnv: { DATABASE_URL: "file:../primary/dev.db" },
    });
    expect(relTrip.blocked).toBe(true);
    expect(relTrip.violations[0]?.kind).toBe("sqlite");

    // 2. Symlink in linked pointing to primary's dev.db
    const symlinkTrip = await evaluatePrimaryFuse({
      config: defaultConfig,
      isPrimary: false,
      primaryWorktreePath: primaryDir,
      worktreePath: linkedDir,
      primaryEnv: { SQLITE_PATH: "./dev.db" },
      candidateEnv: { SQLITE_PATH: "./linked-pointer.db" },
    });
    expect(symlinkTrip.blocked).toBe(true);
    expect(symlinkTrip.violations[0]?.kind).toBe("sqlite");

    // 3. Absolute sqlite:// URL pointing to same file
    const absTrip = await evaluatePrimaryFuse({
      config: defaultConfig,
      isPrimary: false,
      primaryWorktreePath: primaryDir,
      worktreePath: linkedDir,
      primaryEnv: { DATABASE_URL: `sqlite://${primaryDb}` },
      candidateEnv: { DATABASE_URL: `file:${primaryDb}` },
    });
    expect(absTrip.blocked).toBe(true);

    // 4. Relative path resolving inside linkedDir (different file) -> SAFE
    const isolated = await evaluatePrimaryFuse({
      config: defaultConfig,
      isPrimary: false,
      primaryWorktreePath: primaryDir,
      worktreePath: linkedDir,
      primaryEnv: { DATABASE_URL: "file:./dev.db" },
      candidateEnv: { DATABASE_URL: "file:./dev.db" },
    });
    expect(isolated.blocked).toBe(false);

    // 5. :memory: -> skipped / SAFE
    const mem = await evaluatePrimaryFuse({
      config: defaultConfig,
      isPrimary: false,
      primaryWorktreePath: primaryDir,
      worktreePath: linkedDir,
      primaryEnv: { DATABASE_URL: "sqlite://:memory:" },
      candidateEnv: { DATABASE_URL: "sqlite://:memory:" },
    });
    expect(mem.blocked).toBe(false);
  });

  it("trips on missing or primary-matching COMPOSE_PROJECT_NAME when docker-compose is in use", async () => {
    const composeConfig = parseWtlaneConfig(`
version = 1
[project]
name = "compose-app"
[state.infra]
driver = "docker-compose"
`);

    // Missing COMPOSE_PROJECT_NAME in linked worktree
    const missing = await evaluatePrimaryFuse({
      config: composeConfig,
      isPrimary: false,
      primaryWorktreePath: "/repos/acme-main",
      worktreePath: "/repos/acme-wt1",
      primaryEnv: {},
      candidateEnv: {},
    });
    expect(missing.blocked).toBe(true);
    expect(missing.violations[0]?.kind).toBe("docker-compose");

    // Matching primary directory basename
    const matchingDir = await evaluatePrimaryFuse({
      config: composeConfig,
      isPrimary: false,
      primaryWorktreePath: "/repos/acme-main",
      worktreePath: "/repos/acme-wt1",
      primaryEnv: {},
      candidateEnv: { COMPOSE_PROJECT_NAME: "acme-main" },
    });
    expect(matchingDir.blocked).toBe(true);

    // Matching explicit primary COMPOSE_PROJECT_NAME
    const matchingExplicit = await evaluatePrimaryFuse({
      config: defaultConfig,
      isPrimary: false,
      primaryWorktreePath: "/repos/acme-main",
      worktreePath: "/repos/acme-wt1",
      primaryEnv: { COMPOSE_PROJECT_NAME: "acme_dev" },
      candidateEnv: { COMPOSE_PROJECT_NAME: "acme_dev" },
    });
    expect(matchingExplicit.blocked).toBe(true);

    // Distinct isolated COMPOSE_PROJECT_NAME -> SAFE
    const isolated = await evaluatePrimaryFuse({
      config: composeConfig,
      isPrimary: false,
      primaryWorktreePath: "/repos/acme-main",
      worktreePath: "/repos/acme-wt1",
      primaryEnv: { COMPOSE_PROJECT_NAME: "acme_dev" },
      candidateEnv: { COMPOSE_PROJECT_NAME: "wtlane_acme_wt1" },
    });
    expect(isolated.blocked).toBe(false);
  });

  it("does not fuse primary worktree or when protect_main_db = false, and emits warnings with allowPrimaryState", async () => {
    const sameDbEnv = { DATABASE_URL: "postgres://u:secret@localhost:5432/app" };

    // Primary worktree is exempt.
    const primaryRes = await evaluatePrimaryFuse({
      config: defaultConfig,
      isPrimary: true,
      primaryWorktreePath: "/repo/main",
      worktreePath: "/repo/main",
      primaryEnv: sameDbEnv,
      candidateEnv: sameDbEnv,
    });
    expect(primaryRes.blocked).toBe(false);

    // protect_main_db = false disables fuse.
    const disabledConfig = parseWtlaneConfig(`
version = 1
[project]
name = "disabled"
[env]
protect_main_db = false
`);
    const disabledRes = await evaluatePrimaryFuse({
      config: disabledConfig,
      isPrimary: false,
      primaryWorktreePath: "/repo/main",
      worktreePath: "/repo/wt",
      primaryEnv: sameDbEnv,
      candidateEnv: sameDbEnv,
    });
    expect(disabledRes.blocked).toBe(false);

    // allowPrimaryState bypasses with sanitized warnings.
    const bypassed = await evaluatePrimaryFuse({
      config: defaultConfig,
      isPrimary: false,
      primaryWorktreePath: "/repo/main",
      worktreePath: "/repo/wt",
      primaryEnv: sameDbEnv,
      candidateEnv: sameDbEnv,
      allowPrimaryState: true,
    });
    expect(bypassed.blocked).toBe(false);
    expect(bypassed.violations).toHaveLength(1);
    expect(bypassed.warnings).toHaveLength(1);
    expect(bypassed.warnings[0]).toContain("--unsafe-allow-primary-state");
    expect(bypassed.warnings[0]).not.toContain("secret");

    expect(sanitizeUrlCredentials("postgres://user:topsecret@localhost:5432/db?token=abc")).toBe(
      "postgres://localhost:5432/db?token=***",
    );
  });
});
