import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRepoKey,
  ensureBackupDir,
  ensureRepoConfigsDir,
  ensureWorkspaceArtifactDir,
  REGISTRY_FILENAME,
  REGISTRY_LOCK_FILENAME,
  removeWorkspaceArtifactDir,
  resolveBackupDir,
  resolveConfigDir,
  resolveGlobalConfigPath,
  resolveRegistryLockPath,
  resolveRegistryPath,
  resolveRepoSidecarConfigPath,
  resolveSetupManifestPath,
  resolveStateDir,
  resolveUiLockPath,
  resolveUiPidPath,
  resolveWorkspaceArtifactDir,
  UI_LOCK_FILENAME,
  UI_PID_FILENAME,
  XdgPathSecurityError,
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

describe("XDG state & config directory resolution", () => {
  const fakeHome = path.resolve("/tmp/wtlane-fake-home");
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

  it("prefers $WTLANE_STATE_DIR over $XDG_STATE_HOME and ~/.local/state", () => {
    const dir = resolveStateDir({
      env: {
        WTLANE_STATE_DIR: "/custom/wtlane-state",
        XDG_STATE_HOME: "/xdg/state",
      },
      homeDir: fakeHome,
    });

    expect(dir).toBe(path.resolve("/custom/wtlane-state"));
  });

  it("falls back to $XDG_STATE_HOME/wtlane when $WTLANE_STATE_DIR is unset or empty", () => {
    const fromUnset = resolveStateDir({
      env: {
        XDG_STATE_HOME: "/xdg/state",
      },
      homeDir: fakeHome,
    });
    expect(fromUnset).toBe(path.resolve("/xdg/state", "wtlane"));

    const fromWhitespace = resolveStateDir({
      env: {
        WTLANE_STATE_DIR: "   ",
        XDG_STATE_HOME: "/xdg/state",
      },
      homeDir: fakeHome,
    });
    expect(fromWhitespace).toBe(path.resolve("/xdg/state", "wtlane"));
  });

  it("falls back to ~/.local/state/wtlane when both env vars are unset or empty", () => {
    const fromEmpty = resolveStateDir({
      env: {
        WTLANE_STATE_DIR: "",
        XDG_STATE_HOME: "  ",
      },
      homeDir: fakeHome,
    });

    expect(fromEmpty).toBe(path.resolve(fakeHome, ".local", "state", "wtlane"));
  });

  it("resolves registry.json, registry.lock, ui.pid, and ui.lock inside the state directory", () => {
    const stateDir = path.resolve("/tmp/wtlane-custom-state");
    expect(resolveRegistryPath({ stateDir })).toBe(path.join(stateDir, REGISTRY_FILENAME));
    expect(resolveRegistryLockPath({ stateDir })).toBe(path.join(stateDir, REGISTRY_LOCK_FILENAME));
    expect(resolveUiPidPath({ stateDir })).toBe(path.join(stateDir, UI_PID_FILENAME));
    expect(resolveUiLockPath({ stateDir })).toBe(path.join(stateDir, UI_LOCK_FILENAME));
  });

  it("resolves config dir with strict precedence ($WTLANE_CONFIG_DIR > $XDG_CONFIG_HOME/wtlane > ~/.config/wtlane)", () => {
    expect(
      resolveConfigDir({
        env: { WTLANE_CONFIG_DIR: "/custom/wtlane-cfg", XDG_CONFIG_HOME: "/xdg/cfg" },
        homeDir: fakeHome,
      }),
    ).toBe(path.resolve("/custom/wtlane-cfg"));

    expect(
      resolveConfigDir({
        env: { WTLANE_CONFIG_DIR: "  ", XDG_CONFIG_HOME: "/xdg/cfg" },
        homeDir: fakeHome,
      }),
    ).toBe(path.resolve("/xdg/cfg", "wtlane"));

    expect(
      resolveConfigDir({
        env: { WTLANE_CONFIG_DIR: "", XDG_CONFIG_HOME: "" },
        homeDir: fakeHome,
      }),
    ).toBe(path.resolve(fakeHome, ".config", "wtlane"));

    expect(
      resolveGlobalConfigPath({
        env: { WTLANE_CONFIG_DIR: "/custom/wtlane-cfg" },
        homeDir: fakeHome,
      }),
    ).toBe(path.resolve("/custom/wtlane-cfg", "config.toml"));
  });

  it("builds deterministic identical repoKey across primary, linked worktree, symlinked paths, and bare repos", async () => {
    const root = await makeTempDir("wtlane-repokey-");
    const mainDir = path.join(root, "My_Cool_App");
    const linkedDir = path.join(root, "wt-feature");
    const symlinkToGit = path.join(root, "symlink-git-dir");
    await mkdir(mainDir, { recursive: true });

    await git(mainDir, ["init", "-b", "main"]);
    await writeFile(path.join(mainDir, "README.md"), "# demo\n", "utf8");
    await git(mainDir, ["add", "."]);
    await git(mainDir, ["commit", "-m", "init"]);
    await git(mainDir, ["worktree", "add", "-b", "feat/x", linkedDir]);

    const mainCommon = path.resolve(mainDir, await git(mainDir, ["rev-parse", "--git-common-dir"]));
    const linkedCommon = path.resolve(
      linkedDir,
      await git(linkedDir, ["rev-parse", "--git-common-dir"]),
    );
    await symlink(mainCommon, symlinkToGit);

    const keyPrimary = buildRepoKey(mainCommon);
    const keyLinked = buildRepoKey(linkedCommon);
    const keySymlink = buildRepoKey(symlinkToGit);

    expect(keyPrimary).toMatch(/^my-cool-app-[a-f0-9]{8}$/);
    expect(keyLinked).toBe(keyPrimary);
    expect(keySymlink).toBe(keyPrimary);

    // Bare repo ending in .git strips `.git` suffix
    const bareDir = path.join(root, "Shared_Service.git");
    await mkdir(bareDir, { recursive: true });
    const bareKey = buildRepoKey(bareDir);
    expect(bareKey).toMatch(/^shared-service-[a-f0-9]{8}$/);

    // Non-ASCII / symbol-only directory name falls back to `repo`
    const symbolDir = path.join(root, "___", ".git");
    const symbolKey = buildRepoKey(symbolDir);
    expect(symbolKey).toMatch(/^repo-[a-f0-9]{8}$/);
  });

  it("strictly validates repoKey and workspaceId against path traversal and enforces 0o700 permissions", async () => {
    const root = await makeTempDir("wtlane-xdg-sec-");
    const configDir = path.join(root, "cfg");
    const stateDir = path.join(root, "state");

    const validWorkspaceId = "a".repeat(64);
    expect(resolveRepoSidecarConfigPath("my-app-01234567", { configDir })).toBe(
      path.join(configDir, "repos", "my-app-01234567.toml"),
    );
    expect(resolveWorkspaceArtifactDir(validWorkspaceId, { stateDir })).toBe(
      path.join(stateDir, "workspaces", validWorkspaceId),
    );

    for (const badKey of ["", "../escape", "foo/bar", "foo\\bar", ".hidden", "-dash", "A_UPPER"]) {
      expect(() => resolveRepoSidecarConfigPath(badKey, { configDir })).toThrow(
        XdgPathSecurityError,
      );
    }

    for (const badWsId of [
      "",
      "short",
      "g".repeat(64),
      "../".concat("a".repeat(61)),
      "A".repeat(64),
    ]) {
      expect(() => resolveWorkspaceArtifactDir(badWsId, { stateDir })).toThrow(
        XdgPathSecurityError,
      );
    }

    const reposDir = await ensureRepoConfigsDir({ configDir });
    const artifactDir = await ensureWorkspaceArtifactDir(validWorkspaceId, { stateDir });

    expect((await stat(configDir)).mode & 0o777).toBe(0o700);
    expect((await stat(reposDir)).mode & 0o777).toBe(0o700);
    expect((await stat(artifactDir)).mode & 0o777).toBe(0o700);

    // Safe removal removes valid dir and returns false when already absent.
    expect(await removeWorkspaceArtifactDir(validWorkspaceId, { stateDir })).toBe(true);
    expect(await removeWorkspaceArtifactDir(validWorkspaceId, { stateDir })).toBe(false);

    // Refuses to remove a symlink masquerading as a workspace artifact dir.
    const outsideDir = path.join(root, "outside-precious");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "keep.txt"), "safe", "utf8");
    const symlinkArtifact = resolveWorkspaceArtifactDir(validWorkspaceId, { stateDir });
    await symlink(outsideDir, symlinkArtifact);
    await expect(removeWorkspaceArtifactDir(validWorkspaceId, { stateDir })).rejects.toThrow(
      XdgPathSecurityError,
    );
    expect((await stat(path.join(outsideDir, "keep.txt"))).isFile()).toBe(true);
  });

  it("refuses symlinks at <stateDir>/workspaces and <stateDir>/workspaces/<workspaceId> BEFORE any chmod or write", async () => {
    const root = await makeTempDir("wtlane-xdg-symlink-guard-");
    const validWorkspaceId = "b".repeat(64);

    // Case 1: <stateDir>/workspaces is a pre-planted symlink pointing outside
    const stateDir1 = path.join(root, "state-1");
    const outside1 = path.join(root, "outside-1");
    await mkdir(stateDir1, { recursive: true });
    await mkdir(outside1, { recursive: true, mode: 0o755 });
    await chmod(outside1, 0o755);
    await symlink(outside1, path.join(stateDir1, "workspaces"));

    await expect(
      ensureWorkspaceArtifactDir(validWorkspaceId, { stateDir: stateDir1 }),
    ).rejects.toThrow(XdgPathSecurityError);
    // External directory permissions and contents must remain completely untouched!
    expect((await stat(outside1)).mode & 0o777).toBe(0o755);
    expect(await readdir(outside1)).toEqual([]);

    // Case 2: <stateDir>/workspaces/<workspaceId> is a pre-planted symlink pointing outside
    const stateDir2 = path.join(root, "state-2");
    const outside2 = path.join(root, "outside-2");
    await mkdir(path.join(stateDir2, "workspaces"), { recursive: true });
    await mkdir(outside2, { recursive: true, mode: 0o755 });
    await chmod(outside2, 0o755);
    await symlink(outside2, path.join(stateDir2, "workspaces", validWorkspaceId));

    await expect(
      ensureWorkspaceArtifactDir(validWorkspaceId, { stateDir: stateDir2 }),
    ).rejects.toThrow(XdgPathSecurityError);
    expect((await stat(outside2)).mode & 0o777).toBe(0o755);
    expect(await readdir(outside2)).toEqual([]);
  });

  it("resolves setup-manifest.json and enforces 0o700 + non-symlink guard on <stateDir>/backups", async () => {
    const root = await makeTempDir("wtlane-xdg-backups-");
    const stateDir = path.join(root, "state");

    expect(resolveSetupManifestPath({ stateDir })).toBe(path.join(stateDir, "setup-manifest.json"));
    expect(resolveBackupDir({ stateDir })).toBe(path.join(stateDir, "backups"));

    const backupDir = await ensureBackupDir({ stateDir });
    expect(backupDir).toBe(path.join(stateDir, "backups"));
    expect((await stat(backupDir)).mode & 0o777).toBe(0o700);

    // Symlink guard on <stateDir>/backups
    const stateDirSymlink = path.join(root, "state-symlink");
    const outside = path.join(root, "outside");
    await mkdir(stateDirSymlink, { recursive: true });
    await mkdir(outside, { recursive: true, mode: 0o755 });
    await chmod(outside, 0o755);
    await symlink(outside, path.join(stateDirSymlink, "backups"));

    await expect(ensureBackupDir({ stateDir: stateDirSymlink })).rejects.toThrow(
      XdgPathSecurityError,
    );
    expect((await stat(outside)).mode & 0o777).toBe(0o755);
  });
});
