import path from "node:path";
import { recordLaneSwitch } from "../core/go.js";
import { listManagedProcessesWithStatus } from "../core/process-manager.js";
import { type RegistryOptions, readRegistry } from "../core/registry.js";
import {
  computeWorkspaceId,
  detectWorktree,
  listGitWorktrees,
  toDnsSafeSlug,
} from "../core/worktree.js";
import { sanitizeTerminalText } from "../utils/terminal.js";
import type { StatePathOptions } from "../utils/xdg.js";
import { isColorEnabled } from "./self-heal.js";
import { writeDirectiveTarget } from "./shell-init.js";

const ANSI_RESET = "\x1b[0m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_DIM = "\x1b[2m";
const ANSI_RED = "\x1b[31m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_HIDE_CURSOR = "\x1b[?25l";
const ANSI_SHOW_CURSOR = "\x1b[?25h";
const ANSI_CLEAR_TO_END = "\x1b[J";

const DEFAULT_MAX_VISIBLE = 8;
const DEFAULT_TERMINAL_WIDTH = 80;

export type PickerLaneStatus = "active" | "stopped" | "crashed" | "unregistered";

export interface PickerLaneItem {
  readonly workspaceId: string;
  readonly slug: string;
  readonly branch: string | null;
  readonly worktreePath: string;
  readonly isPrimary: boolean;
  readonly isCurrent: boolean;
  readonly status: PickerLaneStatus;
  readonly primaryPort: number | null;
  readonly routeHost: string | null;
  readonly tag?: string;
}

export type PickerOutcome =
  | { readonly kind: "select"; readonly lane: PickerLaneItem }
  | { readonly kind: "cancel" };

export interface PickerState {
  readonly repoName: string;
  readonly items: readonly PickerLaneItem[];
  readonly filter: string;
  readonly filtered: readonly PickerLaneItem[];
  readonly selectedIndex: number;
  readonly done: boolean;
  readonly outcome: PickerOutcome | null;
}

export interface PickerStdinLike {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
  resume?: () => void;
  pause?: () => void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RunLanePickerOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  readonly homeDir?: string;
  readonly stdin?: PickerStdinLike;
  readonly writeStderr?: (chunk: string) => void;
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly itemsOverride?: readonly PickerLaneItem[];
  readonly repoNameOverride?: string;
}

export interface RunLanePickerResult {
  readonly outcome: PickerOutcome;
  readonly directiveWritten: boolean;
}

function style(text: string, code: string, color: boolean): string {
  return color ? `${code}${text}${ANSI_RESET}` : text;
}

/**
 * Truncates an ANSI-styled line to `maxVisibleWidth` printable columns so inline
 * redraws never wrap onto extra physical terminal rows and leave ghost lines.
 */
function truncateStyledLine(line: string, maxVisibleWidth: number, color: boolean): string {
  if (maxVisibleWidth <= 0) {
    return "";
  }
  const plainLen = sanitizeTerminalText(line).length;
  if (plainLen <= maxVisibleWidth) {
    return line;
  }

  const limit = maxVisibleWidth > 1 ? maxVisibleWidth - 1 : 1;
  let out = "";
  let visible = 0;
  let i = 0;
  let sawAnsi = false;

  while (i < line.length && visible < limit) {
    if (line.charCodeAt(i) === 0x1b && line.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2;
      while (j < line.length) {
        const c = line.charCodeAt(j);
        j += 1;
        if (c >= 0x40 && c <= 0x7e) {
          break;
        }
      }
      out += line.slice(i, j);
      sawAnsi = true;
      i = j;
      continue;
    }
    out += line[i] ?? "";
    visible += 1;
    i += 1;
  }

  const ellipsis = maxVisibleWidth > 1 ? (color ? "…" : ".") : "";
  return sawAnsi ? `${out}${ellipsis}${ANSI_RESET}` : `${out}${ellipsis}`;
}

/**
 * Matches `query` against a lane's slug, branch, route host, port, or tag
 * using case-insensitive substring matching first, then ordered fuzzy subsequence.
 */
export function fuzzyMatchLane(item: PickerLaneItem, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) {
    return true;
  }

  const haystacks = [
    item.slug,
    item.branch ?? "",
    item.routeHost ?? "",
    item.primaryPort !== null ? String(item.primaryPort) : "",
    item.tag ?? "",
  ]
    .join(" ")
    .toLowerCase();

  if (haystacks.includes(query)) {
    return true;
  }

  let qi = 0;
  for (let hi = 0; hi < haystacks.length && qi < query.length; hi += 1) {
    if (haystacks[hi] === query[qi]) {
      qi += 1;
    }
  }
  return qi === query.length;
}

export function createPickerState(repoName: string, items: readonly PickerLaneItem[]): PickerState {
  const currentIdx = items.findIndex((item) => item.isCurrent);
  return {
    repoName,
    items: [...items],
    filter: "",
    filtered: [...items],
    selectedIndex: Math.max(currentIdx, 0),
    done: false,
    outcome: null,
  };
}

/**
 * Pure state reducer for keyboard input in the inline lane picker.
 */
export function reducePickerKey(state: PickerState, rawKey: string): PickerState {
  if (state.done) {
    return state;
  }

  // Ctrl+C, Ctrl+D (EOF), or bare Esc -> cancel cleanly
  if (rawKey === "\x03" || rawKey === "\x04" || rawKey === "\x1b") {
    return {
      ...state,
      done: true,
      outcome: { kind: "cancel" },
    };
  }

  // Enter -> confirm current selection
  if (rawKey === "\r" || rawKey === "\n") {
    const selected = state.filtered[state.selectedIndex];
    if (!selected) {
      return {
        ...state,
        done: true,
        outcome: { kind: "cancel" },
      };
    }
    return {
      ...state,
      done: true,
      outcome: { kind: "select", lane: selected },
    };
  }

  // Up arrow or Ctrl+P
  if (rawKey === "\x1b[A" || rawKey === "\x1bOA" || rawKey === "\x10") {
    if (state.filtered.length === 0) {
      return state;
    }
    const nextIdx = state.selectedIndex > 0 ? state.selectedIndex - 1 : state.filtered.length - 1;
    return { ...state, selectedIndex: nextIdx };
  }

  // Down arrow or Ctrl+N
  if (rawKey === "\x1b[B" || rawKey === "\x1bOB" || rawKey === "\x0e") {
    if (state.filtered.length === 0) {
      return state;
    }
    const nextIdx = state.selectedIndex + 1 < state.filtered.length ? state.selectedIndex + 1 : 0;
    return { ...state, selectedIndex: nextIdx };
  }

  // Backspace
  if (rawKey === "\x7f" || rawKey === "\x08") {
    if (state.filter.length === 0) {
      return state;
    }
    const nextFilter = state.filter.slice(0, -1);
    const nextFiltered = state.items.filter((item) => fuzzyMatchLane(item, nextFilter));
    return {
      ...state,
      filter: nextFilter,
      filtered: nextFiltered,
      selectedIndex: 0,
    };
  }

  // Ctrl+U clears filter
  if (rawKey === "\x15") {
    return {
      ...state,
      filter: "",
      filtered: [...state.items],
      selectedIndex: 0,
    };
  }

  // Ignore other ANSI escape sequences (Delete/PageUp/mouse CSI, SS3, Alt+key)
  if (rawKey.startsWith("\x1b")) {
    return state;
  }

  // Printable text -> instant fuzzy/substring filter
  const printable = sanitizeTerminalText(rawKey);
  if (printable.length === 0) {
    return state;
  }

  const nextFilter = state.filter + printable;
  const nextFiltered = state.items.filter((item) => fuzzyMatchLane(item, nextFilter));
  return {
    ...state,
    filter: nextFilter,
    filtered: nextFiltered,
    selectedIndex: 0,
  };
}

function formatGlyph(status: PickerLaneStatus, color: boolean): string {
  if (!color) {
    if (status === "active") return "*";
    if (status === "crashed") return "x";
    return "o";
  }
  if (status === "active") return style("●", ANSI_GREEN, true);
  if (status === "crashed") return style("✗", ANSI_RED, true);
  return style("○", ANSI_DIM, true);
}

function padPlain(text: string, width: number): string {
  if (text.length >= width) {
    return text.length > width && width > 1 ? `${text.slice(0, width - 1)}…` : text.slice(0, width);
  }
  return text.padEnd(width, " ");
}

/**
 * Renders the inline picker lines using strictly ANSI 16-color SGR codes with
 * ZERO background fills (safe on both light and dark terminals), complete
 * `NO_COLOR` support, full terminal-escape sanitization, and width truncation.
 */
export function renderPickerLines(
  state: PickerState,
  options: { readonly color?: boolean; readonly maxVisible?: number; readonly width?: number } = {},
): string[] {
  const color = Boolean(options.color);
  const maxVisible = Math.max(1, options.maxVisible ?? DEFAULT_MAX_VISIBLE);
  const maxWidth = options.width && options.width > 10 ? options.width : DEFAULT_TERMINAL_WIDTH;
  const lines: string[] = [];

  const laneCountLabel = `${state.items.length} lane${state.items.length === 1 ? "" : "s"}`;
  const safeFilter = sanitizeTerminalText(state.filter);
  const rightHint =
    safeFilter.length > 0
      ? `filter: ${safeFilter}`
      : color
        ? "type to filter · ↑↓ move · ⏎ go · Esc quit"
        : "type to filter | up/down move | Enter go | Esc quit";

  lines.push(
    truncateStyledLine(
      `${style(sanitizeTerminalText(state.repoName), ANSI_BOLD, color)} ${style(`· ${laneCountLabel}`, ANSI_DIM, color)}   ${style(rightHint, ANSI_DIM, color)}`,
      maxWidth,
      color,
    ),
  );

  if (state.filtered.length === 0) {
    lines.push(
      truncateStyledLine(
        style(`  no lanes matching "${safeFilter}"`, ANSI_DIM, color),
        maxWidth,
        color,
      ),
    );
    return lines;
  }

  let start = 0;
  if (state.filtered.length > maxVisible) {
    start = Math.max(
      0,
      Math.min(
        state.selectedIndex - Math.floor(maxVisible / 2),
        state.filtered.length - maxVisible,
      ),
    );
  }
  const visible = state.filtered.slice(start, start + maxVisible);

  for (let i = 0; i < visible.length; i += 1) {
    const item = visible[i];
    if (!item) continue;
    const absoluteIdx = start + i;
    const isSelected = absoluteIdx === state.selectedIndex;

    const cursor = isSelected ? (color ? style("›", ANSI_YELLOW, true) : ">") : " ";
    const glyph = formatGlyph(item.status, color);

    const slugText = padPlain(sanitizeTerminalText(item.slug), 18);
    const slugCol = isSelected ? style(slugText, ANSI_BOLD, color) : slugText;

    const portRaw = item.primaryPort !== null ? `:${item.primaryPort}` : "-";
    const portCol = style(padPlain(portRaw, 7), ANSI_DIM, color);

    const hostSafe = sanitizeTerminalText(
      item.routeHost ?? (item.status === "crashed" ? "crashed" : "-"),
    );
    const hostCol =
      item.status === "crashed"
        ? style(padPlain(hostSafe, 24), ANSI_RED, color)
        : padPlain(hostSafe, 24);

    const branchRaw =
      item.branch && item.branch !== item.slug ? sanitizeTerminalText(item.branch) : "";
    const tagRaw = sanitizeTerminalText(
      item.tag ?? (item.isCurrent ? "current" : item.isPrimary ? "primary" : ""),
    );
    const tailParts = [branchRaw, tagRaw].filter((p) => p.length > 0);
    const tailCol = tailParts.length > 0 ? style(tailParts.join(" · "), ANSI_DIM, color) : "";

    lines.push(
      truncateStyledLine(
        `${cursor} ${glyph} ${slugCol} ${portCol} ${hostCol}${tailCol ? ` ${tailCol}` : ""}`,
        maxWidth,
        color,
      ),
    );
  }

  if (state.filtered.length > maxVisible) {
    lines.push(
      truncateStyledLine(
        style(
          `  showing ${start + 1}-${start + visible.length} of ${state.filtered.length}`,
          ANSI_DIM,
          color,
        ),
        maxWidth,
        color,
      ),
    );
  }

  return lines;
}

/**
 * Formats the single restrained result line printed after exiting the picker.
 */
export function formatPickerSelectionLine(lane: PickerLaneItem, color: boolean): string {
  const arrow = color ? style("→", ANSI_GREEN, true) : "->";
  const slug = style(sanitizeTerminalText(lane.slug), ANSI_BOLD, color);
  const dir = style(sanitizeTerminalText(lane.worktreePath), ANSI_DIM, color);
  return `${arrow} ${slug}  ${dir}\n`;
}

function stripPortFromHost(rawHost: string): string {
  return rawHost.replace(/:\d+$/, "");
}

/**
 * Collects lanes for the current repository by merging git worktrees with
 * `registry.json` metadata and managed process liveness.
 */
export async function collectRepoPickerLanes(options: {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stateDir?: string;
}): Promise<{
  readonly repoName: string;
  readonly gitCommonDir: string;
  readonly currentPath: string;
  readonly items: readonly PickerLaneItem[];
}> {
  const currentWt = await detectWorktree(options.cwd);
  const registryOpts: RegistryOptions = {
    env: options.env,
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
  };
  const [worktrees, registry] = await Promise.all([
    listGitWorktrees(currentWt.primaryWorktreePath),
    readRegistry(registryOpts),
  ]);

  const repoName = path.basename(currentWt.primaryWorktreePath) || "repo";
  const items: PickerLaneItem[] = [];

  for (const wt of worktrees) {
    if (wt.bare || wt.prunable) {
      continue;
    }
    const workspaceId = computeWorkspaceId(currentWt.gitCommonDir, wt.path);
    const entry = registry.workspaces[workspaceId];
    const isPrimary = wt.path === currentWt.primaryWorktreePath;
    const isCurrent = wt.path === currentWt.path;
    const slug =
      entry?.slug ?? toDnsSafeSlug(wt.branch ?? wt.head?.slice(0, 7) ?? path.basename(wt.path));

    let status: PickerLaneStatus = "unregistered";
    if (entry) {
      status = entry.state === "stopped" ? "stopped" : "active";
      try {
        const procs = await listManagedProcessesWithStatus(workspaceId, registryOpts);
        if (procs.length > 0 && procs.every((p) => !p.alive)) {
          status = "crashed";
        }
      } catch {
        // Ignore process inspection failure in picker
      }
    }

    const ports = entry ? Object.entries(entry.ports) : [];
    const primaryPortEntry = ports.find(([k]) => k === "web" || k === "app") ?? ports[0];
    const primaryPort = primaryPortEntry ? primaryPortEntry[1] : null;

    const routes = entry ? Object.values(entry.routes) : [];
    const primaryRoute = routes.find((r) => r.service === "web") ?? routes[0];
    const routeHost = primaryRoute ? stripPortFromHost(primaryRoute.host) : null;

    const prMatch = /^wtlane-pr-([1-9]\d*)$/.exec(wt.branch ?? "");
    const tag = isCurrent
      ? "current"
      : prMatch
        ? `PR #${prMatch[1]}`
        : isPrimary
          ? "primary"
          : undefined;

    items.push({
      workspaceId,
      slug,
      branch: wt.branch,
      worktreePath: wt.path,
      isPrimary,
      isCurrent,
      status,
      primaryPort,
      routeHost,
      ...(tag ? { tag } : {}),
    });
  }

  return {
    repoName,
    gitCommonDir: currentWt.gitCommonDir,
    currentPath: currentWt.path,
    items,
  };
}

/**
 * Splits a raw stdin chunk into individual logical keypress tokens:
 * - Full CSI sequences (`\x1b[` + parameter bytes `0x30..0x3f` + intermediate `0x20..0x2f`
 *   + final byte `0x40..0x7e`, covering arrows, Delete `\x1b[3~`, PageUp `\x1b[5~`,
 *   and SGR mouse `\x1b[<64;10;20M`) are consumed intact so no trailing bytes leak into filter.
 * - SS3 sequences (`\x1bO` + 1 char) are consumed intact.
 * - Alt+key (`\x1b` followed by another character in the same chunk) stays grouped (`\x1b<ch>`)
 *   to distinguish it from bare Esc (`\x1b`).
 */
export function splitInputToKeys(chunk: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < chunk.length) {
    if (chunk.charCodeAt(i) === 0x1b) {
      if (i + 1 >= chunk.length) {
        keys.push("\x1b");
        i += 1;
        continue;
      }
      const next = chunk.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI: ESC [ <param 0x30..0x3f>* <intermediate 0x20..0x2f>* <final 0x40..0x7e>
        let j = i + 2;
        while (j < chunk.length) {
          const c = chunk.charCodeAt(j);
          j += 1;
          if (c >= 0x40 && c <= 0x7e) {
            break;
          }
        }
        keys.push(chunk.slice(i, j));
        i = j;
        continue;
      }
      if (next === 0x4f && i + 2 < chunk.length) {
        // SS3: ESC O <final>
        keys.push(chunk.slice(i, i + 3));
        i += 3;
        continue;
      }
      // Alt+key (or 2-byte ESC sequence): keep ESC paired with following char so it does not act as bare Esc
      keys.push(chunk.slice(i, i + 2));
      i += 2;
      continue;
    }
    keys.push(chunk[i] ?? "");
    i += 1;
  }
  return keys;
}

/**
 * Runs the interactive inline TTY lane picker, clears its inline render area on
 * exit (including EOF, error, or termination signals), restores terminal raw mode
 * and cursor, writes `WTLANE_DIRECTIVE_FILE` when a lane is chosen, and outputs
 * a single restrained 1-line receipt.
 */
export async function runInteractiveLanePicker(
  options: RunLanePickerOptions = {},
): Promise<RunLanePickerResult> {
  const stdin = options.stdin ?? process.stdin;
  if (!stdin.isTTY) {
    return { outcome: { kind: "cancel" }, directiveWritten: false };
  }

  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const writeStderr = options.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
  const color = isColorEnabled({ isTTY: options.isTTY ?? Boolean(stdin.isTTY), env });
  const terminalWidth = options.columns ?? process.stderr.columns ?? DEFAULT_TERMINAL_WIDTH;

  let repoName = options.repoNameOverride ?? "wtlane";
  let items: readonly PickerLaneItem[];
  let gitCommonDir: string | null = null;
  let currentPath: string | null = null;

  if (options.itemsOverride) {
    items = options.itemsOverride;
  } else {
    const collected = await collectRepoPickerLanes({
      cwd,
      env,
      ...(options.stateDir ? { stateDir: options.stateDir } : {}),
    });
    repoName = collected.repoName;
    items = collected.items;
    gitCommonDir = collected.gitCommonDir;
    currentPath = collected.currentPath;
  }

  if (items.length === 0) {
    writeStderr("No lanes found. Run: wtlane go <branch>\n");
    return { outcome: { kind: "cancel" }, directiveWritten: false };
  }

  let state = createPickerState(repoName, items);
  let renderedLineCount = 0;

  const clearRenderedArea = (): void => {
    if (renderedLineCount > 0) {
      if (renderedLineCount > 1) {
        writeStderr(`\r\x1b[${renderedLineCount - 1}A${ANSI_CLEAR_TO_END}`);
      } else {
        writeStderr(`\r${ANSI_CLEAR_TO_END}`);
      }
      renderedLineCount = 0;
    }
  };

  const draw = (): void => {
    clearRenderedArea();
    const lines = renderPickerLines(state, { color, width: terminalWidth });
    renderedLineCount = lines.length;
    writeStderr(lines.join("\n"));
  };

  const prevRaw = Boolean(stdin.isRaw);
  const canSetRaw = typeof stdin.setRawMode === "function" && Boolean(stdin.isTTY);

  const outcome = await new Promise<PickerOutcome>((resolve) => {
    let cleanedUp = false;
    let settled = false;

    const cleanup = (): void => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      stdin.off("data", onData);
      stdin.off("end", onAbort);
      stdin.off("close", onAbort);
      stdin.off("error", onAbort);
      process.off("SIGINT", onAbort);
      process.off("SIGTERM", onAbort);
      process.off("SIGHUP", onAbort);
      try {
        clearRenderedArea();
        writeStderr(ANSI_SHOW_CURSOR);
      } catch {
        // Ignore stderr write errors during abort
      }
      if (canSetRaw) {
        try {
          stdin.setRawMode?.(prevRaw);
        } catch {
          // Ignore terminal restore error
        }
      }
      stdin.pause?.();
    };

    const finish = (result: PickerOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        cleanup();
      } finally {
        resolve(result);
      }
    };

    const onAbort = (): void => {
      finish({ kind: "cancel" });
    };

    const onData = (chunk: unknown): void => {
      try {
        const raw =
          typeof chunk === "string"
            ? chunk
            : Buffer.isBuffer(chunk)
              ? chunk.toString("utf8")
              : String(chunk ?? "");
        for (const key of splitInputToKeys(raw)) {
          state = reducePickerKey(state, key);
          if (state.done && state.outcome) {
            finish(state.outcome);
            return;
          }
        }
        draw();
      } catch {
        finish({ kind: "cancel" });
      }
    };

    try {
      writeStderr(ANSI_HIDE_CURSOR);
      if (canSetRaw) {
        try {
          stdin.setRawMode?.(true);
        } catch {
          // Continue cleanly if raw mode cannot be enabled
        }
      }
      draw();
      stdin.resume?.();
      stdin.on("data", onData);
      stdin.on("end", onAbort);
      stdin.on("close", onAbort);
      stdin.on("error", onAbort);
      process.on("SIGINT", onAbort);
      process.on("SIGTERM", onAbort);
      process.on("SIGHUP", onAbort);
    } catch {
      finish({ kind: "cancel" });
    }
  });

  if (outcome.kind === "select") {
    if (gitCommonDir && currentPath) {
      const stateOpts: StatePathOptions = {
        env,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.stateDir ? { stateDir: options.stateDir } : {}),
      };
      await recordLaneSwitch(gitCommonDir, currentPath, outcome.lane.worktreePath, stateOpts).catch(
        () => {},
      );
    }
    const directive = await writeDirectiveTarget(outcome.lane.worktreePath, { env });
    writeStderr(formatPickerSelectionLine(outcome.lane, color));
    return { outcome, directiveWritten: directive.written };
  }

  return { outcome, directiveWritten: false };
}
