import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runDoctor } from "../../src/core/doctor.js";
import { runGc } from "../../src/core/gc.js";
import { acquireFileLock } from "../../src/core/lock.js";
import { readTailLines } from "../../src/core/log-rotator.js";
import { runDown, runUp } from "../../src/core/orchestrator.js";
import {
  buildHiddenTemplateDbName,
  cleanupRepoHiddenTemplateDbs,
} from "../../src/core/pg-template-cache.js";
import { readRegistry, updateRegistry } from "../../src/core/registry.js";
import { detectWorktree } from "../../src/core/worktree.js";
import { type PostgresClientLike, PostgresDriver } from "../../src/drivers/postgres.js";
import { DriverRegistry } from "../../src/drivers/registry.js";
import {
  hasInlineSecretInCommandArgs,
  redactCommandDisplay,
  redactTextLine,
} from "../../src/utils/redact.js";
import { createNoopProxyManager } from "../helpers/noop-proxy.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initRepoWithTwoLinkedWorktrees(prefix: string): Promise<{
  root: string;
  mainRepo: string;
  wt1: string;
  wt2: string;
}> {
  const root = await makeTempDir(prefix);
  const mainRepo = path.join(root, "repo-main");
  const wt1 = path.join(root, "repo-wt1");
  const wt2 = path.join(root, "repo-wt2");
  await mkdir(mainRepo, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: mainRepo });
  await execFileAsync("git", ["config", "user.email", "r2@wtlane.dev"], { cwd: mainRepo });
  await execFileAsync("git", ["config", "user.name", "wtlane-r2"], { cwd: mainRepo });
  await writeFile(path.join(mainRepo, "README.md"), "# r2\n");
  await execFileAsync("git", ["add", "."], { cwd: mainRepo });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: mainRepo });
  await execFileAsync("git", ["worktree", "add", "-b", "feat/one", wt1], { cwd: mainRepo });
  await execFileAsync("git", ["worktree", "add", "-b", "feat/two", wt2], { cwd: mainRepo });
  return { root, mainRepo, wt1, wt2 };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("PR #33 Reviewer Round 2 — 1 P0 + 2 P1 + 3 P2 Regressions", () => {
  describe("P0: Boolean CLI flags never swallow secret flags, 2-round idempotency & ReDoS immunity", () => {
    it("scrubs secrets after boolean flags (--verbose, --silent, --dry-run) directly and inside bash -c with strict 2-round idempotency", () => {
      const cases: Array<{ cmd: string; args: string[]; secret: string; rawLine: string }> = [
        {
          cmd: "node",
          args: ["app.js", "--verbose", "--db-password", "Secret123"],
          secret: "Secret123",
          rawLine: "node app.js --verbose --db-password Secret123",
        },
        {
          cmd: "bash",
          args: ["-c", "node app.js --verbose --db-password Secret123"],
          secret: "Secret123",
          rawLine: 'bash -c "node app.js --verbose --db-password Secret123"',
        },
        {
          cmd: "myapp",
          args: ["--silent", "--password=Secret123"],
          secret: "Secret123",
          rawLine: "myapp --silent --password=Secret123",
        },
        {
          cmd: "bash",
          args: ["-c", "myapp --silent --password=Secret123"],
          secret: "Secret123",
          rawLine: 'bash -c "myapp --silent --password=Secret123"',
        },
        {
          cmd: "cli",
          args: ["--dry-run", "-token", "SecretTok"],
          secret: "SecretTok",
          rawLine: "cli --dry-run -token SecretTok",
        },
        {
          cmd: "bash",
          args: ["-c", "cli --dry-run -token SecretTok"],
          secret: "SecretTok",
          rawLine: 'bash -c "cli --dry-run -token SecretTok"',
        },
        {
          cmd: "curl",
          args: ["-u", "admin:CurlPass99", "https://example.com"],
          secret: "CurlPass99",
          rawLine: "curl -u admin:CurlPass99 https://example.com",
        },
        {
          cmd: "curl",
          args: ["-uadmin:CurlPass98", "https://example.com"],
          secret: "CurlPass98",
          rawLine: "curl -uadmin:CurlPass98 https://example.com",
        },
      ];

      for (const c of cases) {
        expect(hasInlineSecretInCommandArgs(c.cmd, c.args)).toBe(true);

        const cmdPass1 = redactCommandDisplay(c.cmd, c.args);
        expect(cmdPass1).not.toContain(c.secret);
        expect(cmdPass1).toContain("[REDACTED]");
        expect(cmdPass1).not.toContain("[REDACTED]]");
        expect(redactTextLine(cmdPass1)).toBe(cmdPass1);

        const linePass1 = redactTextLine(c.rawLine);
        const linePass2 = redactTextLine(linePass1);
        expect(linePass1).not.toContain(c.secret);
        expect(linePass1).toContain("[REDACTED]");
        expect(linePass1).not.toContain("[REDACTED]]");
        expect(linePass2).toBe(linePass1);
      }
    });

    it("completes CURL_USER_FLAG_PATTERN redaction on pathological colon input in < 50ms (O(n) ReDoS immunity)", () => {
      const pathological = `-u "${":".repeat(20_000)}`;
      const t0 = performance.now();
      const out = redactTextLine(pathological);
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(50);
      expect(typeof out).toBe("string");
    });
  });

  describe("P1: Authorization generic schemes (Token / Digest / AWS4) & readTailLines gap/UTF-8 safety", () => {
    it("redacts Token, Digest, and AWS4-HMAC-SHA256 Authorization headers cleanly with zero plaintext leak and 2-round idempotency", () => {
      const tokenLine = "Authorization: Token tok_secret_123";
      const tokenPass1 = redactTextLine(tokenLine);
      expect(tokenPass1).toBe("Authorization: Token [REDACTED]");
      expect(redactTextLine(tokenPass1)).toBe(tokenPass1);

      const digestLine = 'Authorization: Digest username="alice", realm="api", response="deadbeef"';
      const digestPass1 = redactTextLine(digestLine);
      expect(digestPass1).toBe("Authorization: Digest [REDACTED]");
      expect(digestPass1).not.toContain("deadbeef");
      expect(digestPass1).not.toContain("alice");
      expect(redactTextLine(digestPass1)).toBe(digestPass1);

      const aws4Line =
        "Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20260101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=abcdef123456";
      const aws4Pass1 = redactTextLine(aws4Line);
      expect(aws4Pass1).toBe("Authorization: AWS4-HMAC-SHA256 [REDACTED]");
      expect(aws4Pass1).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(aws4Pass1).not.toContain("abcdef123456");
      expect(redactTextLine(aws4Pass1)).toBe(aws4Pass1);
    });

    it("never splices rotated .log.1 across a bounded active-file truncation gap and skips UTF-8 continuation bytes without U+FFFD", async () => {
      const dir = await makeTempDir("wtl-r2-tail-");

      // 1. Active .log > 64KB window with only 2 trailing lines after window truncation + rotated .log.1
      const gapLog = path.join(dir, "gap.log");
      await writeFile(`${gapLog}.1`, "ancient-rotated-line-1\nancient-rotated-line-2\n", {
        mode: 0o600,
      });
      await writeFile(gapLog, `${"A".repeat(80 * 1024)}\nrecent-line-1\nrecent-line-2\n`, {
        mode: 0o600,
      });
      const gapRes = await readTailLines(gapLog, 5);
      expect(gapRes.rotatedExists).toBe(true);
      expect(gapRes.lines).toEqual(["recent-line-1", "recent-line-2"]);
      expect(gapRes.lines.join("\n")).not.toContain("ancient-rotated");

      // 2. Single 90KB line with zero newlines composed of 3-byte UTF-8 chars ("中")
      // 64KB = 65536 bytes; 65536 % 3 === 1, so naive Buffer slice lands mid-codepoint!
      const utf8Log = path.join(dir, "utf8.log");
      await writeFile(utf8Log, "中".repeat(30_000), { mode: 0o600 });
      const utf8Res = await readTailLines(utf8Log, 5);
      expect(utf8Res.exists).toBe(true);
      expect(utf8Res.lines).toHaveLength(1);
      expect(utf8Res.lines[0]).not.toContain("\uFFFD");
      expect(utf8Res.lines[0]?.startsWith("中")).toBe(true);
      expect(utf8Res.lines[0]?.endsWith("中")).toBe(true);
    });
  });

  describe("P1: Unregistered down preserves active hidden templates & GC 0-orphan cleans orphan hidden templates with advisory lock", () => {
    it("preserves hidden template cache when an unregistered worktree runs down while another lane is active, and cleans it on GC even with 0 registry orphans", async () => {
      const { root, mainRepo, wt1, wt2 } = await initRepoWithTwoLinkedWorktrees("wtl-r2-pg-gc-");
      const stateDir = path.join(root, "state");
      const toml = [
        "version = 1",
        "[project]",
        'name = "pg-r2"',
        "[ports]",
        "pool = [35000, 35999]",
        "slot_size = 10",
        "[ports.services]",
        "app = 0",
        "[state.main_pg]",
        'driver = "postgres"',
        'strategy = "template"',
        'url_env = "DATABASE_URL"',
        'template_db = "myapp_dev"',
        "hidden_template = true",
      ].join("\n");
      await writeFile(path.join(mainRepo, "wtlane.toml"), toml);
      await copyFile(path.join(mainRepo, "wtlane.toml"), path.join(wt1, "wtlane.toml"));
      await copyFile(path.join(mainRepo, "wtlane.toml"), path.join(wt2, "wtlane.toml"));

      const wt1Info = await detectWorktree(wt1);
      const hiddenName = buildHiddenTemplateDbName({
        repoCommonDir: wt1Info.gitCommonDir,
        templateDb: "myapp_dev",
        host: "127.0.0.1",
        port: 5432,
      });

      const existingDbs = new Set<string>(["myapp_dev", hiddenName]);
      const executedSql: string[] = [];

      const createMockPgClient = (): PostgresClientLike => ({
        connect: async () => {},
        end: async () => {},
        query: async (text, values) => {
          executedSql.push(text.trim());
          if (text.includes("SHOW server_version_num")) {
            return { rows: [{ server_version_num: "160002" }], rowCount: 1 };
          }
          if (text.includes("SELECT datname, datallowconn FROM pg_database WHERE datname = $1")) {
            const db = String(values?.[0] ?? "");
            return existingDbs.has(db)
              ? { rows: [{ datname: db, datallowconn: false }], rowCount: 1 }
              : { rows: [], rowCount: 0 };
          }
          if (text.includes("SELECT 1 FROM pg_database WHERE datname = $1")) {
            const db = String(values?.[0] ?? "");
            return existingDbs.has(db)
              ? { rows: [{ "?column?": 1 }], rowCount: 1 }
              : { rows: [], rowCount: 0 };
          }
          if (text.includes("SELECT datname FROM pg_database WHERE datname LIKE $1")) {
            const prefix = String(values?.[0] ?? "").replace(/%$/, "");
            const matched = [...existingDbs]
              .filter((d) => d.startsWith(prefix))
              .map((datname) => ({ datname }));
            return { rows: matched, rowCount: matched.length };
          }
          if (text.startsWith("CREATE DATABASE")) {
            const m = /^CREATE DATABASE "([^"]+)"/.exec(text);
            if (m?.[1]) existingDbs.add(m[1]);
            return { rows: [], rowCount: 0 };
          }
          if (text.startsWith("DROP DATABASE")) {
            const m = /"([^"]+)"/.exec(text);
            if (m?.[1]) existingDbs.delete(m[1]);
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 0 };
        },
      });

      const pgDriver = new PostgresDriver({ clientFactory: createMockPgClient });
      const driverRegistry = new DriverRegistry();
      driverRegistry.register(pgDriver);
      const env = {
        ...process.env,
        DATABASE_URL: "postgresql://postgres:secret@127.0.0.1:5432/myapp_dev",
      };
      const noopProxy = createNoopProxyManager();

      // 1. Register & activate wt1
      await runUp({
        worktreePath: wt1,
        registry: { stateDir },
        env,
        driverRegistry,
        proxyManager: noopProxy,
        noProxy: true,
      });

      // 2. Run `wtlane down` on UNREGISTERED wt2 while wt1 is still active => MUST NOT drop hiddenName!
      executedSql.length = 0;
      await runDown({
        worktreePath: wt2,
        registry: { stateDir },
        env,
        driverRegistry,
        proxyManager: noopProxy,
      });
      expect(existingDbs.has(hiddenName)).toBe(true);
      expect(executedSql.some((s) => s.startsWith("DROP DATABASE") && s.includes(hiddenName))).toBe(
        false,
      );

      // 3. Remove wt1's registry entry directly (simulating 0 registry orphans & 0 active lanes)
      //    and verify `runGc` STILL cleans up the orphan hidden template DB with advisory lock!
      await updateRegistry((cur) => ({ ...cur, workspaces: {} }), { stateDir });
      executedSql.length = 0;
      const gcRes = await runGc({
        cwd: mainRepo,
        registry: { stateDir },
        env,
        driverRegistry,
        proxyManager: noopProxy,
        scanDockerLabels: false,
      });
      expect(gcRes.orphans).toHaveLength(0);
      expect(existingDbs.has(hiddenName)).toBe(false);
      expect(executedSql.some((s) => s.includes("pg_advisory_lock"))).toBe(true);
      expect(executedSql.some((s) => s.includes("pg_advisory_unlock"))).toBe(true);

      // Also verify direct cleanupRepoHiddenTemplateDbs uses pg_advisory_lock/unlock
      existingDbs.add(hiddenName);
      executedSql.length = 0;
      const dropped = await cleanupRepoHiddenTemplateDbs(
        createMockPgClient(),
        wt1Info.gitCommonDir,
      );
      expect(dropped).toEqual([hiddenName]);
      expect(executedSql.some((s) => s.includes("pg_advisory_lock"))).toBe(true);
      expect(executedSql.some((s) => s.includes("pg_advisory_unlock"))).toBe(true);
    });
  });

  describe("P2: Phase 2 CAS prevents silent resurrection, lock O_NOFOLLOW & doctor runGc dockerRunner passthrough", () => {
    it("throws REGISTRY_CONFLICT when Phase 1 entry is deleted concurrently before Phase 2 commit", async () => {
      const { root, mainRepo, wt1 } = await initRepoWithTwoLinkedWorktrees("wtl-r2-cas-");
      const stateDir = path.join(root, "state");
      const toml = [
        "version = 1",
        "[project]",
        'name = "cas-r2"',
        "[ports]",
        "pool = [36000, 36999]",
        "slot_size = 10",
        "[ports.services]",
        "app = 0",
        "[state.main_pg]",
        'driver = "postgres"',
        'strategy = "template"',
        'url_env = "DATABASE_URL"',
        'template_db = "myapp_dev"',
      ].join("\n");
      await writeFile(path.join(mainRepo, "wtlane.toml"), toml);
      await copyFile(path.join(mainRepo, "wtlane.toml"), path.join(wt1, "wtlane.toml"));
      const wt1Info = await detectWorktree(wt1);

      // Simulate concurrent GC deleting the Phase 1 reservation while driver.provision runs
      const racingPgDriver = new PostgresDriver({
        clientFactory: () => ({
          connect: async () => {
            await updateRegistry(
              (cur) => {
                const next = { ...cur.workspaces };
                delete next[wt1Info.workspaceId];
                return { ...cur, workspaces: next };
              },
              { stateDir },
            );
          },
          end: async () => {},
          query: async () => ({ rows: [], rowCount: 0 }),
        }),
      });

      const racingRegistry = new DriverRegistry();
      racingRegistry.register(racingPgDriver);

      await expect(
        runUp({
          worktreePath: wt1,
          registry: { stateDir },
          env: {
            ...process.env,
            DATABASE_URL: "postgresql://postgres:secret@127.0.0.1:5432/myapp_dev",
          },
          driverRegistry: racingRegistry,
          proxyManager: createNoopProxyManager(),
          noProxy: true,
        }),
      ).rejects.toThrow(/modified or removed concurrently|REGISTRY_CONFLICT/i);

      // Must NOT have resurrected the deleted entry!
      const reg = await readRegistry({ stateDir });
      expect(reg.workspaces[wt1Info.workspaceId]).toBeUndefined();
    });

    it("refuses symlinked lock file via O_NOFOLLOW and passes dockerRunner into runDoctor -> runGc", async () => {
      // 1. P2-2: Symlinked lock file is refused via O_NOFOLLOW (ELOOP)
      const lockDir = await makeTempDir("wtl-r2-lock-");
      const outsideFile = path.join(lockDir, "target.txt");
      await writeFile(outsideFile, "sensitive");
      const symLock = path.join(lockDir, "test.lock");
      await symlink(outsideFile, symLock);
      await expect(acquireFileLock(symLock, { timeoutMs: 200 })).rejects.toThrow(/ELOOP|symlink/i);

      // 2. P2-3: runDoctor forwards dockerRunner to runGc({ dryRun: true })
      const { root, mainRepo } = await initRepoWithTwoLinkedWorktrees("wtl-r2-doc-");
      const stateDir = path.join(root, "state");
      const seenDockerArgs: string[][] = [];
      await runDoctor({
        worktreePath: mainRepo,
        registry: { stateDir },
        proxyManager: createNoopProxyManager(),
        dockerRunner: async (_cmd, args) => {
          seenDockerArgs.push([...args]);
          return { stdout: "", stderr: "" };
        },
        lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
        probeLoopbackBind: async () => ({ ok: true }),
      });
      // runGc dry-run label scan invoked our injected dockerRunner (for `ps -a` / `volume ls`)
      expect(seenDockerArgs.some((a) => a[0] === "ps" && a.includes("-a"))).toBe(true);
    });
  });
});
