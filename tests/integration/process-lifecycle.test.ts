import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createProgram } from "../../src/cli/program.js";
import { runDown, runUp } from "../../src/core/orchestrator.js";
import {
  buildManagedChildEnv,
  listWorkspaceLogCandidates,
  resolveExecMode,
  runManagedForegroundProcess,
} from "../../src/core/process-manager.js";
import { probePort } from "../../src/ui/probe.js";
import {
  ensureWorkspaceArtifactDir,
  resolveRegistryPath,
  resolveWorkspaceLogsDir,
  resolveWorkspaceProcsDir,
  XdgPathSecurityError,
} from "../../src/utils/xdg.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function getLatestMtimeMs(dir: string): Promise<number> {
  let latest = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      latest = Math.max(latest, await getLatestMtimeMs(fullPath));
    } else {
      const st = await stat(fullPath);
      latest = Math.max(latest, st.mtimeMs);
    }
  }
  return latest;
}

async function ensureBuiltCliPath(): Promise<string> {
  const cliPath = path.join(REPO_ROOT, "dist", "cli.js");
  const daemonPath = path.join(REPO_ROOT, "dist", "proxy-daemon.js");
  let needsBuild = false;
  try {
    const [cliStat, daemonStat, latestSrcMtime] = await Promise.all([
      stat(cliPath),
      stat(daemonPath),
      getLatestMtimeMs(path.join(REPO_ROOT, "src")),
    ]);
    if (cliStat.mtimeMs < latestSrcMtime || daemonStat.mtimeMs < latestSrcMtime) {
      needsBuild = true;
    }
  } catch {
    needsBuild = true;
  }

  if (needsBuild) {
    const tsupBin = path.join(REPO_ROOT, "node_modules", ".bin", "tsup");
    await execFileAsync(tsupBin, [], { cwd: REPO_ROOT, encoding: "utf8" });
  }
  return cliPath;
}

function spawnCliSubprocess(
  cliPath: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      resolve({ exitCode, signal, stdout, stderr });
    });
  });
}

function expectPidEsrch(pid: number): void {
  let caughtCode: string | undefined;
  try {
    process.kill(pid, 0);
  } catch (error) {
    caughtCode = (error as NodeJS.ErrnoException).code;
  }
  expect(caughtCode).toBe("ESRCH");
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const res = await execFileAsync("git", [...args], { cwd, encoding: "utf8" });
  return (res.stdout ?? "").trim();
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runCliInProcess(
  args: readonly string[],
  opts: { cwd: string; stateDir: string; env: NodeJS.ProcessEnv; isTTY?: boolean },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  const program = createProgram({
    cwd: opts.cwd,
    stateDir: opts.stateDir,
    env: opts.env,
    isTTY: opts.isTTY ?? false,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    onExitCode: (code) => {
      exitCode = code;
    },
  });
  await program.parseAsync(["node", "wtlane", ...args]);
  return { exitCode, stdout, stderr };
}

describe("v0.4 M2 process lifecycle integration", () => {
  const tempDirs: string[] = [];
  const cleanupPids: number[] = [];
  const cleanupServers: net.Server[] = [];

  async function makeGitWorkspaceFixture(): Promise<{
    readonly rootDir: string;
    readonly stateDir: string;
    readonly primaryDir: string;
    readonly linkedDir: string;
    readonly env: NodeJS.ProcessEnv;
  }> {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "wtlane-proc-int-"));
    tempDirs.push(rootDir);
    const stateDir = path.join(rootDir, "state");
    const primaryDir = path.join(rootDir, "repo");
    const linkedDir = path.join(rootDir, "wt-feat");

    await execFileAsync("git", ["init", "-b", "main", primaryDir]);
    await git(primaryDir, ["config", "user.email", "test@wtlane.local"]);
    await git(primaryDir, ["config", "user.name", "wtlane-test"]);
    await writeFile(
      path.join(primaryDir, "wtlane.toml"),
      [
        "version = 1",
        "",
        "[project]",
        'name = "proc-demo"',
        "",
        "[ports]",
        "pool = [18000, 18999]",
        "slot_size = 10",
        "",
        "[ports.services]",
        'web = { offset = 0, env = "PORT" }',
        "",
        "[proxy]",
        'mode = "off"',
        "",
      ].join("\n"),
      "utf8",
    );
    await git(primaryDir, ["add", "."]);
    await git(primaryDir, ["commit", "-m", "init"]);
    await git(primaryDir, ["worktree", "add", "-b", "feat-proc", linkedDir]);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WTLANE_STATE_DIR: stateDir,
      WTLANE_CONFIG_DIR: path.join(rootDir, "config"),
    };
    return { rootDir, stateDir, primaryDir, linkedDir, env };
  }

  afterEach(async () => {
    while (cleanupServers.length > 0) {
      const srv = cleanupServers.pop();
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
    while (cleanupPids.length > 0) {
      const pid = cleanupPids.pop();
      if (pid && pid > 1) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already dead.
          }
        }
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("terminates 3-level nested parent->child->grandchild process tree on wtlane down with 0 leftovers and immediate port release", async () => {
    const fixture = await makeGitWorkspaceFixture();
    const upRes = await runUp({
      worktreePath: fixture.linkedDir,
      registry: { stateDir: fixture.stateDir },
      env: fixture.env,
      noProxy: true,
    });
    const webPort = upRes.ports.web;
    if (webPort === undefined) {
      throw new Error("Expected web port to be allocated");
    }
    expect(webPort).toBeGreaterThanOrEqual(18000);

    const grandchildPidFile = path.join(fixture.rootDir, "grandchild.pid");
    const grandchildScript = path.join(fixture.rootDir, "grandchild.mjs");
    const childScript = path.join(fixture.rootDir, "child.mjs");
    const parentScript = path.join(fixture.rootDir, "parent.mjs");

    await writeFile(
      grandchildScript,
      `import net from "node:net";
import { writeFileSync } from "node:fs";
const srv = net.createServer();
srv.listen(${webPort}, "127.0.0.1", () => {
  writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));
  console.log("GRANDCHILD_LISTENING PORT=" + ${webPort});
});
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    await writeFile(
      childScript,
      `import { spawn } from "node:child_process";
const gc = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: "inherit" });
gc.on("exit", (code) => process.exit(code ?? 0));
`,
      "utf8",
    );
    await writeFile(
      parentScript,
      `import { spawn } from "node:child_process";
const ch = spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "inherit" });
ch.on("exit", (code) => process.exit(code ?? 0));
`,
      "utf8",
    );

    const fgPromise = runManagedForegroundProcess({
      workspaceId: upRes.worktree.workspaceId,
      command: process.execPath,
      args: [parentScript],
      cwd: fixture.linkedDir,
      env: { ...upRes.env, PATH: process.env.PATH ?? "" },
      stateOptions: { stateDir: fixture.stateDir },
      writeStdout: () => {},
      writeStderr: () => {},
      registerSignals: false,
    });

    // Wait until grandchild has bound the TCP port and ledger entry is persisted.
    const ready = await waitFor(async () => {
      const probe = await probePort(webPort, 200);
      if (!probe.listening) return false;
      try {
        const pidRaw = (await readFile(grandchildPidFile, "utf8")).trim();
        return /^\d+$/.test(pidRaw);
      } catch {
        return false;
      }
    }, 10_000);
    expect(ready).toBe(true);

    const grandchildPid = Number.parseInt((await readFile(grandchildPidFile, "utf8")).trim(), 10);
    cleanupPids.push(grandchildPid);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Wait briefly for procs ledger JSON to exist with 0o600 permissions.
    const procsDir = resolveWorkspaceProcsDir(upRes.worktree.workspaceId, {
      stateDir: fixture.stateDir,
    });
    const dirStat = await stat(procsDir);
    expect(dirStat.mode & 0o777).toBe(0o700);

    // Run `wtlane down` -> must cleanly terminate parent + child + grandchild!
    const downRes = await runDown({
      worktreePath: fixture.linkedDir,
      registry: { stateDir: fixture.stateDir },
      env: fixture.env,
      stopTimeoutMs: 2_000,
    });

    expect(downRes.stoppedProcs.length).toBeGreaterThanOrEqual(1);
    expect(["stopped", "killed"]).toContain(downRes.stoppedProcs[0]?.status);

    // Wait for foreground promise to settle and confirm 0 leftover grandchild + port released!
    await fgPromise;
    const fullyReaped = await waitFor(async () => {
      if (isPidAlive(grandchildPid)) return false;
      const probe = await probePort(webPort, 200);
      return !probe.listening;
    }, 5_000);
    expect(fullyReaped).toBe(true);
  });

  it("supports --daemon survival after CLI exit, live redacted log capture, wtlane ps, and wtlane logs", async () => {
    const fixture = await makeGitWorkspaceFixture();
    await runUp({
      worktreePath: fixture.linkedDir,
      registry: { stateDir: fixture.stateDir },
      env: fixture.env,
      noProxy: true,
    });

    const daemonScript = path.join(fixture.rootDir, "daemon-worker.mjs");
    await writeFile(
      daemonScript,
      `let n = 0;
const tick = () => {
  n += 1;
  console.log("DAEMON_TICK=" + n + " key=sk-proj-DaemonSecretToken987654 db=postgres://admin:DaemonPass99@db.local:5432/app");
};
tick();
setInterval(tick, 100);
`,
      "utf8",
    );

    const execRes = await runCliInProcess(
      ["exec", "--daemon", "--json", "--", process.execPath, daemonScript],
      { cwd: fixture.linkedDir, stateDir: fixture.stateDir, env: fixture.env },
    );
    expect(execRes.exitCode).toBe(0);
    const execEnvelope = JSON.parse(execRes.stdout) as {
      ok: boolean;
      data: {
        mode: string;
        proc_id: string;
        pid: number;
        pgid: number;
        log_path: string;
      };
    };
    expect(execEnvelope.ok).toBe(true);
    expect(execEnvelope.data.mode).toBe("daemon");
    expect(execEnvelope.data.pid).toBeGreaterThan(1);
    expect(execEnvelope.data.pgid).toBe(execEnvelope.data.pid);
    cleanupPids.push(execEnvelope.data.pgid);

    // Wait for multiple ticks to be written AFTER the CLI invocation already returned.
    const logged = await waitFor(async () => {
      try {
        const content = await readFile(execEnvelope.data.log_path, "utf8");
        return content.includes("DAEMON_TICK=2");
      } catch {
        return false;
      }
    }, 8_000);
    expect(logged).toBe(true);
    expect(isPidAlive(execEnvelope.data.pid)).toBe(true);

    // Verify 0o600 permissions & 100% redaction on disk.
    const logStat = await stat(execEnvelope.data.log_path);
    expect(logStat.mode & 0o777).toBe(0o600);
    const rawLog = await readFile(execEnvelope.data.log_path, "utf8");
    expect(rawLog).toContain("DAEMON_TICK=2");
    expect(rawLog).toContain("postgres://***:***@db.local:5432/app");
    expect(rawLog).toContain("[REDACTED]");
    expect(rawLog).not.toContain("sk-proj-DaemonSecretToken987654");
    expect(rawLog).not.toContain("DaemonPass99");

    // Verify `wtlane ps --json` lists the running daemon.
    const psRes = await runCliInProcess(["ps", "--json"], {
      cwd: fixture.linkedDir,
      stateDir: fixture.stateDir,
      env: fixture.env,
    });
    expect(psRes.exitCode).toBe(0);
    const psEnvelope = JSON.parse(psRes.stdout) as {
      ok: boolean;
      data: { processes: Array<{ proc_id: string; status: string; mode: string }> };
    };
    expect(psEnvelope.ok).toBe(true);
    expect(
      psEnvelope.data.processes.some(
        (p) =>
          p.proc_id === execEnvelope.data.proc_id && p.status === "running" && p.mode === "daemon",
      ),
    ).toBe(true);

    // Verify `wtlane logs --tail 20` outputs redacted lines.
    const logsRes = await runCliInProcess(["logs", "--tail", "20"], {
      cwd: fixture.linkedDir,
      stateDir: fixture.stateDir,
      env: fixture.env,
    });
    expect(logsRes.exitCode).toBe(0);
    expect(logsRes.stdout).toContain("DAEMON_TICK=");
    expect(logsRes.stdout).not.toContain("DaemonPass99");

    // Verify `wtlane down --json` stops the daemon cleanly and reports `stopped_procs`.
    const downRes = await runCliInProcess(["down", "--json", "--stop-timeout", "2000"], {
      cwd: fixture.linkedDir,
      stateDir: fixture.stateDir,
      env: fixture.env,
    });
    expect(downRes.exitCode).toBe(0);
    const downEnvelope = JSON.parse(downRes.stdout) as {
      ok: boolean;
      data: { stopped_procs: Array<{ proc_id: string; status: string }> };
    };
    expect(downEnvelope.data.stopped_procs).toHaveLength(1);
    expect(downEnvelope.data.stopped_procs[0]?.proc_id).toBe(execEnvelope.data.proc_id);

    const exited = await waitFor(() => !isPidAlive(execEnvelope.data.pid), 5_000);
    expect(exited).toBe(true);
  });

  it("classifies dual-mode interactive passthrough vs managed PGID and labels External (unmanaged) ports without killing them", async () => {
    // Mode resolution unit assertions
    expect(
      resolveExecMode({ command: "psql", args: ["mydb"], stdinIsTTY: true, stdoutIsTTY: true }),
    ).toBe("interactive");
    expect(
      resolveExecMode({ command: "node", args: [], stdinIsTTY: true, stdoutIsTTY: true }),
    ).toBe("interactive");
    expect(
      resolveExecMode({
        command: "node",
        args: ["server.js"],
        stdinIsTTY: true,
        stdoutIsTTY: true,
      }),
    ).toBe("managed_foreground");
    expect(
      resolveExecMode({ command: "psql", args: [], stdinIsTTY: false, stdoutIsTTY: false }),
    ).toBe("managed_foreground");
    expect(
      resolveExecMode({
        command: "psql",
        args: [],
        managed: true,
        stdinIsTTY: true,
        stdoutIsTTY: true,
      }),
    ).toBe("managed_foreground");
    expect(
      resolveExecMode({
        command: "pnpm",
        args: ["dev"],
        interactive: true,
        stdinIsTTY: false,
        stdoutIsTTY: false,
      }),
    ).toBe("interactive");
    expect(() =>
      resolveExecMode({ command: "node", args: ["a.js"], daemon: true, interactive: true }),
    ).toThrow(/--daemon cannot be combined/);

    // Color env helper respects NO_COLOR
    expect(buildManagedChildEnv({ PATH: "/bin" })).toMatchObject({
      FORCE_COLOR: "1",
      CLICOLOR_FORCE: "1",
    });
    expect(buildManagedChildEnv({ PATH: "/bin", NO_COLOR: "1" }).FORCE_COLOR).toBeUndefined();

    // External unmanaged listener on lane's port is reported in `wtlane ps` and NOT killed by `wtlane down`.
    const fixture = await makeGitWorkspaceFixture();
    const upRes = await runUp({
      worktreePath: fixture.linkedDir,
      registry: { stateDir: fixture.stateDir },
      env: fixture.env,
      noProxy: true,
    });
    const webPort = upRes.ports.web;
    if (webPort === undefined) {
      throw new Error("Expected web port to be allocated");
    }
    const extServer = net.createServer();
    await new Promise<void>((resolve, reject) => {
      extServer.once("error", reject);
      extServer.listen(webPort, "127.0.0.1", () => resolve());
    });
    cleanupServers.push(extServer);

    const psRes = await runCliInProcess(["ps", "--json"], {
      cwd: fixture.linkedDir,
      stateDir: fixture.stateDir,
      env: fixture.env,
    });
    expect(psRes.exitCode).toBe(0);
    const psData = JSON.parse(psRes.stdout) as {
      data: { unmanaged_ports: Array<{ port: number; label: string }> };
    };
    expect(psData.data.unmanaged_ports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ port: webPort, label: "External (unmanaged)" }),
      ]),
    );

    await runDown({
      worktreePath: fixture.linkedDir,
      registry: { stateDir: fixture.stateDir },
      env: fixture.env,
    });

    // External unmanaged server MUST still be listening!
    const stillUp = await probePort(webPort, 200);
    expect(stillUp.listening).toBe(true);
  });

  it("throws XdgPathSecurityError in listWorkspaceLogCandidates when logs/ is tampered with a symlink (never silently bypasses)", async () => {
    const fixture = await makeGitWorkspaceFixture();
    const upRes = await runUp({
      worktreePath: fixture.linkedDir,
      registry: { stateDir: fixture.stateDir },
      env: fixture.env,
      noProxy: true,
    });

    const workspaceId = upRes.worktree.workspaceId;
    await ensureWorkspaceArtifactDir(workspaceId, { stateDir: fixture.stateDir });
    const decoyDir = path.join(fixture.rootDir, "decoy-logs");
    await mkdir(decoyDir, { recursive: true });
    const logsDir = resolveWorkspaceLogsDir(workspaceId, { stateDir: fixture.stateDir });
    await rm(logsDir, { recursive: true, force: true });
    await symlink(decoyDir, logsDir);

    await expect(
      listWorkspaceLogCandidates(workspaceId, {
        stateDir: fixture.stateDir,
        env: fixture.env,
      }),
    ).rejects.toThrow(XdgPathSecurityError);
  });

  it("real dist/cli.js subprocess: wtlane down --json exits 0 without unsettled top-level await, kills parent+grandchild, and cleans .env.wtlane + registry", async () => {
    const cliPath = await ensureBuiltCliPath();
    const fixture = await makeGitWorkspaceFixture();

    // Configure .env.wtlane output so we can assert complete file cleanup on `wtlane down`.
    await writeFile(
      path.join(fixture.linkedDir, "wtlane.toml"),
      [
        "version = 1",
        "",
        "[project]",
        'name = "proc-cli-e2e"',
        "",
        "[env]",
        'output_mode = "file"',
        'target = ".env.wtlane"',
        "",
        "[ports]",
        "pool = [18000, 18999]",
        "slot_size = 10",
        "",
        "[ports.services]",
        'web = { offset = 0, env = "PORT" }',
        "",
        "[proxy]",
        'mode = "off"',
        "",
      ].join("\n"),
      "utf8",
    );

    const grandchildPidFile = path.join(fixture.rootDir, "cli-grandchild.pid");
    const grandchildScript = path.join(fixture.rootDir, "cli-grandchild.mjs");
    const parentScript = path.join(fixture.rootDir, "cli-parent.mjs");

    await writeFile(
      grandchildScript,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    await writeFile(
      parentScript,
      `import { spawn } from "node:child_process";
const gc = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: "inherit" });
gc.on("exit", (code) => process.exit(code ?? 0));
`,
      "utf8",
    );

    // 1. Start background daemon + grandchild via real compiled `node dist/cli.js exec --daemon --json`.
    const execRes = await spawnCliSubprocess(
      cliPath,
      ["exec", "--daemon", "--json", "--", process.execPath, parentScript],
      { cwd: fixture.linkedDir, env: fixture.env },
    );
    expect(execRes.exitCode).toBe(0);
    const execEnvelope = JSON.parse(execRes.stdout) as {
      ok: boolean;
      data: {
        mode: string;
        proc_id: string;
        pid: number;
        pgid: number;
        child_pid?: number;
      };
    };
    expect(execEnvelope.ok).toBe(true);
    expect(execEnvelope.data.mode).toBe("daemon");
    expect(execEnvelope.data.pid).toBeGreaterThan(1);
    cleanupPids.push(execEnvelope.data.pgid);

    // Wait until grandchild is spawned and alive.
    const grandchildReady = await waitFor(async () => {
      try {
        const raw = (await readFile(grandchildPidFile, "utf8")).trim();
        return /^\d+$/.test(raw);
      } catch {
        return false;
      }
    }, 10_000);
    expect(grandchildReady).toBe(true);

    const grandchildPid = Number.parseInt((await readFile(grandchildPidFile, "utf8")).trim(), 10);
    cleanupPids.push(grandchildPid);
    expect(isPidAlive(execEnvelope.data.pid)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Confirm `.env.wtlane` and registry entry exist before `wtlane down`.
    const envFilePath = path.join(fixture.linkedDir, ".env.wtlane");
    await expect(stat(envFilePath)).resolves.toBeDefined();
    const registryPath = resolveRegistryPath({ stateDir: fixture.stateDir });
    const regBefore = JSON.parse(await readFile(registryPath, "utf8")) as {
      workspaces: Record<string, unknown>;
    };
    expect(Object.keys(regBefore.workspaces).length).toBeGreaterThanOrEqual(1);

    // 2. Run `node dist/cli.js down --json` as an isolated standalone Node process.
    const downRes = await spawnCliSubprocess(cliPath, ["down", "--json"], {
      cwd: fixture.linkedDir,
      env: fixture.env,
    });

    expect(downRes.exitCode).toBe(0);
    expect(downRes.signal).toBeNull();
    expect(downRes.stderr).not.toMatch(/unsettled top-level await/i);

    const downEnvelope = JSON.parse(downRes.stdout) as {
      ok: boolean;
      data: {
        workspace_state: string;
        stopped_procs: Array<{ proc_id: string; pid: number; status: string }>;
      };
    };
    expect(downEnvelope.ok).toBe(true);
    expect(downEnvelope.data.workspace_state).toBe("removed");
    expect(downEnvelope.data.stopped_procs).toHaveLength(1);
    expect(downEnvelope.data.stopped_procs[0]?.proc_id).toBe(execEnvelope.data.proc_id);
    expect(["stopped", "killed"]).toContain(downEnvelope.data.stopped_procs[0]?.status);

    // Confirm parent/daemon and grandchild both return ESRCH (zero surviving processes).
    const allReaped = await waitFor(
      () => !isPidAlive(execEnvelope.data.pid) && !isPidAlive(grandchildPid),
      5_000,
    );
    expect(allReaped).toBe(true);
    expectPidEsrch(execEnvelope.data.pid);
    expectPidEsrch(grandchildPid);

    // Confirm `.env.wtlane` and registry entry were completely cleaned up.
    await expect(stat(envFilePath)).rejects.toMatchObject({ code: "ENOENT" });
    const regAfter = JSON.parse(await readFile(registryPath, "utf8")) as {
      workspaces: Record<string, unknown>;
    };
    expect(Object.keys(regAfter.workspaces)).toHaveLength(0);
  });
});
