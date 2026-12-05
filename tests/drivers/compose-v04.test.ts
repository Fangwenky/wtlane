import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import {
  type DockerComposeStateConfig,
  loadWtlaneConfig,
  parseWtlaneConfig,
  renderEnv,
} from "../../src/config/index.js";
import {
  createEmptyRegistry,
  type Registry,
  runDoctor,
  runDown,
  runInit,
  runUp,
} from "../../src/core/index.js";
import {
  analyzeComposeFiles,
  type ComposeCommandRunner,
  createDefaultDriverRegistry,
  DockerComposeDriver,
  type DriverContext,
  DriverError,
  isComposeResetSupported,
  normalizeComposePortEntry,
  renderComposeOverrideYaml,
  resolveAutoRemappedComposePorts,
} from "../../src/drivers/index.js";
import { PortlessBackend, ProxyManager } from "../../src/proxy/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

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
    projectName: "shop",
    workspaceId: "a1b2c3d4e5f60708a1b2c3d4e5f60708a1b2c3d4e5f60708a1b2c3d4e5f60708",
    slug: "feat-zero",
    slot: 1,
    worktreePath,
    primaryWorktreePath: worktreePath,
    repoCommonDir: path.join(worktreePath, ".git"),
    isPrimary: false,
    ports: { web: 14010 },
    portsPool: [14000, 19999],
    slotSize: 10,
    baseVars: {},
    hostEnv: { PATH: process.env.PATH ?? "" },
    registry,
    ...overrides,
  };
}

function createUnusedPortlessManager(): ProxyManager {
  return new ProxyManager({
    portless: new PortlessBackend({
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "not installed" }),
    }),
  });
}

describe("M1 Module 3: Zero-config Docker Compose v0.4.0 capabilities", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
    const canonical = await realpath(raw);
    tempDirs.push(canonical);
    return canonical;
  }

  it("handles container_name with !reset null on >= 2.24.4, scalar rename on < 2.24.4, aliases on internal networks only, and doctor warning", async () => {
    expect(isComposeResetSupported({ major: 2, minor: 24, patch: 4, raw: "2.24.4" })).toBe(true);
    expect(isComposeResetSupported({ major: 2, minor: 29, patch: 1, raw: "v2.29.1" })).toBe(true);
    expect(isComposeResetSupported({ major: 2, minor: 24, patch: 3, raw: "2.24.3" })).toBe(false);
    expect(isComposeResetSupported({ major: 2, minor: 20, patch: 0, raw: "2.20.0" })).toBe(false);

    const dir = await makeTempDir("wtlane-compose-reset-");
    await writeFile(
      path.join(dir, "docker-compose.yml"),
      `services:
  db:
    image: postgres:16-alpine
    container_name: acme_primary_pg
    networks:
      - backend
      - shared_ext
  cache:
    image: redis:7-alpine
    container_name: cache
networks:
  backend:
    ipam:
      config:
        - subnet: 172.28.0.0/16
  shared_ext:
    external: true
volumes:
  pg_data: {}
  ext_vol:
    external: true
`,
      "utf8",
    );

    // 1. Compose >= 2.24.4: container_name -> `!reset null`, aliases on `backend` ONLY (NOT `shared_ext`),
    //    `pg_data` labeled (NOT `ext_vol`), and static findings include EXTERNAL_NETWORK_SHARED & HARDCODED_SUBNET.
    const driver224 = new DockerComposeDriver({
      runner: async (_cmd, args) => {
        if (args[0] === "compose" && args[1] === "version") {
          return { stdout: "v2.29.1\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const res224 = await driver224.provision("infra", makeComposeConfig(), makeDriverContext(dir));
    expect(res224.warnings?.some((w) => w.includes("HARDCODED_CONTAINER_NAME"))).toBe(true);
    expect(res224.warnings?.some((w) => w.includes("EXTERNAL_NETWORK_SHARED"))).toBe(true);
    expect(res224.warnings?.some((w) => w.includes("HARDCODED_SUBNET"))).toBe(true);

    const override224 = await readFile(res224.meta.override_file ?? "", "utf8");
    expect(override224).toContain("container_name: !reset null");
    const doc224 = parseDocument(override224);
    const dbCnNode = doc224.getIn(["services", "db", "container_name"], true) as {
      tag?: string;
      value?: unknown;
    };
    expect(dbCnNode.tag).toBe("!reset");
    expect(dbCnNode.value === null || dbCnNode.value === "null").toBe(true);
    // db had container_name !== serviceName -> alias injected on `backend`, NEVER on `shared_ext`
    expect(doc224.getIn(["services", "db", "networks", "backend", "aliases"])).toBeDefined();
    expect(doc224.getIn(["services", "db", "networks", "shared_ext"])).toBeUndefined();
    // cache had container_name === "cache" === serviceName -> no redundant alias needed
    expect(doc224.getIn(["services", "cache", "networks"])).toBeUndefined();
    // Named volume labeling: pg_data labeled with all 4 tracking labels; ext_vol untouched
    expect(doc224.getIn(["volumes", "pg_data", "labels", "com.wtlane.managed"])).toBe("true");
    expect(doc224.getIn(["volumes", "pg_data", "labels", "com.wtlane.project"])).toBe(
      res224.meta.project_name,
    );
    expect(doc224.getIn(["volumes", "pg_data", "labels", "com.wtlane.worktree_path"])).toBe(dir);
    expect(doc224.getIn(["volumes", "ext_vol"])).toBeUndefined();

    // 2. Compose 2.22.0 (< 2.24.4) without deploy.replicas > 1: falls back to scalar rename `${projectName}-${serviceName}`
    const driver222 = new DockerComposeDriver({
      runner: async (_cmd, args) => {
        if (args[0] === "compose" && args[1] === "version") {
          return { stdout: "v2.22.0\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const res222 = await driver222.provision("infra", makeComposeConfig(), makeDriverContext(dir));
    const override222 = await readFile(res222.meta.override_file ?? "", "utf8");
    expect(override222).not.toContain("!reset");
    expect(override222).toContain(`container_name: "${res222.meta.project_name}-db"`);
    expect(override222).toContain(`container_name: "${res222.meta.project_name}-cache"`);

    // 3. Compose 2.22.0 WITH deploy.replicas > 1 -> still blocks as error!
    const replicasDir = await makeTempDir("wtlane-compose-replicas-");
    await writeFile(
      path.join(replicasDir, "docker-compose.yml"),
      `services:
  worker:
    image: alpine:3.20
    container_name: fixed_worker
    deploy:
      replicas: 2
`,
      "utf8",
    );
    await expect(
      driver222.provision("infra", makeComposeConfig(), makeDriverContext(replicasDir)),
    ).rejects.toMatchObject({ code: "COMPOSE_STATIC_ANALYSIS_BLOCKED" });

    // 4. `wtlane doctor` warns when Compose version is 2.20.0 <= v < 2.24.4
    const repoDir = await makeTempDir("wtlane-doc-compose-ver-");
    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(path.join(repoDir, ".gitignore"), ".wtlane/\n.env.local\n", "utf8");
    await writeFile(
      path.join(repoDir, "docker-compose.yml"),
      "services:\n  db:\n    image: postgres:16\n",
      "utf8",
    );
    await writeFile(
      path.join(repoDir, "wtlane.toml"),
      `version = 1
[project]
name = "ver-check"
[proxy]
mode = "off"
[state.infra]
driver = "docker-compose"
`,
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    const doctorRes = await runDoctor({
      worktreePath: repoDir,
      proxyManager: createUnusedPortlessManager(),
      dockerRunner: async (_cmd, args) => {
        if (args[0] === "info") {
          return { stdout: "25.0.0\n", stderr: "" };
        }
        return { stdout: "v2.22.0\n", stderr: "" };
      },
      lookupLocalhost: async () => [{ address: "127.0.0.1", family: 4 }],
      probeLoopbackBind: async () => ({ ok: true }),
    });
    const verCheck = doctorRes.checks.find((c) => c.id === "drivers.docker.compose_version");
    expect(verCheck?.severity).toBe("warn");
    expect(verCheck?.fix_hint).toContain("2.24.4");
  });

  it("flattens Compose files via `docker compose config --format json` when extends or include is detected", async () => {
    const dir = await makeTempDir("wtlane-compose-extends-");
    await writeFile(
      path.join(dir, "docker-compose.yml"),
      `include:
  - ./base-services.yml
services:
  api:
    extends:
      file: common.yml
      service: base_api
`,
      "utf8",
    );

    const observedArgs: Array<readonly string[]> = [];
    const analysis = await analyzeComposeFiles({
      worktreePath: dir,
      stateName: "infra",
      config: makeComposeConfig(),
      allowAutoResetContainerName: true,
      configRunner: async (_cmd, args) => {
        observedArgs.push(args);
        return {
          stdout: JSON.stringify({
            services: {
              db: {
                image: "postgres:16",
                container_name: "included_db",
                ports: [{ target: 5432, published: "5432", protocol: "tcp", mode: "ingress" }],
              },
              api: {
                image: "node:22",
                ports: ["3000:3000"],
              },
            },
            volumes: {
              pg_included_data: {},
            },
          }),
          stderr: "",
        };
      },
    });

    expect(analysis.hasExtendsOrInclude).toBe(true);
    expect(analysis.usedFlattenedConfig).toBe(true);
    expect(observedArgs[0]).toEqual([
      "compose",
      "-f",
      path.join(dir, "docker-compose.yml"),
      "config",
      "--format",
      "json",
    ]);
    expect(analysis.serviceNames).toEqual(["db", "api"]);
    expect(analysis.containerNames).toEqual({ db: "included_db" });
    expect(analysis.managedNamedVolumes).toEqual(["pg_included_data"]);
  });

  it("losslessly auto-remaps all short/long port forms, honors manual precedence, allocates contiguous ranges, enforces >16 limit & invariant", async () => {
    // Parse fidelity checks
    expect(normalizeComposePortEntry("3000")).toMatchObject({
      syntax: "short",
      hasHostPort: false,
      containerPort: 3000,
    });
    expect(normalizeComposePortEntry("127.0.0.1:8080:80/udp")).toMatchObject({
      syntax: "short",
      hasHostPort: true,
      hostIp: "127.0.0.1",
      hostPortStart: 8080,
      containerPort: 80,
      protocol: "udp",
    });
    expect(normalizeComposePortEntry("[::1]:8080:80")).toMatchObject({
      syntax: "short",
      hasHostPort: true,
      hostIp: "::1",
      hostPortStart: 8080,
      containerPort: 80,
    });
    expect(normalizeComposePortEntry("8000-8002:8000-8002")).toMatchObject({
      syntax: "short",
      hasHostPort: true,
      hostPortStart: 8000,
      hostPortEnd: 8002,
      containerPortStart: 8000,
      containerPortEnd: 8002,
    });
    const interpolatedSpec = `\${APP_PORT:-3000}:3000`;
    expect(normalizeComposePortEntry(interpolatedSpec)).toMatchObject({
      syntax: "short",
      hasHostPort: true,
      hostPort: `\${APP_PORT:-3000}`,
      containerPort: 3000,
    });
    expect(
      normalizeComposePortEntry({
        target: 9000,
        published: 9000,
        host_ip: "0.0.0.0",
        protocol: "tcp",
        mode: "host",
        app_protocol: "http",
      }),
    ).toMatchObject({
      syntax: "long",
      hasHostPort: true,
      containerPort: 9000,
      protocol: "tcp",
      mode: "host",
      appProtocol: "http",
    });

    const dir = await makeTempDir("wtlane-compose-ports-");
    await writeFile(
      path.join(dir, "docker-compose.yml"),
      `services:
  app:
    image: node:22
    ports:
      - "3000"
      - "5432:5432"
      - "127.0.0.1:8080:80/udp"
      - "[::1]:8443:443"
      - "8000-8002:8000-8002"
      - "\${APP_PORT:-3001}:3001"
      - target: 9000
        published: 9000
        host_ip: 0.0.0.0
        protocol: tcp
        mode: host
        app_protocol: http
`,
      "utf8",
    );

    // Manual override on container port 5432 -> port_ref "db" (14011); rest auto-remapped from slot 14010..14029!
    const config = makeComposeConfig({
      ports_mode: "auto",
      services: {
        app: {
          ports: [{ container: 5432, port_ref: "db", bind_host: "127.0.0.1" }],
        },
      },
    });

    const ctx = makeDriverContext(dir, {
      ports: { web: 14010, db: 14011 },
      portsPool: [14000, 19999],
      slot: 0,
      slotSize: 20,
    });

    const analysis = await analyzeComposeFiles({
      worktreePath: dir,
      stateName: "infra",
      config,
      allowAutoResetContainerName: true,
    });

    const remapped = resolveAutoRemappedComposePorts({
      stateName: "infra",
      config,
      analysis,
      ctx,
    });

    const appPorts = remapped.portOverridesByService.app ?? [];
    // Strong invariant: outputPorts.length >= originalPorts.length (7 === 7)
    expect(appPorts.length).toBe(7);
    // Container-only port preserved verbatim
    expect(appPorts[0]).toEqual({ syntax: "short", spec: "3000" });
    // Manual override took precedence for 5432
    expect(appPorts[1]).toEqual({ syntax: "short", spec: "127.0.0.1:14011:5432" });
    // Auto-remapped short with protocol preserved
    expect(appPorts[2]).toEqual({ syntax: "short", spec: "127.0.0.1:14000:80/udp" });
    // Auto-remapped IPv6 preserved
    expect(appPorts[3]).toEqual({ syntax: "short", spec: "[::1]:14001:443" });
    // Contiguous range 3 ports (14002-14004)
    expect(appPorts[4]).toEqual({ syntax: "short", spec: "127.0.0.1:14002-14004:8000-8002" });
    // Interpolated port auto-remapped
    expect(appPorts[5]).toEqual({ syntax: "short", spec: "127.0.0.1:14005:3001" });
    // Long syntax preserved with narrowed host_ip and all metadata intact
    expect(appPorts[6]).toEqual({
      syntax: "long",
      target: 9000,
      published: 14006,
      host_ip: "127.0.0.1",
      protocol: "tcp",
      mode: "host",
      app_protocol: "http",
    });

    // Exposed template vars & WTLANE_PORT_* env vars
    expect(remapped.portVars.app_5432).toBe("14011");
    expect(remapped.portVars.app_80).toBe("14000");
    expect(remapped.portVars.app_9000).toBe("14006");
    expect(remapped.wtlanePortEnvVars.WTLANE_PORT_APP_5432).toBe("14011");
    expect(remapped.wtlanePortEnvVars.WTLANE_PORT_APP_80).toBe("14000");
    expect(remapped.wtlanePortEnvVars.WTLANE_PORT_APP_9000).toBe("14006");

    // Verify env renderer exposes both {{state.infra.ports.app_9000}} and WTLANE_PORT_APP_9000
    const fullCfg = parseWtlaneConfig(`version = 1
[project]
name = "shop"
[ports]
pool = [14000, 19999]
slot_size = 20
[ports.services]
web = 10
db = 11
[env.vars]
MY_MINIO_PORT = "{{state.infra.ports.app_9000}}"
[state.infra]
driver = "docker-compose"
ports_mode = "auto"
`);
    const rendered = renderEnv({
      config: fullCfg,
      worktree: {
        slug: "feat-zero",
        workspace_id: ctx.workspaceId,
        path: dir,
        primary_path: dir,
        branch: "feat/zero",
        is_primary: "false",
        slot: "0",
      },
      ports: { web: 14010, db: 14011 },
      baseVars: {},
      stateContext: {
        infra: {
          project_name: "wtlane_shop_feat-zero_a1b2",
          override_file: path.join(dir, ".wtlane/docker-compose.override.yml"),
          ports: remapped.portVars,
        },
      },
    });
    expect(rendered.mergedVars.MY_MINIO_PORT).toBe("14006");
    expect(rendered.mergedVars.WTLANE_PORT_APP_9000).toBe("14006");

    // Range > 16 ports MUST fail safely
    const hugeDir = await makeTempDir("wtlane-compose-huge-range-");
    await writeFile(
      path.join(hugeDir, "docker-compose.yml"),
      'services:\n  media:\n    image: alpine\n    ports:\n      - "7000-7020:7000-7020"\n',
      "utf8",
    );
    const hugeAnalysis = await analyzeComposeFiles({
      worktreePath: hugeDir,
      stateName: "infra",
      config: makeComposeConfig({ ports_mode: "auto" }),
      allowAutoResetContainerName: true,
    });
    expect(() =>
      resolveAutoRemappedComposePorts({
        stateName: "infra",
        config: makeComposeConfig({ ports_mode: "auto" }),
        analysis: hugeAnalysis,
        ctx: makeDriverContext(hugeDir, { slotSize: 50 }),
      }),
    ).toThrow(DriverError);

    // Direct invariant assertion in renderComposeOverrideYaml throws if output < original
    expect(() =>
      renderComposeOverrideYaml({
        serviceNames: ["app"],
        managedPortsByService: {},
        portOverridesByService: {
          app: [{ syntax: "short", spec: "127.0.0.1:14000:80" }],
        },
        originalPortCounts: { app: 2 },
        projectName: "wtlane_shop_a1b2",
        workspaceId: ctx.workspaceId,
      }),
    ).toThrow(/invariant/i);
  });

  it("supports wtlane down --volumes vs default down preserving volumes, and init --global --auto-isolate enables [state.infra]", async () => {
    const root = await makeTempDir("wtlane-compose-down-vol-");
    const stateDir = await makeTempDir("wtlane-compose-down-state-");
    const configDir = await makeTempDir("wtlane-compose-down-cfg-");
    const repoDir = path.join(root, "repo");
    const linkedDir = path.join(root, "wt-linked");
    await mkdir(repoDir, { recursive: true });
    await git(repoDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(repoDir, "docker-compose.yml"),
      `services:
  redis:
    image: redis:7-alpine
    ports:
      - "6379:6379"
volumes:
  redis_data: {}
`,
      "utf8",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "init"]);

    // 1. `wtlane init --global --auto-isolate` auto-enables `[state.infra]` with `ports_mode = "auto"`
    const initRes = await runInit({
      cwd: repoDir,
      global: true,
      autoIsolate: true,
      configDir,
      env: { WTLANE_CONFIG_DIR: configDir },
    });
    expect(initRes.isolatedStates.some((s) => s.driver === "docker-compose")).toBe(true);
    const loadedSidecar = await loadWtlaneConfig(initRes.configPath);
    expect(loadedSidecar.state.infra).toMatchObject({
      driver: "docker-compose",
      compose_files: ["docker-compose.yml"],
      ports_mode: "auto",
    });
    expect(loadedSidecar.env.vars.COMPOSE_PROJECT_NAME).toBeUndefined();

    await git(repoDir, ["worktree", "add", "-b", "feat/down-vol", linkedDir]);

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

    // 2. Up -> default down MUST NOT pass `-v`
    await runUp({
      worktreePath: linkedDir,
      configDir,
      registry: { stateDir },
      env: { WTLANE_CONFIG_DIR: configDir, WTLANE_STATE_DIR: stateDir },
      driverRegistry,
      noProxy: true,
    });
    dockerCalls.length = 0;
    await runDown({
      worktreePath: linkedDir,
      configDir,
      registry: { stateDir },
      env: { WTLANE_CONFIG_DIR: configDir, WTLANE_STATE_DIR: stateDir },
      driverRegistry,
    });
    const defaultDown = dockerCalls.find((a) => a.includes("down"));
    expect(defaultDown).toBeDefined();
    expect(defaultDown?.includes("-v")).toBe(false);

    // 3. Up -> `down --volumes` MUST pass `-v`
    await runUp({
      worktreePath: linkedDir,
      configDir,
      registry: { stateDir },
      env: { WTLANE_CONFIG_DIR: configDir, WTLANE_STATE_DIR: stateDir },
      driverRegistry,
      noProxy: true,
    });
    dockerCalls.length = 0;
    await runDown({
      worktreePath: linkedDir,
      configDir,
      registry: { stateDir },
      env: { WTLANE_CONFIG_DIR: configDir, WTLANE_STATE_DIR: stateDir },
      driverRegistry,
      volumes: true,
    });
    const volDown = dockerCalls.find((a) => a.includes("down"));
    expect(volDown).toBeDefined();
    expect(volDown?.includes("-v")).toBe(true);
  });

  it("excludes fixed-name shared volumes from managedNamedVolumes, avoids misclassifying flattened extends/include project volumes, and preserves long-syntax port ranges in manual mode", async () => {
    // 1. P0: Fixed-name shared volumes are NEVER labeled with com.wtlane.managed="true"
    const fixedVolDir = await makeTempDir("wtlane-compose-fixed-vol-");
    await writeFile(
      path.join(fixedVolDir, "docker-compose.yml"),
      `services:
  db:
    image: postgres:16
volumes:
  pg_data: {}
  shared_corp:
    name: corp_shared_pg_volume
  ext_vol:
    external: true
`,
      "utf8",
    );

    const fixedAnalysis = await analyzeComposeFiles({
      worktreePath: fixedVolDir,
      stateName: "infra",
      config: makeComposeConfig({
        volumes: { strategy: "project_scoped", external_policy: "warn", down_volumes: false },
      }),
      allowAutoResetContainerName: true,
    });
    expect(fixedAnalysis.managedNamedVolumes).toEqual(["pg_data"]);
    expect(fixedAnalysis.managedNamedVolumes).not.toContain("shared_corp");
    expect(fixedAnalysis.managedNamedVolumes).not.toContain("ext_vol");
    expect(fixedAnalysis.warnings.some((f) => f.id === "EXTERNAL_OR_FIXED_VOLUME")).toBe(true);

    const overrideYaml = renderComposeOverrideYaml({
      serviceNames: fixedAnalysis.serviceNames,
      managedPortsByService: {},
      projectName: "wtlane_demo_a1b2",
      workspaceId: "a".repeat(64),
      worktreePath: fixedVolDir,
      repoCommonDir: path.join(fixedVolDir, ".git"),
      managedNamedVolumes: fixedAnalysis.managedNamedVolumes,
    });
    const parsedOverride = parseDocument(overrideYaml);
    expect(parsedOverride.getIn(["volumes", "pg_data", "labels", "com.wtlane.managed"])).toBe(
      "true",
    );
    expect(
      parsedOverride.getIn(["volumes", "pg_data", "labels", "com.wtlane.repo_common_dir"]),
    ).toBe(path.join(fixedVolDir, ".git"));
    expect(parsedOverride.getIn(["services", "db", "labels", "com.wtlane.repo_common_dir"])).toBe(
      path.join(fixedVolDir, ".git"),
    );
    expect(parsedOverride.getIn(["volumes", "shared_corp"])).toBeUndefined();
    expect(parsedOverride.getIn(["volumes", "ext_vol"])).toBeUndefined();

    // 2. P0: `extends`/`include` flattened JSON with Compose-synthesized `<project>_<vol>` name
    // MUST NOT be misclassified as fixedName, while genuinely fixed shared volumes ARE still excluded.
    const flatDir = await makeTempDir("wtlane-compose-flat-vol-");
    await writeFile(
      path.join(flatDir, "docker-compose.yml"),
      `include:
  - ./base.yml
services:
  api:
    image: node:22
`,
      "utf8",
    );

    const flatAnalysis = await analyzeComposeFiles({
      worktreePath: flatDir,
      stateName: "infra",
      config: makeComposeConfig({
        volumes: { strategy: "project_scoped", external_policy: "error", down_volumes: false },
      }),
      allowAutoResetContainerName: true,
      configRunner: async () => ({
        stdout: JSON.stringify({
          name: "myflatapp",
          services: {
            api: { image: "node:22" },
            db: { image: "postgres:16" },
          },
          volumes: {
            // Synthesized by `docker compose config --format json` -> NOT fixedName!
            pg_data: { name: "myflatapp_pg_data" },
            // Explicitly fixed name differing from `<project>_<vol>` -> MUST be fixedName!
            shared_cache: { name: "global_shared_cache" },
          },
        }),
        stderr: "",
      }),
    });
    expect(flatAnalysis.usedFlattenedConfig).toBe(true);
    expect(flatAnalysis.managedNamedVolumes).toEqual(["pg_data"]);
    expect(flatAnalysis.managedNamedVolumes).not.toContain("shared_cache");
    const volFindings = flatAnalysis.findings.filter((f) => f.id === "EXTERNAL_OR_FIXED_VOLUME");
    expect(volFindings).toHaveLength(1);
    expect(volFindings[0]?.message).toContain("shared_cache");
    expect(volFindings[0]?.message).not.toContain("pg_data");

    // 3. P1-4: `ports_mode = "manual"` preserves unmanaged long-syntax port ranges without truncating!
    const manualRangeDir = await makeTempDir("wtlane-compose-manual-range-");
    await writeFile(
      path.join(manualRangeDir, "docker-compose.yml"),
      `services:
  app:
    image: myapp:dev
    ports:
      - "5432:5432"
      - target: "8000-8002"
        published: "8000-8002"
        protocol: tcp
        mode: host
      - target: 9000
        published: 9000
        protocol: tcp
`,
      "utf8",
    );

    const rangeAnalysis = await analyzeComposeFiles({
      worktreePath: manualRangeDir,
      stateName: "infra",
      config: makeComposeConfig({
        ports_mode: "manual",
        services: {
          app: {
            ports: [{ container: 5432, port_ref: "db", bind_host: "127.0.0.1" }],
          },
        },
      }),
      allowAutoResetContainerName: true,
    });
    const rangeRemap = resolveAutoRemappedComposePorts({
      stateName: "infra",
      config: makeComposeConfig({
        ports_mode: "manual",
        services: {
          app: {
            ports: [{ container: 5432, port_ref: "db", bind_host: "127.0.0.1" }],
          },
        },
      }),
      analysis: rangeAnalysis,
      ctx: makeDriverContext(manualRangeDir, { ports: { db: 15432 } }),
    });

    const appPorts = rangeRemap.portOverridesByService.app;
    expect(appPorts).toHaveLength(3);
    expect(appPorts?.[0]).toEqual({ syntax: "short", spec: "127.0.0.1:15432:5432" });
    // Long-syntax port range MUST remain "8000-8002", NEVER truncated to 8000!
    expect(appPorts?.[1]).toMatchObject({
      syntax: "long",
      target: "8000-8002",
      published: "8000-8002",
      protocol: "tcp",
      mode: "host",
    });
    // Single-port long-syntax preserves numeric published value 9000
    expect(appPorts?.[2]).toMatchObject({
      syntax: "long",
      target: 9000,
      published: 9000,
      protocol: "tcp",
    });
  });
});
