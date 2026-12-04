import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  type DockerComposeStateConfig,
  EnvTemplateError,
  parseWtlaneConfig,
  renderEnv,
  UnmanagedEnvFileError,
} from "../../src/config/index.js";
import {
  assertPrimaryFuse,
  assertRegistrySafe,
  createEmptyRegistry,
  type Registry,
  readRegistry,
  resourceMetadataSchema,
  runInit,
  runUp,
} from "../../src/core/index.js";
import {
  analyzeComposeFiles,
  assertComposeTeardownAllowed,
  assertDockerComposeVersion,
  buildComposeProjectName,
  COMPOSE_HOST_CONTROL_ENV_VARS,
  COMPOSE_MAX_PROJECT_NAME_LENGTH,
  COMPOSE_OVERRIDE_HEADER,
  type ComposeCommandRunner,
  cleanupComposeOverrideFile,
  createDefaultDriverRegistry,
  DockerComposeDriver,
  type DockerComposeResourceMeta,
  type DriverContext,
  DriverError,
  hasComposeManagedHeader,
  parseComposePortEntry,
  parseComposePsOutput,
  parseComposeVersion,
  renderComposeOverrideYaml,
  sanitizeComposeHostEnv,
  validateComposeProfiles,
  validateComposeUpArgs,
  writeComposeOverrideFile,
} from "../../src/drivers/index.js";

const execFileAsync = promisify(execFile);

function makeComposeConfig(
  overrides: Partial<DockerComposeStateConfig> = {},
): DockerComposeStateConfig {
  return {
    driver: "docker-compose",
    compose_files: ["docker-compose.yml"],
    project_name_prefix: "wtlane_",
    override_file: ".wtlane/docker-compose.override.yml",
    up_args: [],
    profiles: [],
    volumes: {
      strategy: "project_scoped",
      external_policy: "warn",
      down_volumes: false,
    },
    services: {},
    ...overrides,
  };
}

function makeDriverContext(
  worktreePath: string,
  overrides: Partial<DriverContext> = {},
): DriverContext {
  const registry: Registry = overrides.registry ?? createEmptyRegistry();
  return {
    projectName: "acme-app",
    workspaceId: "a1b2c3d4e5f60708",
    slug: "feat-login",
    slot: 1,
    worktreePath,
    primaryWorktreePath: worktreePath,
    repoCommonDir: path.join(worktreePath, ".git"),
    isPrimary: false,
    ports: { db: 40010, cache: 40011 },
    baseVars: {},
    hostEnv: { PATH: process.env.PATH ?? "" },
    registry,
    ...overrides,
  };
}

describe("M3 Docker Compose unit tests", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return realpath(dir);
  }

  describe("YAML static analyzer", () => {
    it("blocks hardcoded container_name with exact file, service, and fixHint", async () => {
      const dir = await makeTempDir("wtlane-m3-analyzer-cn-");
      await writeFile(
        path.join(dir, "docker-compose.yml"),
        `
services:
  db:
    image: postgres:16-alpine
    container_name: acme_postgres
  cache:
    image: redis:7-alpine
`,
        "utf8",
      );

      const result = await analyzeComposeFiles({
        worktreePath: dir,
        stateName: "infra",
        config: makeComposeConfig(),
      });

      expect(result.serviceNames).toEqual(["db", "cache"]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatchObject({
        id: "HARDCODED_CONTAINER_NAME",
        severity: "error",
        file: "docker-compose.yml",
        service: "db",
      });
      expect(result.errors[0]?.message).toContain("acme_postgres");
      expect(result.errors[0]?.fixHint).toContain("container_name");
    });

    it("detects unmanaged short and long host port mappings without false positives on container-only ports", async () => {
      const dir = await makeTempDir("wtlane-m3-analyzer-ports-");
      await writeFile(
        path.join(dir, "docker-compose.yml"),
        `
services:
  db:
    image: postgres:16-alpine
    ports:
      - "5432:5432"
      - "127.0.0.1:5433:5433"
      - "5434:5434/tcp"
      - "5435"
      - 5436
      - "127.0.0.1::5437"
  cache:
    image: redis:7-alpine
    ports:
      - target: 6379
        published: 6379
        host_ip: 127.0.0.1
      - target: 6380
  worker:
    image: alpine:3.20
    ports:
      - "[::1]:9000:9000/tcp"
`,
        "utf8",
      );

      const config = makeComposeConfig({
        services: {
          db: {
            ports: [{ container: 5432, port_ref: "db" }],
          },
        },
      });

      const result = await analyzeComposeFiles({
        worktreePath: dir,
        stateName: "infra",
        config,
      });

      expect(result.errors).toHaveLength(0);
      // Managed 5432:5432 is suppressed; container-only 5435, 5436, 127.0.0.1::5437, and { target: 6380 } are NOT flagged.
      expect(result.warnings).toHaveLength(4);
      const warningSummaries = result.warnings.map((w) => `${w.service}:${w.message}`);
      expect(
        warningSummaries.some((s) => s.includes("db:") && s.includes("127.0.0.1:5433:5433")),
      ).toBe(true);
      expect(warningSummaries.some((s) => s.includes("db:") && s.includes("5434:5434/tcp"))).toBe(
        true,
      );
      expect(warningSummaries.some((s) => s.includes("cache:") && s.includes("6379:6379"))).toBe(
        true,
      );
      expect(
        warningSummaries.some((s) => s.includes("worker:") && s.includes("[::1]:9000:9000/tcp")),
      ).toBe(true);

      // Every warning must include a pasteable wtlane.toml fixHint.
      for (const warning of result.warnings) {
        expect(warning.id).toBe("UNMANAGED_HOST_PORT");
        expect(warning.fixHint).toContain("[[state.infra.services.");
        expect(warning.fixHint).toContain("[ports.services]");
      }
    });

    it("parses individual Compose port entries accurately", () => {
      expect(parseComposePortEntry("5432")).toMatchObject({
        hasHostPort: false,
        containerPort: 5432,
      });
      expect(parseComposePortEntry(6379)).toMatchObject({
        hasHostPort: false,
        containerPort: 6379,
      });
      expect(parseComposePortEntry("5432/tcp")).toMatchObject({
        hasHostPort: false,
        containerPort: 5432,
      });
      expect(parseComposePortEntry("127.0.0.1::5432")).toMatchObject({
        hasHostPort: false,
        containerPort: 5432,
      });
      // Dynamic host port 0 (ephemeral) must not be flagged as hardcoded.
      expect(parseComposePortEntry("0:5432")).toMatchObject({
        hasHostPort: false,
        containerPort: 5432,
      });
      expect(parseComposePortEntry("127.0.0.1:0:5432")).toMatchObject({
        hasHostPort: false,
        containerPort: 5432,
      });
      expect(parseComposePortEntry("0:5432/tcp")).toMatchObject({
        hasHostPort: false,
        containerPort: 5432,
      });
      expect(parseComposePortEntry({ target: 5432, published: 0 })).toMatchObject({
        hasHostPort: false,
        containerPort: 5432,
      });
      expect(parseComposePortEntry({ target: 5432, published: "0" })).toMatchObject({
        hasHostPort: false,
        containerPort: 5432,
      });
      expect(parseComposePortEntry("5432:5432")).toMatchObject({
        hasHostPort: true,
        hostPort: "5432",
        containerPort: 5432,
      });
      expect(parseComposePortEntry("127.0.0.1:5432:5432/tcp")).toMatchObject({
        hasHostPort: true,
        hostPort: "5432",
        containerPort: 5432,
      });
      expect(parseComposePortEntry({ target: 8080 })).toMatchObject({
        hasHostPort: false,
        containerPort: 8080,
      });
      expect(parseComposePortEntry({ target: 8080, published: "8080" })).toMatchObject({
        hasHostPort: true,
        hostPort: "8080",
        containerPort: 8080,
      });
    });

    it("enforces volumes.external_policy (warn, error, allow) for external and fixed-name volumes", async () => {
      const dir = await makeTempDir("wtlane-m3-analyzer-vol-");
      await writeFile(
        path.join(dir, "docker-compose.yml"),
        `
services:
  db:
    image: postgres:16-alpine
volumes:
  pg_external_bool:
    external: true
  pg_external_obj:
    external:
      name: legacy_shared_pg
  pg_fixed_name:
    name: hardcoded_pg_volume
  pg_scoped: {}
`,
        "utf8",
      );

      const warnRes = await analyzeComposeFiles({
        worktreePath: dir,
        stateName: "infra",
        config: makeComposeConfig({
          volumes: { strategy: "project_scoped", external_policy: "warn", down_volumes: false },
        }),
      });
      expect(warnRes.errors).toHaveLength(0);
      expect(warnRes.warnings).toHaveLength(3);
      expect(warnRes.warnings.every((f) => f.id === "EXTERNAL_OR_FIXED_VOLUME")).toBe(true);

      const errorRes = await analyzeComposeFiles({
        worktreePath: dir,
        stateName: "infra",
        config: makeComposeConfig({
          volumes: { strategy: "project_scoped", external_policy: "error", down_volumes: false },
        }),
      });
      expect(errorRes.errors).toHaveLength(3);
      expect(errorRes.warnings).toHaveLength(0);
      expect(errorRes.errors.every((f) => f.id === "EXTERNAL_OR_FIXED_VOLUME")).toBe(true);

      const allowRes = await analyzeComposeFiles({
        worktreePath: dir,
        stateName: "infra",
        config: makeComposeConfig({
          volumes: { strategy: "project_scoped", external_policy: "allow", down_volumes: false },
        }),
      });
      expect(allowRes.findings).toHaveLength(0);
    });

    it("merges multi-file Compose stacks cleanly", async () => {
      const dir = await makeTempDir("wtlane-m3-analyzer-multi-");
      await writeFile(
        path.join(dir, "docker-compose.yml"),
        `
services:
  db:
    image: postgres:16-alpine
    ports:
      - "5432:5432"
`,
        "utf8",
      );
      await writeFile(
        path.join(dir, "docker-compose.dev.yml"),
        `
services:
  db:
    container_name: dev_hardcoded_db
  redis:
    image: redis:7-alpine
`,
        "utf8",
      );

      const res = await analyzeComposeFiles({
        worktreePath: dir,
        stateName: "infra",
        config: makeComposeConfig({
          compose_files: ["docker-compose.yml", "docker-compose.dev.yml"],
          services: {
            db: { ports: [{ container: 5432, port_ref: "db" }] },
          },
        }),
      });

      expect(res.serviceNames).toEqual(["db", "redis"]);
      expect(res.errors).toHaveLength(1);
      expect(res.errors[0]?.file).toBe("docker-compose.dev.yml");
      expect(res.errors[0]?.service).toBe("db");
      expect(res.warnings).toHaveLength(0);
    });

    it("does not emit unmanaged host port warnings for dynamic host port 0 in short or long syntax", async () => {
      const dir = await makeTempDir("wtlane-m3-analyzer-port0-");
      await writeFile(
        path.join(dir, "docker-compose.yml"),
        `
services:
  db:
    image: postgres:16-alpine
    ports:
      - "0:5432"
      - "127.0.0.1:0:5433"
      - "0:5434/tcp"
      - target: 5435
        published: 0
      - target: 5436
        published: "0"
`,
        "utf8",
      );

      const res = await analyzeComposeFiles({
        worktreePath: dir,
        stateName: "infra",
        config: makeComposeConfig(),
      });
      expect(res.errors).toHaveLength(0);
      expect(res.warnings).toHaveLength(0);
    });
  });

  describe("Override generator and unmanaged file protection", () => {
    it("renders !override ports and 3 tracking labels on all services (snapshot)", () => {
      const yaml = renderComposeOverrideYaml({
        serviceNames: ["db", "cache", "worker"],
        managedPortsByService: {
          db: [{ bindHost: "127.0.0.1", allocatedPort: 40010, containerPort: 5432 }],
          cache: [
            { bindHost: "127.0.0.1", allocatedPort: 40011, containerPort: 6379 },
            { bindHost: "::1", allocatedPort: 40012, containerPort: 6380 },
          ],
        },
        projectName: "wtlane_acme_feat_login_a1b2",
        workspaceId: "a1b2c3d4e5f60708",
      });

      expect(yaml).toBe(
        [
          COMPOSE_OVERRIDE_HEADER,
          "services:",
          "  db:",
          "    ports: !override",
          '      - "127.0.0.1:40010:5432"',
          "    labels:",
          '      com.wtlane.managed: "true"',
          '      com.wtlane.project: "wtlane_acme_feat_login_a1b2"',
          '      com.wtlane.workspace_id: "a1b2c3d4e5f60708"',
          "  cache:",
          "    ports: !override",
          '      - "127.0.0.1:40011:6379"',
          '      - "[::1]:40012:6380"',
          "    labels:",
          '      com.wtlane.managed: "true"',
          '      com.wtlane.project: "wtlane_acme_feat_login_a1b2"',
          '      com.wtlane.workspace_id: "a1b2c3d4e5f60708"',
          "  worker:",
          "    labels:",
          '      com.wtlane.managed: "true"',
          '      com.wtlane.project: "wtlane_acme_feat_login_a1b2"',
          '      com.wtlane.workspace_id: "a1b2c3d4e5f60708"',
          "",
        ].join("\n"),
      );
      expect(hasComposeManagedHeader(yaml)).toBe(true);
    });

    it("refuses overwriting unmanaged override file and skips deleting unmanaged file with warning", async () => {
      const dir = await makeTempDir("wtlane-m3-override-protect-");
      const unmanagedRel = ".wtlane/docker-compose.override.yml";
      const unmanagedAbs = path.join(dir, unmanagedRel);
      await mkdir(path.dirname(unmanagedAbs), { recursive: true });
      await writeFile(unmanagedAbs, "# custom user file\nservices: {}\n", "utf8");

      await expect(
        writeComposeOverrideFile({
          worktreePath: dir,
          overrideFile: unmanagedRel,
          stateName: "infra",
          serviceNames: ["db"],
          managedPortsByService: {},
          projectName: "wtlane_acme_feat_a1b2",
          workspaceId: "a1b2c3d4",
        }),
      ).rejects.toMatchObject({ code: "COMPOSE_OVERRIDE_UNMANAGED" });

      // Cleanup must skip deleting unmanaged file and return a warning.
      const skipped = await cleanupComposeOverrideFile({
        worktreePath: dir,
        overrideFile: unmanagedRel,
        stateName: "infra",
      });
      expect(skipped.cleaned).toBe(false);
      expect(skipped.skipped).toBe(true);
      expect(skipped.warnings).toHaveLength(1);
      expect(await readFile(unmanagedAbs, "utf8")).toContain("# custom user file");

      // Managed override file writes atomically and cleans up cleanly.
      const managedRel = ".wtlane/managed.override.yml";
      const written = await writeComposeOverrideFile({
        worktreePath: dir,
        overrideFile: managedRel,
        stateName: "infra",
        serviceNames: ["db"],
        managedPortsByService: {
          db: [{ bindHost: "127.0.0.1", allocatedPort: 40010, containerPort: 5432 }],
        },
        projectName: "wtlane_acme_feat_a1b2",
        workspaceId: "a1b2c3d4",
      });
      expect(hasComposeManagedHeader(await readFile(written.path, "utf8"))).toBe(true);

      const cleaned = await cleanupComposeOverrideFile({
        worktreePath: dir,
        overrideFile: written.path,
        stateName: "infra",
      });
      expect(cleaned.cleaned).toBe(true);
      expect(cleaned.warnings).toHaveLength(0);
      await expect(readFile(written.path, "utf8")).rejects.toThrow();
    });
  });

  describe("Path traversal, symlink escape, and control character security", () => {
    it("rejects path traversal, absolute paths, symlink escapes, and control characters in compose_files and override_file", async () => {
      const root = await makeTempDir("wtlane-m3-pathsec-");
      const wtDir = path.join(root, "wt");
      const outsideDir = path.join(root, "outside");
      await mkdir(wtDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(path.join(wtDir, "docker-compose.yml"), "services: {}\n", "utf8");
      await writeFile(path.join(outsideDir, "evil.yml"), "services: {}\n", "utf8");
      await symlink(path.join(outsideDir, "evil.yml"), path.join(wtDir, "symlink-compose.yml"));
      await symlink(outsideDir, path.join(wtDir, "symlink-dir"));

      const badComposeFiles = [
        "../outside/evil.yml",
        path.join(outsideDir, "evil.yml"),
        "symlink-compose.yml",
        "symlink-dir/evil.yml",
        "docker-compose.yml\n",
        "docker-compose\x00.yml",
        "docker-compose\x7f.yml",
      ];

      for (const badFile of badComposeFiles) {
        await expect(
          analyzeComposeFiles({
            worktreePath: wtDir,
            stateName: "infra",
            config: makeComposeConfig({ compose_files: [badFile] }),
          }),
          `expected compose_files "${JSON.stringify(badFile)}" to be rejected`,
        ).rejects.toMatchObject({ code: "COMPOSE_PATH_SECURITY" });
      }

      const badOverrideFiles = [
        "../outside/override.yml",
        path.join(outsideDir, "override.yml"),
        "symlink-dir/override.yml",
        ".wtlane/override\r.yml",
        ".wtlane/override\x1f.yml",
      ];

      for (const badOverride of badOverrideFiles) {
        await expect(
          analyzeComposeFiles({
            worktreePath: wtDir,
            stateName: "infra",
            config: makeComposeConfig({ override_file: badOverride }),
          }),
          `expected override_file "${JSON.stringify(badOverride)}" to be rejected`,
        ).rejects.toMatchObject({ code: "COMPOSE_PATH_SECURITY" });
      }
    });
  });

  describe("up_args and profiles argument injection protection", () => {
    it("allows safe operational up_args and strictly rejects override/unknown/control flags", () => {
      expect(() =>
        validateComposeUpArgs([
          "-d",
          "--detach",
          "--wait",
          "--wait-timeout",
          "30",
          "--wait-timeout=45",
          "--build",
          "--no-build",
          "--pull",
          "missing",
          "--pull=always",
          "--pull=never",
          "--force-recreate",
          "--no-recreate",
          "--remove-orphans",
          "--quiet-pull",
          "--no-deps",
          "--timeout",
          "0",
          "--timeout=15",
          "-t",
          "5",
          "--timestamps",
          "--no-color",
          "--yes",
          "-y",
        ]),
      ).not.toThrow();

      const rejectedCases: string[][] = [
        ["-p", "evil_proj"],
        ["--project-name", "evil_proj"],
        ["--project-name=evil_proj"],
        ["-f", "evil.yml"],
        ["--file", "evil.yml"],
        ["--env-file", ".env.prod"],
        ["--env-file=.env.prod"],
        ["--project-directory", "/etc"],
        ["--profile", "prod"],
        ["--ansi", "never"],
        ["--unknown-flag"],
        ["--wait-timeout", "0"],
        ["--wait-timeout", "-5"],
        ["--wait-timeout", "abc"],
        ["--wait-timeout"],
        ["--pull", "sometimes"],
        ["--timeout", "-1"],
        ["-t=10"],
        ["--detach=true"],
        ["db"],
        ["-d\n--file=/etc/passwd"],
      ];

      for (const badArgs of rejectedCases) {
        expect(
          () => validateComposeUpArgs(badArgs),
          `expected up_args ${JSON.stringify(badArgs)} to be rejected`,
        ).toThrow(DriverError);
        try {
          validateComposeUpArgs(badArgs);
        } catch (err) {
          expect((err as DriverError).code).toBe("COMPOSE_ARG_INVALID");
        }
      }
    });

    it("validates profiles against injection and control characters", () => {
      expect(() => validateComposeProfiles(["dev", "db_tools", "worker-1.0"])).not.toThrow();

      for (const bad of ["-evil", "--file", "dev tools", "dev\nprod", "dev;rm", ""]) {
        expect(
          () => validateComposeProfiles([bad]),
          `expected profile ${JSON.stringify(bad)} to be rejected`,
        ).toThrow(DriverError);
      }
    });
  });

  describe("Docker Compose version check and project name normalization", () => {
    it("accepts >= 2.20.0 (including desktop suffixes and v5.x) and rejects < 2.20.0", async () => {
      for (const valid of [
        "2.20.0",
        "v2.20.0",
        "v2.29.1",
        "v2.29.1-desktop.1",
        "2.24.5-desktop.1",
        "v5.0.0",
        "5.8.1",
      ]) {
        const parsed = parseComposeVersion(valid);
        expect(parsed, `parse ${valid}`).not.toBeNull();
        const runner: ComposeCommandRunner = async () => ({ stdout: `${valid}\n`, stderr: "" });
        await expect(assertDockerComposeVersion(runner, {}, "infra")).resolves.toMatchObject({
          raw: valid,
        });
      }

      for (const invalid of ["v2.19.5", "2.19.0", "1.29.2", "not-a-version", ""]) {
        const runner: ComposeCommandRunner = async () => ({ stdout: `${invalid}\n`, stderr: "" });
        await expect(
          assertDockerComposeVersion(runner, {}, "infra"),
          `expected version "${invalid}" to be rejected`,
        ).rejects.toMatchObject({ code: "COMPOSE_VERSION_UNSUPPORTED" });
      }

      const missingRunner: ComposeCommandRunner = async () => {
        throw new Error("spawn docker ENOENT");
      };
      await expect(assertDockerComposeVersion(missingRunner, {}, "infra")).rejects.toMatchObject({
        code: "COMPOSE_VERSION_UNSUPPORTED",
      });
    });

    it("normalizes project names to /^[a-z0-9][a-z0-9_-]*$/ with <= 63 chars and wtlane_ prefix", () => {
      const normal = buildComposeProjectName({
        prefix: "wtlane_",
        projectName: "My.Awesome-App",
        slug: "feat/login-flow",
        workspaceId: "a1b2c3d4e5f60708",
      });
      expect(normal).toBe("wtlane_my_awesome-app_feat_login-flow_a1b2");
      expect(normal).toMatch(/^[a-z0-9][a-z0-9_-]*$/);
      expect(normal.length).toBeLessThanOrEqual(COMPOSE_MAX_PROJECT_NAME_LENGTH);

      const veryLong = buildComposeProjectName({
        prefix: "wtlane_enterprise_platform_",
        projectName: "very-long-monorepo-project-identifier-exceeding-normal-lengths",
        slug: "feat-super-extremely-long-worktree-slug-exceeding-63-characters-by-far",
        workspaceId: "deadbeef00112233",
      });
      expect(veryLong.startsWith("wtlane_enterprise_platform_")).toBe(true);
      expect(veryLong.endsWith("_dead")).toBe(true);
      expect(veryLong).toMatch(/^[a-z0-9][a-z0-9_-]*$/);
      expect(veryLong.length).toBeLessThanOrEqual(COMPOSE_MAX_PROJECT_NAME_LENGTH);
    });
  });

  describe("Triple teardown guardrails, healthcheck, and driver lifecycle", () => {
    it("blocks teardown on non-wtlane prefix, mismatched registryMeta, or unmanaged containers", async () => {
      const noopRunner: ComposeCommandRunner = async () => ({ stdout: "", stderr: "" });

      // Guardrail 1: non-wtlane_ prefix
      await expect(
        assertComposeTeardownAllowed({
          projectName: "prod_stack_main",
          registryMeta: { kind: "docker-compose", project_name: "prod_stack_main" },
          runner: noopRunner,
          env: {},
        }),
      ).rejects.toMatchObject({ code: "DRIVER_GUARDRAIL_BLOCKED" });

      // Guardrail 1b: configured prefix mismatch
      await expect(
        assertComposeTeardownAllowed({
          projectName: "wtlane_other_feat_a1b2",
          config: makeComposeConfig({ project_name_prefix: "wtlane_acme_" }),
          registryMeta: { kind: "docker-compose", project_name: "wtlane_other_feat_a1b2" },
          runner: noopRunner,
          env: {},
        }),
      ).rejects.toMatchObject({ code: "DRIVER_GUARDRAIL_BLOCKED" });

      // Guardrail 2: registryMeta.project_name mismatch
      await expect(
        assertComposeTeardownAllowed({
          projectName: "wtlane_acme_feat_a1b2",
          registryMeta: { kind: "docker-compose", project_name: "wtlane_acme_other_c3d4" },
          runner: noopRunner,
          env: {},
        }),
      ).rejects.toMatchObject({ code: "DRIVER_GUARDRAIL_BLOCKED" });

      // Guardrail 3: mixed unmanaged container under the same project name
      const mixedRunner: ComposeCommandRunner = async () => ({
        stdout: [
          "cid1\twtlane_acme_feat_a1b2-db-1\ttrue\twtlane_acme_feat_a1b2",
          "cid2\tmanual_rogue_container\t\twtlane_acme_feat_a1b2",
        ].join("\n"),
        stderr: "",
      });
      await expect(
        assertComposeTeardownAllowed({
          projectName: "wtlane_acme_feat_a1b2",
          registryMeta: { kind: "docker-compose", project_name: "wtlane_acme_feat_a1b2" },
          runner: mixedRunner,
          env: {},
        }),
      ).rejects.toMatchObject({ code: "DRIVER_GUARDRAIL_BLOCKED" });

      // Guardrail 3b: container with wrong com.wtlane.project label
      const wrongProjectLabelRunner: ComposeCommandRunner = async () => ({
        stdout: "cid1\twtlane_acme_feat_a1b2-db-1\ttrue\twtlane_different_project\n",
        stderr: "",
      });
      await expect(
        assertComposeTeardownAllowed({
          projectName: "wtlane_acme_feat_a1b2",
          registryMeta: { kind: "docker-compose", project_name: "wtlane_acme_feat_a1b2" },
          runner: wrongProjectLabelRunner,
          env: {},
        }),
      ).rejects.toMatchObject({ code: "DRIVER_GUARDRAIL_BLOCKED" });

      // All 3 guardrails satisfied -> succeeds
      const validRunner: ComposeCommandRunner = async () => ({
        stdout: "cid1\twtlane_acme_feat_a1b2-db-1\ttrue\twtlane_acme_feat_a1b2\n",
        stderr: "",
      });
      await expect(
        assertComposeTeardownAllowed({
          projectName: "wtlane_acme_feat_a1b2",
          config: makeComposeConfig({ project_name_prefix: "wtlane_acme_" }),
          registryMeta: { kind: "docker-compose", project_name: "wtlane_acme_feat_a1b2" },
          runner: validRunner,
          env: {},
        }),
      ).resolves.toBeUndefined();
    });

    it("parses both JSON array and NDJSON output in healthcheck", async () => {
      expect(
        parseComposePsOutput(
          JSON.stringify([
            { Name: "p-db-1", Service: "db", State: "running", Health: "healthy" },
            { Name: "p-cache-1", Service: "cache", State: "running", Health: "" },
          ]),
        ),
      ).toHaveLength(2);

      const ndjson = [
        JSON.stringify({ Name: "p-db-1", Service: "db", State: "running", Health: "healthy" }),
        JSON.stringify({ Name: "p-cache-1", Service: "cache", State: "exited", Health: "" }),
      ].join("\n");

      const calls: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
      const driver = new DockerComposeDriver({
        runner: async (_cmd, args, opts) => {
          calls.push({ args, env: opts?.env });
          return { stdout: ndjson, stderr: "" };
        },
      });
      const status = await driver.healthcheck(
        "infra",
        undefined,
        { kind: "docker-compose", project_name: "wtlane_acme_feat_a1b2" },
        makeDriverContext(os.tmpdir()),
      );
      expect(calls[0]?.args).toEqual([
        "compose",
        "-p",
        "wtlane_acme_feat_a1b2",
        "ps",
        "-a",
        "--format",
        "json",
      ]);
      expect(status.healthy).toBe(false);
      expect(status.message).toContain("1/2 containers healthy");

      // Exited OneOff containers (via OneOff field or com.docker.compose.oneoff label) must be filtered out.
      const withOneOffNdjson = [
        JSON.stringify({ Name: "p-db-1", Service: "db", State: "running", Health: "healthy" }),
        JSON.stringify({
          Name: "p-db-run-abc",
          Service: "db",
          State: "exited",
          Health: "",
          OneOff: "True",
        }),
        JSON.stringify({
          Name: "p-migrate-run-def",
          Service: "migrate",
          State: "exited",
          Health: "",
          OneOff: true,
        }),
        JSON.stringify({
          Name: "p-seed-run-ghi",
          Service: "seed",
          State: "exited",
          Health: "",
          Labels: "com.docker.compose.project=wtlane_acme_feat_a1b2,com.docker.compose.oneoff=True",
        }),
      ].join("\n");

      const oneOffDriver = new DockerComposeDriver({
        runner: async () => ({ stdout: withOneOffNdjson, stderr: "" }),
      });
      const oneOffStatus = await oneOffDriver.healthcheck(
        "infra",
        undefined,
        { kind: "docker-compose", project_name: "wtlane_acme_feat_a1b2" },
        makeDriverContext(os.tmpdir()),
      );
      expect(oneOffStatus.healthy).toBe(true);
      expect(oneOffStatus.message).toContain("1/1 containers running");
    });

    it("rolls back containers and override file on initial provision up failure, respects unmanaged guardrail, and preserves pre-existing stacks", async () => {
      const dir = await makeTempDir("wtlane-m3-prov-rb-");
      const baseComposePath = path.join(dir, "docker-compose.yml");
      await writeFile(
        baseComposePath,
        'services:\n  db:\n    image: postgres:16-alpine\n    ports:\n      - "5432:5432"\n',
        "utf8",
      );
      const overridePath = path.join(dir, ".wtlane/docker-compose.override.yml");
      const config = makeComposeConfig({
        services: { db: { ports: [{ container: 5432, port_ref: "db" }] } },
      });

      // Case 1: Initial provision fails during `up` -> verifies managed labels, runs `down -v --remove-orphans`, removes override file, rethrows original error.
      const initialCalls: Array<readonly string[]> = [];
      const failingInitialDriver = new DockerComposeDriver({
        runner: async (_cmd, args) => {
          initialCalls.push(args);
          if (args[0] === "compose" && args[1] === "version") {
            return { stdout: "v2.29.1\n", stderr: "" };
          }
          if (args.includes("up")) {
            throw new Error("simulated image pull failure");
          }
          if (args[0] === "ps") {
            return {
              stdout:
                "cid1\twtlane_acme-app_feat-login_a1b2-db-1\ttrue\twtlane_acme-app_feat-login_a1b2\n",
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        },
      });

      await expect(
        failingInitialDriver.provision("infra", config, makeDriverContext(dir)),
      ).rejects.toMatchObject({
        code: "COMPOSE_OPERATION_FAILED",
        message: expect.stringContaining("simulated image pull failure"),
      });
      expect(initialCalls.some((a) => a[0] === "ps")).toBe(true);
      expect(
        initialCalls.some(
          (a) => a.includes("down") && a.includes("-v") && a.includes("--remove-orphans"),
        ),
      ).toBe(true);
      await expect(readFile(overridePath, "utf8")).rejects.toThrow();

      // Case 2: Initial provision fails during `up`, but unmanaged container is present -> skips `down` while preserving original error.
      const unmanagedCalls: Array<readonly string[]> = [];
      const unmanagedRollbackDriver = new DockerComposeDriver({
        runner: async (_cmd, args) => {
          unmanagedCalls.push(args);
          if (args[0] === "compose" && args[1] === "version") {
            return { stdout: "v2.29.1\n", stderr: "" };
          }
          if (args.includes("up")) {
            throw new Error("up boom");
          }
          if (args[0] === "ps") {
            return {
              stdout: "cid2\trogue_manual\t\twtlane_acme-app_feat-login_a1b2\n",
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        },
      });
      await expect(
        unmanagedRollbackDriver.provision("infra", config, makeDriverContext(dir)),
      ).rejects.toMatchObject({
        code: "COMPOSE_OPERATION_FAILED",
        message: expect.stringContaining("up boom"),
      });
      expect(unmanagedCalls.some((a) => a.includes("down"))).toBe(false);
      await expect(readFile(overridePath, "utf8")).rejects.toThrow();

      // Case 3: Secondary rollback `down` failure is swallowed and original error is still rethrown.
      const secondaryErrDriver = new DockerComposeDriver({
        runner: async (_cmd, args) => {
          if (args[0] === "compose" && args[1] === "version") {
            return { stdout: "v2.29.1\n", stderr: "" };
          }
          if (args.includes("up")) {
            throw new Error("primary up failure");
          }
          if (args.includes("down")) {
            throw new Error("secondary down failure");
          }
          return { stdout: "", stderr: "" };
        },
      });
      await expect(
        secondaryErrDriver.provision("infra", config, makeDriverContext(dir)),
      ).rejects.toMatchObject({
        code: "COMPOSE_OPERATION_FAILED",
        message: expect.stringContaining("primary up failure"),
      });
      await expect(readFile(overridePath, "utf8")).rejects.toThrow();

      // Case 4: Pre-existing stack (`existingMeta` present) fails during re-`up` -> NEVER calls `down` and keeps override file intact.
      const existingCalls: Array<readonly string[]> = [];
      const existingDriver = new DockerComposeDriver({
        runner: async (_cmd, args) => {
          existingCalls.push(args);
          if (args[0] === "compose" && args[1] === "version") {
            return { stdout: "v2.29.1\n", stderr: "" };
          }
          if (args.includes("up")) {
            throw new Error("re-up failed");
          }
          return { stdout: "", stderr: "" };
        },
      });
      const existingMeta: DockerComposeResourceMeta = {
        kind: "docker-compose",
        project_name: "wtlane_acme-app_feat-login_a1b2",
        override_file: overridePath,
      };
      await expect(
        existingDriver.provision("infra", config, makeDriverContext(dir, { existingMeta })),
      ).rejects.toMatchObject({
        code: "COMPOSE_OPERATION_FAILED",
        message: expect.stringContaining("re-up failed"),
      });
      expect(existingCalls.some((a) => a.includes("down"))).toBe(false);
      expect(hasComposeManagedHeader(await readFile(overridePath, "utf8"))).toBe(true);
    });

    it("prefers current config.volumes.down_volumes over meta.down_volumes and falls back to meta when config is absent", async () => {
      const dir = await makeTempDir("wtlane-m3-down-vol-");
      const meta: DockerComposeResourceMeta = {
        kind: "docker-compose",
        project_name: "wtlane_acme_feat_a1b2",
        down_volumes: true,
      };

      const callsWithConfig: Array<readonly string[]> = [];
      const driverWithConfig = new DockerComposeDriver({
        runner: async (_cmd, args) => {
          callsWithConfig.push(args);
          return { stdout: "", stderr: "" };
        },
      });

      // Current config sets down_volumes = false while meta.down_volumes = true -> must NOT pass `-v`.
      await driverWithConfig.teardown(
        "infra",
        makeComposeConfig({
          volumes: { strategy: "project_scoped", external_policy: "warn", down_volumes: false },
        }),
        meta,
        makeDriverContext(dir, { existingMeta: meta }),
      );
      const downWithConfig = callsWithConfig.find((a) => a.includes("down"));
      expect(downWithConfig).toEqual([
        "compose",
        "-p",
        "wtlane_acme_feat_a1b2",
        "down",
        "--remove-orphans",
      ]);

      // Orphan teardown (config = undefined) falls back to meta.down_volumes = true -> MUST pass `-v`.
      const callsOrphan: Array<readonly string[]> = [];
      const driverOrphan = new DockerComposeDriver({
        runner: async (_cmd, args) => {
          callsOrphan.push(args);
          return { stdout: "", stderr: "" };
        },
      });
      await driverOrphan.teardown(
        "infra",
        undefined,
        meta,
        makeDriverContext(dir, { existingMeta: meta }),
      );
      const downOrphan = callsOrphan.find((a) => a.includes("down"));
      expect(downOrphan).toEqual([
        "compose",
        "-p",
        "wtlane_acme_feat_a1b2",
        "down",
        "-v",
        "--remove-orphans",
      ]);
    });

    it("strips host Compose control env vars in sanitizeComposeHostEnv and across provision, teardown, and healthcheck", async () => {
      const dir = await makeTempDir("wtlane-m3-env-sanitize-");
      await writeFile(
        path.join(dir, "docker-compose.yml"),
        'services:\n  db:\n    image: postgres:16-alpine\n    ports:\n      - "5432:5432"\n',
        "utf8",
      );

      const pollutedHostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? "",
        KEEP_ME: "yes",
        COMPOSE_FILE: "/evil/other-compose.yml",
        COMPOSE_PATH_SEPARATOR: ";",
        COMPOSE_PROFILES: "prod,debug",
        COMPOSE_ENV_FILES: ".env.prod",
      };

      const sanitized = sanitizeComposeHostEnv(pollutedHostEnv);
      expect(sanitized.KEEP_ME).toBe("yes");
      for (const key of COMPOSE_HOST_CONTROL_ENV_VARS) {
        expect(Object.hasOwn(sanitized, key)).toBe(false);
        expect(sanitized[key]).toBeUndefined();
      }

      const observedEnvs: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
      const driver = new DockerComposeDriver({
        runner: async (_cmd, args, opts) => {
          observedEnvs.push({ args, env: opts?.env });
          if (args[0] === "compose" && args[1] === "version") {
            return { stdout: "v2.29.1\n", stderr: "" };
          }
          if (args.includes("ps") && args.includes("json")) {
            return {
              stdout: JSON.stringify({ Name: "p-db-1", Service: "db", State: "running" }),
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        },
      });

      const config = makeComposeConfig({
        services: { db: { ports: [{ container: 5432, port_ref: "db" }] } },
      });
      const ctx = makeDriverContext(dir, {
        hostEnv: pollutedHostEnv,
        baseVars: { COMPOSE_FILE: ".env-compose.yml", APP_ENV: "dev" },
      });

      const res = await driver.provision("infra", config, ctx);
      await driver.healthcheck("infra", config, res.meta, ctx);
      await driver.teardown("infra", config, res.meta, { ...ctx, existingMeta: res.meta });

      expect(observedEnvs.length).toBeGreaterThanOrEqual(5);
      for (const call of observedEnvs) {
        for (const key of COMPOSE_HOST_CONTROL_ENV_VARS) {
          expect(
            call.env?.[key],
            `expected ${key} to be stripped for args ${JSON.stringify(call.args)}`,
          ).toBeUndefined();
          expect(Object.hasOwn(call.env ?? {}, key)).toBe(false);
        }
      }
    });

    it("rejects unknown configured service names in provision before invoking docker compose up", async () => {
      const dir = await makeTempDir("wtlane-m3-unknown-svc-");
      await writeFile(
        path.join(dir, "docker-compose.yml"),
        "services:\n  db:\n    image: postgres:16-alpine\n  cache:\n    image: redis:7-alpine\n",
        "utf8",
      );

      let upCalled = false;
      const driver = new DockerComposeDriver({
        runner: async (_cmd, args) => {
          if (args[0] === "compose" && args[1] === "version") {
            return { stdout: "v2.29.1\n", stderr: "" };
          }
          if (args.includes("up")) {
            upCalled = true;
          }
          return { stdout: "", stderr: "" };
        },
      });

      const config = makeComposeConfig({
        services: {
          ghost_service: { ports: [{ container: 5432, port_ref: "db" }] },
        },
      });

      await expect(driver.provision("infra", config, makeDriverContext(dir))).rejects.toMatchObject(
        {
          code: "DRIVER_CONFIG_INVALID",
          message: expect.stringMatching(/ghost_service.*db, cache/),
        },
      );
      expect(upCalled).toBe(false);
    });

    it("provisions with auto -d, passes COMPOSE_PROJECT_NAME + port env vars, never modifies base file, and resets with -v", async () => {
      const dir = await makeTempDir("wtlane-m3-driver-mock-");
      const baseComposeContent = `services:\n  db:\n    image: postgres:16-alpine\n    ports:\n      - "5432:5432"\n`;
      const baseComposePath = path.join(dir, "docker-compose.yml");
      await writeFile(baseComposePath, baseComposeContent, "utf8");

      const calls: Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> =
        [];
      const mockRunner: ComposeCommandRunner = async (command, args, opts) => {
        calls.push({ command, args, env: opts?.env });
        if (args[0] === "compose" && args[1] === "version") {
          return { stdout: "v2.29.1\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };

      const driver = new DockerComposeDriver({ runner: mockRunner });
      const config = makeComposeConfig({
        profiles: ["core"],
        up_args: ["--wait", "--wait-timeout", "30"],
        services: {
          db: { ports: [{ container: 5432, port_ref: "db" }] },
        },
      });
      const ctx = makeDriverContext(dir, {
        ports: { db: 40010 },
        portEnvVars: { DB_PORT: "40010" },
      });

      const res = await driver.provision("infra", config, ctx);
      expect(res.created).toBe(true);
      expect(res.meta.kind).toBe("docker-compose");
      expect(res.meta.project_name).toBe("wtlane_acme-app_feat-login_a1b2");
      expect(res.meta.override_file).toBe(path.join(dir, ".wtlane/docker-compose.override.yml"));
      expect(resourceMetadataSchema.safeParse(res.meta).success).toBe(true);
      expect(() => assertRegistrySafe(res.meta)).not.toThrow();

      // Original docker-compose.yml is completely untouched.
      expect(await readFile(baseComposePath, "utf8")).toBe(baseComposeContent);

      // Verify exact execFile args array (no shell concatenation) and child env.
      const upCall = calls.find((c) => c.args.includes("up"));
      expect(upCall).toBeDefined();
      expect(upCall?.command).toBe("docker");
      expect(upCall?.args).toEqual([
        "compose",
        "-p",
        "wtlane_acme-app_feat-login_a1b2",
        "-f",
        baseComposePath,
        "-f",
        path.join(dir, ".wtlane/docker-compose.override.yml"),
        "--profile",
        "core",
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        "30",
      ]);
      expect(upCall?.env?.COMPOSE_PROJECT_NAME).toBe("wtlane_acme-app_feat-login_a1b2");
      expect(upCall?.env?.DB_PORT).toBe("40010");
      expect(upCall?.env?.WTLANE_PORT_DB).toBe("40010");

      // Verify reset runs `down -v --remove-orphans` then re-provisions.
      calls.length = 0;
      const resetCtx = makeDriverContext(dir, {
        ports: { db: 40010 },
        existingMeta: res.meta,
      });
      await driver.reset("infra", config, res.meta, resetCtx);
      const downCall = calls.find((c) => c.args.includes("down"));
      expect(downCall?.args).toEqual([
        "compose",
        "-p",
        "wtlane_acme-app_feat-login_a1b2",
        "down",
        "-v",
        "--remove-orphans",
      ]);
    });
  });

  describe("Template variables, auto COMPOSE_PROJECT_NAME, and primary-db fuse", () => {
    it("exposes project_name, override_file, ports.<svc>_<container>, single-port ports.<svc>, and injects COMPOSE_PROJECT_NAME", async () => {
      const dir = await makeTempDir("wtlane-m3-tpl-");
      const config = parseWtlaneConfig(
        `
version = 1

[project]
name = "shop"

[ports]
pool = [40000, 40999]
slot_size = 10

[ports.services]
db = 0
minio_api = 1
minio_console = 2

[env]
base_files = [".env"]
output_mode = "none"
protect_main_db = true

[env.vars]
COMPOSE_PROJ = "{{state.infra.project_name}}"
COMPOSE_OVR = "{{state.infra.override_file}}"
DB_PORT_FULL = "{{state.infra.ports.db_5432}}"
DB_PORT_SHORT = "{{state.infra.ports.db}}"
MINIO_API_PORT = "{{state.infra.ports.minio_9000}}"
MINIO_CONSOLE_PORT = "{{state.infra.ports.minio_9001}}"

[state.infra]
driver = "docker-compose"
compose_files = ["docker-compose.yml"]

[[state.infra.services.db.ports]]
container = 5432
port_ref = "db"

[[state.infra.services.minio.ports]]
container = 9000
port_ref = "minio_api"

[[state.infra.services.minio.ports]]
container = 9001
port_ref = "minio_console"
`,
        path.join(dir, "wtlane.toml"),
      );

      const driver = new DockerComposeDriver();
      const composeConfig = config.state.infra as DockerComposeStateConfig;
      const ports = { db: 40010, minio_api: 40011, minio_console: 40012 };
      const ctx = makeDriverContext(dir, {
        projectName: "shop",
        ports,
      });

      const stateVars = await driver.resolveTemplateVars("infra", composeConfig, undefined, ctx);
      const rendered = renderEnv({
        config,
        worktree: {
          slug: "feat-login",
          workspace_id: "a1b2c3d4e5f60708",
          path: dir,
          primary_path: path.join(dir, "primary"),
          branch: "feat/login",
          is_primary: "false",
          slot: "1",
        },
        ports,
        baseVars: { COMPOSE_PROJECT_NAME: "shop_primary" },
        stateContext: { infra: stateVars },
      });

      const expectedProject = "wtlane_shop_feat-login_a1b2";
      expect(rendered.mergedVars.COMPOSE_PROJECT_NAME).toBe(expectedProject);
      expect(rendered.mergedVars.COMPOSE_PROJ).toBe(expectedProject);
      expect(rendered.mergedVars.COMPOSE_OVR).toBe(
        path.join(dir, ".wtlane/docker-compose.override.yml"),
      );
      expect(rendered.mergedVars.DB_PORT_FULL).toBe("40010");
      expect(rendered.mergedVars.DB_PORT_SHORT).toBe("40010");
      expect(rendered.mergedVars.MINIO_API_PORT).toBe("40011");
      expect(rendered.mergedVars.MINIO_CONSOLE_PORT).toBe("40012");

      // Primary fuse must pass because COMPOSE_PROJECT_NAME was isolated automatically.
      await expect(
        assertPrimaryFuse({
          config,
          isPrimary: false,
          primaryWorktreePath: path.join(dir, "primary"),
          worktreePath: dir,
          primaryEnv: { COMPOSE_PROJECT_NAME: "shop_primary" },
          candidateEnv: rendered.mergedVars,
        }),
      ).resolves.toMatchObject({ blocked: false });

      // Multi-port service must NOT expose shorthand `ports.minio`, and unknown nested keys must throw EnvTemplateError.
      const badShorthandConfig = parseWtlaneConfig(
        `
version = 1
[project]
name = "shop"
[ports.services]
minio_api = 1
minio_console = 2
[env.vars]
BAD = "{{state.infra.ports.minio}}"
[state.infra]
driver = "docker-compose"
[[state.infra.services.minio.ports]]
container = 9000
port_ref = "minio_api"
[[state.infra.services.minio.ports]]
container = 9001
port_ref = "minio_console"
`,
      );
      expect(() =>
        renderEnv({
          config: badShorthandConfig,
          worktree: {
            slug: "feat-login",
            workspace_id: "a1b2c3d4e5f60708",
            path: dir,
            primary_path: path.join(dir, "primary"),
            branch: "feat/login",
            is_primary: "false",
            slot: "1",
          },
          ports,
          baseVars: {},
          stateContext: { infra: stateVars },
        }),
      ).toThrow(EnvTemplateError);

      // Explicit COMPOSE_PROJECT_NAME in [env.vars] overrides the auto-injected value.
      const overrideConfig = parseWtlaneConfig(
        `
version = 1
[project]
name = "shop"
[env.vars]
COMPOSE_PROJECT_NAME = "custom_{{state.infra.project_name}}"
[state.infra]
driver = "docker-compose"
`,
      );
      const customRendered = renderEnv({
        config: overrideConfig,
        worktree: {
          slug: "feat-login",
          workspace_id: "a1b2c3d4e5f60708",
          path: dir,
          primary_path: path.join(dir, "primary"),
          branch: "feat/login",
          is_primary: "false",
          slot: "1",
        },
        ports: {},
        baseVars: {},
        stateContext: { infra: stateVars },
      });
      expect(customRendered.mergedVars.COMPOSE_PROJECT_NAME).toBe(`custom_${expectedProject}`);
    });
  });

  describe("Registry schema validation for docker-compose metadata", () => {
    it("validates docker-compose resource metadata and rejects unsafe/missing project_name", () => {
      const validMeta: DockerComposeResourceMeta = {
        kind: "docker-compose",
        project_name: "wtlane_acme_feat_a1b2",
        override_file: "/repo/wt/.wtlane/docker-compose.override.yml",
        compose_files: ["docker-compose.yml"],
        down_volumes: true,
      };
      expect(resourceMetadataSchema.safeParse(validMeta).success).toBe(true);
      expect(() => assertRegistrySafe(validMeta)).not.toThrow();

      // Missing project_name
      expect(
        resourceMetadataSchema.safeParse({
          kind: "docker-compose",
          override_file: ".wtlane/docker-compose.override.yml",
        }).success,
      ).toBe(false);

      // Non-wtlane_ project_name
      expect(
        resourceMetadataSchema.safeParse({
          kind: "docker-compose",
          project_name: "manual_stack",
        }).success,
      ).toBe(false);

      // Control character in override_file
      expect(
        resourceMetadataSchema.safeParse({
          kind: "docker-compose",
          project_name: "wtlane_acme_feat_a1b2",
          override_file: ".wtlane/override\n.yml",
        }).success,
      ).toBe(false);
    });

    it("rejects colliding override_file or project_name_prefix across multiple docker-compose states and allows distinct ones", () => {
      // Duplicate default override_file
      expect(() =>
        parseWtlaneConfig(`
version = 1
[project]
name = "multi"
[state.infra]
driver = "docker-compose"
project_name_prefix = "wtlane_infra_"
[state.monitoring]
driver = "docker-compose"
project_name_prefix = "wtlane_mon_"
`),
      ).toThrow(/override_file/);

      // Duplicate equivalent override_file via `./` prefix
      expect(() =>
        parseWtlaneConfig(`
version = 1
[project]
name = "multi"
[state.infra]
driver = "docker-compose"
project_name_prefix = "wtlane_infra_"
override_file = ".wtlane/shared.override.yml"
[state.monitoring]
driver = "docker-compose"
project_name_prefix = "wtlane_mon_"
override_file = "./.wtlane/shared.override.yml"
`),
      ).toThrow(/override_file/);

      // Colliding project_name_prefix (identical default `wtlane_` or equivalent `wtlane_multi_`)
      expect(() =>
        parseWtlaneConfig(`
version = 1
[project]
name = "multi"
[state.infra]
driver = "docker-compose"
override_file = ".wtlane/infra.override.yml"
[state.monitoring]
driver = "docker-compose"
project_name_prefix = "wtlane_multi_"
override_file = ".wtlane/monitoring.override.yml"
`),
      ).toThrow(/project_name_prefix/);

      // Distinct override_file and distinct project_name_prefix -> succeeds
      const valid = parseWtlaneConfig(`
version = 1
[project]
name = "multi"
[state.infra]
driver = "docker-compose"
project_name_prefix = "wtlane_infra_"
override_file = ".wtlane/infra.override.yml"
[state.monitoring]
driver = "docker-compose"
project_name_prefix = "wtlane_mon_"
override_file = ".wtlane/monitoring.override.yml"
`);
      expect(Object.keys(valid.state)).toEqual(["infra", "monitoring"]);
    });

    it("includes COMPOSE_PROJECT_NAME guidance comment in wtlane init output when a compose file is detected", async () => {
      const dir = await makeTempDir("wtlane-m3-init-guidance-");
      await writeFile(path.join(dir, "docker-compose.yml"), "services: {}\n", "utf8");
      const initRes = await runInit({ cwd: dir });
      const generated = await readFile(initRes.configPath, "utf8");
      expect(generated).toContain("COMPOSE_PROJECT_NAME");
      expect(generated).toContain("{{state.infra.project_name}}");
    });
  });

  describe("Orchestrator two-phase short-lock rollback boundary", () => {
    it("rolls back a newly created compose project when env delivery fails, without tearing down pre-existing resources", async () => {
      const root = await makeTempDir("wtlane-m3-rollback-");
      const stateDir = await makeTempDir("wtlane-m3-rollback-state-");
      const repoDir = path.join(root, "repo");
      await mkdir(repoDir, { recursive: true });

      const runGit = async (args: string[]): Promise<void> => {
        await execFileAsync(
          "git",
          ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
          { cwd: repoDir, encoding: "utf8" },
        );
      };

      await runGit(["init", "-b", "main"]);
      await writeFile(
        path.join(repoDir, "docker-compose.yml"),
        'services:\n  cache:\n    image: redis:7-alpine\n    ports:\n      - "6379:6379"\n',
        "utf8",
      );
      await writeFile(
        path.join(repoDir, "wtlane.toml"),
        `version = 1
[project]
name = "rb"
[ports]
pool = [53000, 53999]
slot_size = 10
[ports.services]
cache = 0
[env]
output_mode = "file"
target = ".env.wtlane"
[state.infra]
driver = "docker-compose"
[[state.infra.services.cache.ports]]
container = 6379
port_ref = "cache"
`,
        "utf8",
      );
      // Plant an unmanaged `.env.wtlane` so env delivery fails AFTER compose provision succeeds.
      await writeFile(path.join(repoDir, ".env.wtlane"), "# manually edited\nFOO=bar\n", "utf8");
      await runGit(["add", "docker-compose.yml", "wtlane.toml"]);
      await runGit(["commit", "-m", "init"]);

      const wtDir = path.join(root, "wt-rollback");
      await runGit(["worktree", "add", "-b", "feat/rollback", wtDir]);
      // Plant an unmanaged `.env.wtlane` in the linked worktree so env delivery fails AFTER compose provision succeeds.
      await rm(path.join(repoDir, ".env.wtlane"), { force: true });
      await writeFile(path.join(wtDir, ".env.wtlane"), "# manually edited\nFOO=bar\n", "utf8");

      const dockerCalls: Array<readonly string[]> = [];
      const mockRunner: ComposeCommandRunner = async (_cmd, args) => {
        dockerCalls.push(args);
        if (args[0] === "compose" && args[1] === "version") {
          return { stdout: "v2.29.1\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };
      const driverRegistry = createDefaultDriverRegistry({
        dockerCompose: { runner: mockRunner },
      });

      await expect(
        runUp({ worktreePath: wtDir, registry: { stateDir }, driverRegistry }),
      ).rejects.toThrow(UnmanagedEnvFileError);

      // Brand-new compose project must have been torn down on rollback, and registry stays clean.
      expect(dockerCalls.some((args) => args.includes("up"))).toBe(true);
      expect(dockerCalls.some((args) => args.includes("down"))).toBe(true);
      const regAfterFail = await readRegistry({ stateDir });
      expect(Object.keys(regAfterFail.workspaces)).toHaveLength(0);

      // Now remove the unmanaged file so initial `up` succeeds.
      await rm(path.join(wtDir, ".env.wtlane"), { force: true });
      dockerCalls.length = 0;
      await runUp({ worktreePath: wtDir, registry: { stateDir }, driverRegistry });
      expect(Object.keys((await readRegistry({ stateDir })).workspaces)).toHaveLength(1);

      // Overwrite `.env.wtlane` with an unmanaged file and re-run `up`: failure must NOT tear down the pre-existing compose project.
      await writeFile(path.join(wtDir, ".env.wtlane"), "# user takeover\nFOO=baz\n", "utf8");
      dockerCalls.length = 0;
      await expect(
        runUp({ worktreePath: wtDir, registry: { stateDir }, driverRegistry }),
      ).rejects.toThrow(UnmanagedEnvFileError);
      expect(dockerCalls.some((args) => args.includes("down"))).toBe(false);
    });
  });
});
