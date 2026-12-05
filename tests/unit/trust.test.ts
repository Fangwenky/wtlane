import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonEnvelope } from "../../src/cli/output.js";
import { createProgram, EXIT_OK } from "../../src/cli/program.js";
import { parseWtlaneConfig } from "../../src/config/index.js";
import {
  computeTrustFingerprint,
  evaluateRepoTrust,
  extractRepoScripts,
  runDown,
  runTrust,
  runUp,
  TRUST_APPROVAL_HINT,
} from "../../src/core/index.js";
import {
  buildRepoKey,
  ensureRepoConfigsDir,
  resolveRepoSidecarConfigPath,
  resolveTrustPath,
} from "../../src/utils/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  return stdout.trim();
}

describe("M1 Module 1: Repository script supply-chain trust gate (wtlane trust)", () => {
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

  async function initRepoWithWorktree(
    root: string,
    wtlaneToml?: string,
  ): Promise<{ primaryDir: string; linkedDir: string }> {
    const primaryDir = path.join(root, "repo");
    const linkedDir = path.join(root, "wt-feat");
    await mkdir(primaryDir, { recursive: true });
    await git(primaryDir, ["init", "-b", "main"]);
    await writeFile(path.join(primaryDir, "README.md"), "# trust demo\n", "utf8");
    if (wtlaneToml !== undefined) {
      await writeFile(path.join(primaryDir, "wtlane.toml"), wtlaneToml, "utf8");
    }
    await git(primaryDir, ["add", "."]);
    await git(primaryDir, ["commit", "-m", "init"]);
    await git(primaryDir, ["worktree", "add", "-b", "feat/trust", linkedDir]);
    return {
      primaryDir: await realpath(primaryDir),
      linkedDir: await realpath(linkedDir),
    };
  }

  it("writes trust.json with 0o600 permissions, verifies SHA-256 fingerprints, and invalidates on script changes", async () => {
    const root = await makeTempDir("wtlane-trust-fp-");
    const stateDir = await makeTempDir("wtlane-trust-state-");
    const { primaryDir, linkedDir } = await initRepoWithWorktree(
      root,
      `version = 1
[project]
name = "trust-demo"
[env]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
deps = "off"
post_create = "echo hello-create"
post_up = "echo hello-up"
pre_down = "echo hello-down"
`,
    );

    // 1. Before approval: status is untrusted
    const initialStatus = await runTrust({
      worktreePath: primaryDir,
      stateDir,
      status: true,
    });
    expect(initialStatus.evaluation.status).toBe("untrusted");
    expect(initialStatus.evaluation.allowed).toBe(false);
    expect(initialStatus.evaluation.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(initialStatus.evaluation.commands).toEqual([
      { label: "bootstrap.post_create", command: "echo hello-create" },
      { label: "bootstrap.post_up", command: "echo hello-up" },
      { label: "bootstrap.pre_down", command: "echo hello-down" },
    ]);

    // 2. Approve via runTrust -> writes trust.json with mode 0o600
    const approved = await runTrust({
      worktreePath: primaryDir,
      stateDir,
    });
    expect(approved.action).toBe("trusted");
    expect(approved.evaluation.status).toBe("trusted");
    expect(approved.evaluation.allowed).toBe(true);

    const trustPath = resolveTrustPath({ stateDir });
    const fileStat = await stat(trustPath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    // Linked worktree with identical wtlane.toml shares canonical repo config path -> trusted!
    const linkedStatus = await runTrust({
      worktreePath: linkedDir,
      stateDir,
      status: true,
    });
    expect(linkedStatus.evaluation.status).toBe("trusted");
    expect(linkedStatus.evaluation.allowed).toBe(true);

    // 3. Mutating a hook script invalidates the old fingerprint immediately -> status: "changed"
    await writeFile(
      path.join(linkedDir, "wtlane.toml"),
      `version = 1
[project]
name = "trust-demo"
[env]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
deps = "off"
post_create = "echo mutated-create"
post_up = "echo hello-up"
pre_down = "echo hello-down"
`,
      "utf8",
    );

    const changedStatus = await runTrust({
      worktreePath: linkedDir,
      stateDir,
      status: true,
    });
    expect(changedStatus.evaluation.status).toBe("changed");
    expect(changedStatus.evaluation.allowed).toBe(false);
    expect(changedStatus.evaluation.fingerprint).not.toBe(
      changedStatus.evaluation.storedFingerprint,
    );

    // 4. Deterministic fingerprint formula verification
    const cfg = parseWtlaneConfig(await readFile(path.join(linkedDir, "wtlane.toml"), "utf8"));
    const scripts = extractRepoScripts(cfg);
    expect(changedStatus.evaluation.canonicalConfigPath).toBeTruthy();
    const expectedFp = computeTrustFingerprint(
      changedStatus.evaluation.canonicalConfigPath ?? "",
      scripts,
    );
    expect(changedStatus.evaluation.fingerprint).toBe(expectedFp);

    // 5. Revoke clears stored entry
    const revoked = await runTrust({
      worktreePath: primaryDir,
      stateDir,
      revoke: true,
    });
    expect(revoked.action).toBe("revoked");
    expect(revoked.revoked).toBe(true);
    expect(revoked.evaluation.status).toBe("untrusted");
  });

  it("trusts local sidecar configs under $WTLANE_CONFIG_DIR/repos/ by default", async () => {
    const root = await makeTempDir("wtlane-trust-sidecar-");
    const stateDir = await makeTempDir("wtlane-trust-sidecar-state-");
    const configDir = await makeTempDir("wtlane-trust-sidecar-cfg-");
    const { primaryDir } = await initRepoWithWorktree(root);

    const gitCommonDir = await realpath(path.join(primaryDir, ".git"));
    const repoKey = buildRepoKey(gitCommonDir);
    await ensureRepoConfigsDir({ configDir });
    const sidecarPath = resolveRepoSidecarConfigPath(repoKey, { configDir });
    await writeFile(
      sidecarPath,
      `version = 1
[project]
name = "sidecar-trust"
[env]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
deps = "off"
post_create = "echo sidecar-hook"
`,
      "utf8",
    );

    const status = await runTrust({
      worktreePath: primaryDir,
      stateDir,
      configDir,
      env: { WTLANE_CONFIG_DIR: configDir, WTLANE_STATE_DIR: stateDir },
      status: true,
    });
    expect(status.evaluation.status).toBe("sidecar-trusted");
    expect(status.evaluation.allowed).toBe(true);

    // Also test evaluateRepoTrust directly
    const direct = await evaluateRepoTrust({
      config: parseWtlaneConfig(await readFile(sidecarPath, "utf8")),
      configSource: "sidecar",
      configPath: sidecarPath,
      repoKey,
      worktree: status.worktree,
      stateOptions: { stateDir },
    });
    expect(direct.status).toBe("sidecar-trusted");
    expect(direct.allowed).toBe(true);
  });

  it("blocks silent execution of untrusted repo hooks in non-TTY runUp/runDown until wtlane trust is approved", async () => {
    const root = await makeTempDir("wtlane-trust-gate-");
    const stateDir = await makeTempDir("wtlane-trust-gate-state-");
    const markerCreate = path.join(root, "post-create-ran.txt");
    const markerUp = path.join(root, "post-up-ran.txt");
    const markerDown = path.join(root, "pre-down-ran.txt");

    const createCmd = `printf ok > ${JSON.stringify(markerCreate)}`;
    const upCmd = `printf ok > ${JSON.stringify(markerUp)}`;
    const downCmd = `printf ok > ${JSON.stringify(markerDown)}`;

    const { primaryDir, linkedDir } = await initRepoWithWorktree(
      root,
      `version = 1
[project]
name = "trust-gate"
[ports]
pool = [54100, 54199]
slot_size = 10
[ports.services]
web = 0
[env]
output_mode = "none"
[proxy]
mode = "off"
[bootstrap]
deps = "off"
post_create = ${JSON.stringify(createCmd)}
post_up = ${JSON.stringify(upCmd)}
pre_down = ${JSON.stringify(downCmd)}
`,
    );

    // 1. Untrusted `runUp`: MUST NOT execute post_create or post_up, and MUST warn with TRUST_APPROVAL_HINT
    const untrustedUp = await runUp({
      worktreePath: linkedDir,
      registry: { stateDir },
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    });
    expect(untrustedUp.bootstrap?.postCreate?.executed).toBe(false);
    expect(untrustedUp.postUpHook?.executed).toBe(false);
    expect(untrustedUp.warnings.some((w) => w.includes(TRUST_APPROVAL_HINT))).toBe(true);
    await expect(access(markerCreate)).rejects.toThrow();
    await expect(access(markerUp)).rejects.toThrow();

    // 2. Untrusted `runDown`: MUST NOT execute pre_down
    const untrustedDown = await runDown({
      worktreePath: linkedDir,
      registry: { stateDir },
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    });
    expect(untrustedDown.preDownHook?.executed).toBe(false);
    expect(untrustedDown.warnings.some((w) => w.includes(TRUST_APPROVAL_HINT))).toBe(true);
    await expect(access(markerDown)).rejects.toThrow();

    // 3. Approve via `wtlane trust` CLI (--json) and verify commands now execute
    let cliStdout = "";
    let cliExit = -1;
    const program = createProgram({
      cwd: primaryDir,
      stateDir,
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
      stdout: (chunk) => {
        cliStdout += chunk;
      },
      stderr: () => {},
      onExitCode: (code) => {
        cliExit = code;
      },
    });
    await program.parseAsync(["node", "wtlane", "trust", "--json"]);
    expect(cliExit).toBe(EXIT_OK);
    const trustEnvelope = JSON.parse(cliStdout) as JsonEnvelope<{
      action: string;
      status: string;
      allowed: boolean;
      fingerprint: string;
    }>;
    expect(trustEnvelope.ok).toBe(true);
    expect(trustEnvelope.data?.action).toBe("trusted");
    expect(trustEnvelope.data?.status).toBe("trusted");
    expect(trustEnvelope.data?.allowed).toBe(true);

    // 4. Now `runUp` executes post_create + post_up and `runDown` executes pre_down
    const trustedUp = await runUp({
      worktreePath: linkedDir,
      registry: { stateDir },
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    });
    expect(trustedUp.bootstrap?.postCreate?.executed).toBe(true);
    expect(trustedUp.postUpHook?.executed).toBe(true);
    expect(await readFile(markerCreate, "utf8")).toBe("ok");
    expect(await readFile(markerUp, "utf8")).toBe("ok");

    const trustedDown = await runDown({
      worktreePath: linkedDir,
      registry: { stateDir },
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
    });
    expect(trustedDown.preDownHook?.executed).toBe(true);
    expect(await readFile(markerDown, "utf8")).toBe("ok");

    // 5. CLI --status and --revoke --json
    let statusOut = "";
    const statusProg = createProgram({
      cwd: primaryDir,
      stateDir,
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
      stdout: (chunk) => {
        statusOut += chunk;
      },
      stderr: () => {},
      onExitCode: (code) => {
        cliExit = code;
      },
    });
    await statusProg.parseAsync(["node", "wtlane", "trust", "--status", "--json"]);
    expect(cliExit).toBe(EXIT_OK);
    const statusEnv = JSON.parse(statusOut) as JsonEnvelope<{ status: string }>;
    expect(statusEnv.data?.status).toBe("trusted");

    let revokeOut = "";
    const revokeProg = createProgram({
      cwd: primaryDir,
      stateDir,
      env: { ...process.env, WTLANE_STATE_DIR: stateDir },
      stdout: (chunk) => {
        revokeOut += chunk;
      },
      stderr: () => {},
      onExitCode: (code) => {
        cliExit = code;
      },
    });
    await revokeProg.parseAsync(["node", "wtlane", "trust", "--revoke", "--json"]);
    expect(cliExit).toBe(EXIT_OK);
    const revokeEnv = JSON.parse(revokeOut) as JsonEnvelope<{ revoked: boolean; status: string }>;
    expect(revokeEnv.data?.revoked).toBe(true);
    expect(revokeEnv.data?.status).toBe("untrusted");
  });
});
