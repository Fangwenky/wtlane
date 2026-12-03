import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  REGISTRY_FILENAME,
  REGISTRY_LOCK_FILENAME,
  resolveRegistryLockPath,
  resolveRegistryPath,
  resolveStateDir,
} from "../../src/utils/index.js";

describe("XDG state directory resolution", () => {
  const fakeHome = path.resolve("/tmp/wtlane-fake-home");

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

  it("resolves registry.json and registry.lock inside the state directory", () => {
    const stateDir = path.resolve("/tmp/wtlane-custom-state");
    expect(resolveRegistryPath({ stateDir })).toBe(path.join(stateDir, REGISTRY_FILENAME));
    expect(resolveRegistryLockPath({ stateDir })).toBe(path.join(stateDir, REGISTRY_LOCK_FILENAME));
  });
});
