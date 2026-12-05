import { runGc } from "../core/gc.js";
import { readTailLines } from "../core/log-rotator.js";
import { runDown } from "../core/orchestrator.js";
import { listWorkspaceLogCandidates } from "../core/process-manager.js";
import { GitWorktreeError } from "../core/worktree.js";
import { type ProxyTelemetryRecord, stripAnsiAndControlChars } from "../proxy/telemetry.js";
import {
  type ControlTowerLane,
  type ControlTowerSnapshot,
  type ControlTowerSnapshotOptions,
  collectControlTowerSnapshot,
} from "../ui/snapshot.js";
import { redactTextLine } from "../utils/redact.js";
import { CliError } from "./output.js";

export const DEFAULT_TOP_INTERVAL_MS = 1500;
export const MIN_TOP_INTERVAL_MS = 500;

export const ANSI_ENTER_ALT_SCREEN = "\x1b[?1049h";
export const ANSI_LEAVE_ALT_SCREEN = "\x1b[?1049l";
export const ANSI_HIDE_CURSOR = "\x1b[?25l";
export const ANSI_SHOW_CURSOR = "\x1b[?25h";
export const ANSI_CURSOR_HOME = "\x1b[H";
export const ANSI_CLEAR_LINE = "\x1b[K";
export const ANSI_CLEAR_TO_END = "\x1b[J";

const ANSI_RESET = "\x1b[0m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_DIM = "\x1b[2m";
const ANSI_RED = "\x1b[31m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_CYAN = "\x1b[36m";

export interface TopExpandedLogs {
  readonly workspaceId: string;
  readonly slug: string;
  readonly procId?: string | null;
  readonly lines: readonly string[];
}

export type TopPendingConfirm =
  | { readonly kind: "down"; readonly lane: ControlTowerLane }
  | { readonly kind: "gc"; readonly repoOnly: boolean };

export interface RenderTopFrameOptions {
  readonly color?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly intervalMs?: number;
  readonly live?: boolean;
  readonly notice?: string | null;
  readonly selectedIndex?: number;
  readonly expandedLogs?: TopExpandedLogs | null;
  readonly pendingConfirm?: TopPendingConfirm | null;
}

export interface TopStdinLike {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
  resume?: () => void;
  pause?: () => void;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface TopStdoutLike {
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly rows?: number;
  on?: (event: "resize", listener: () => void) => unknown;
  off?: (event: "resize", listener: () => void) => unknown;
}

export interface RunTopInteractiveOptions {
  readonly intervalMs: number;
  readonly initialRepoOnly: boolean;
  readonly color?: boolean;
  readonly writeStdout: (chunk: string) => void;
  readonly stdin?: TopStdinLike;
  readonly stdout?: TopStdoutLike;
  readonly collectSnapshot: (repoOnly: boolean) => Promise<ControlTowerSnapshot>;
  readonly readLaneLogs?: (
    lane: ControlTowerLane,
  ) => Promise<{ readonly procId: string | null; readonly lines: readonly string[] }>;
  readonly stopLane?: (lane: ControlTowerLane) => Promise<{ readonly message: string }>;
  readonly runGcAction?: (repoOnly: boolean) => Promise<{ readonly message: string }>;
  readonly registerSignals?: boolean;
}

/**
 * Parses and validates `--interval <ms>` for `wtlane top`.
 * Enforces positive integer >= 500ms.
 */
export function parseTopIntervalMs(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_TOP_INTERVAL_MS;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `Invalid --interval value "${raw}": expected a positive integer >= ${MIN_TOP_INTERVAL_MS} (ms)`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_TOP_INTERVAL_MS) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `Invalid --interval value "${raw}": minimum allowed refresh interval is ${MIN_TOP_INTERVAL_MS}ms`,
    );
  }
  return parsed;
}

function clean(value: string): string {
  return stripAnsiAndControlChars(value);
}

function style(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI_RESET}` : text;
}

function visibleLength(text: string): number {
  return stripAnsiAndControlChars(text).length;
}

function truncateText(text: string, maxWidth: number): string {
  const safe = clean(text);
  if (maxWidth <= 0) {
    return "";
  }
  if (safe.length <= maxWidth) {
    return safe;
  }
  if (maxWidth === 1) {
    return "…";
  }
  return `${safe.slice(0, maxWidth - 1)}…`;
}

function padRightVisible(text: string, width: number): string {
  const len = visibleLength(text);
  if (len >= width) {
    return text;
  }
  return `${text}${" ".repeat(width - len)}`;
}

function padLeftVisible(text: string, width: number): string {
  const len = visibleLength(text);
  if (len >= width) {
    return text;
  }
  return `${" ".repeat(width - len)}${text}`;
}

function formatDurationCompact(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return "";
  }
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) {
    return `${totalMin}m`;
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
}

function formatTimestampHms(iso: string): string {
  const safe = clean(iso);
  const tIdx = safe.indexOf("T");
  if (tIdx !== -1 && safe.length >= tIdx + 9) {
    return safe.slice(tIdx + 1, tIdx + 9);
  }
  return safe.slice(0, 8) || "--:--:--";
}

function formatProxyBadge(snapshot: ControlTowerSnapshot, color: boolean): string {
  const { backend, running, port, uptime_ms } = snapshot.proxy;
  if (backend === "off") {
    return style("off", ANSI_DIM, color);
  }
  if (!running) {
    return `${clean(backend)} ${style("stopped", ANSI_YELLOW, color)}`;
  }
  const upText = formatDurationCompact(uptime_ms);
  const detail = upText ? `:${port} (${upText})` : `:${port}`;
  return `${clean(backend)} ${style(`up${detail}`, ANSI_GREEN, color)}`;
}

function formatHealthCell(status: ControlTowerLane["status"], color: boolean): string {
  if (status === "active") {
    return style("active", ANSI_GREEN, color);
  }
  if (status === "stopped") {
    return style("stopped", ANSI_YELLOW, color);
  }
  return style("orphaned", ANSI_RED, color);
}

function formatPortsFull(
  lane: ControlTowerLane,
  color: boolean,
): { readonly plain: string; readonly styled: string } {
  if (lane.ports.length === 0) {
    return { plain: "-", styled: style("-", ANSI_DIM, color) };
  }
  const plainTokens: string[] = [];
  const styledTokens: string[] = [];
  for (const p of lane.ports) {
    const service = clean(p.service);
    const dotPlain = p.listening ? "●" : "○";
    const dotStyled = p.listening ? style("●", ANSI_GREEN, color) : style("○", ANSI_DIM, color);
    plainTokens.push(`${service}:${p.port}${dotPlain}`);
    styledTokens.push(`${service}:${p.port}${dotStyled}`);
  }
  return { plain: plainTokens.join(" "), styled: styledTokens.join(" ") };
}

function formatPortsCell(
  lane: ControlTowerLane,
  maxWidth: number,
  color: boolean,
): { readonly plain: string; readonly styled: string } {
  const full = formatPortsFull(lane, color);
  if (full.plain.length <= maxWidth) {
    return full;
  }

  const plainTokens: string[] = [];
  const styledTokens: string[] = [];
  let usedLen = 0;

  for (let i = 0; i < lane.ports.length; i += 1) {
    const p = lane.ports[i];
    if (!p) {
      continue;
    }
    const service = clean(p.service);
    const dotPlain = p.listening ? "●" : "○";
    const dotStyled = p.listening ? style("●", ANSI_GREEN, color) : style("○", ANSI_DIM, color);
    const tokenPlain = `${service}:${p.port}${dotPlain}`;
    const tokenStyled = `${service}:${p.port}${dotStyled}`;
    const sepLen = plainTokens.length > 0 ? 1 : 0;

    if (plainTokens.length > 0 && usedLen + sepLen + tokenPlain.length > maxWidth) {
      const remaining = lane.ports.length - i;
      const suffix = `+${remaining}`;
      if (usedLen + 1 + suffix.length <= maxWidth) {
        plainTokens.push(suffix);
        styledTokens.push(style(suffix, ANSI_DIM, color));
      }
      break;
    }

    plainTokens.push(tokenPlain);
    styledTokens.push(tokenStyled);
    usedLen += sepLen + tokenPlain.length;
  }

  const plainJoined = plainTokens.join(" ");
  if (plainJoined.length > maxWidth) {
    const truncated = truncateText(plainJoined, maxWidth);
    return { plain: truncated, styled: truncated };
  }
  return { plain: plainJoined, styled: styledTokens.join(" ") };
}

function getRoutesRaw(lane: ControlTowerLane): string {
  if (lane.routes.length === 0) {
    return "-";
  }
  const first = lane.routes[0];
  if (!first) {
    return "-";
  }
  const baseUrl = clean(first.url);
  const extra = lane.routes.length > 1 ? ` +${lane.routes.length - 1}` : "";
  return `${baseUrl}${extra}`;
}

function formatRoutesCell(lane: ControlTowerLane, maxWidth: number, color: boolean): string {
  if (lane.routes.length === 0) {
    return style("-", ANSI_DIM, color);
  }
  const text = truncateText(getRoutesRaw(lane), maxWidth);
  return style(text, ANSI_CYAN, color);
}

function getStateRaw(lane: ControlTowerLane): string {
  if (lane.states.length === 0) {
    return "-";
  }
  return lane.states.map((s) => clean(s.summary)).join(", ");
}

function formatStateCell(lane: ControlTowerLane, maxWidth: number, color: boolean): string {
  if (lane.states.length === 0) {
    return style("-", ANSI_DIM, color);
  }
  return truncateText(getStateRaw(lane), maxWidth);
}

function formatRequestStatus(status: number, protocol: "http" | "ws", color: boolean): string {
  const label = String(status).padStart(3, " ");
  if (protocol === "ws" && status === 101) {
    return style(label, ANSI_CYAN, color);
  }
  if (status >= 500) {
    return style(label, ANSI_RED, color);
  }
  if (status >= 400) {
    return style(label, ANSI_YELLOW, color);
  }
  if (status >= 200 && status < 300) {
    return style(label, ANSI_GREEN, color);
  }
  return label;
}

function renderRecentRequestLine(req: ProxyTelemetryRecord, width: number, color: boolean): string {
  const time = formatTimestampHms(req.ts);
  const protoRaw = req.protocol === "ws" ? "WS  " : "HTTP";
  const proto = req.protocol === "ws" ? style(protoRaw, ANSI_CYAN, color) : protoRaw;
  const status = formatRequestStatus(req.status, req.protocol, color);
  const method = padRightVisible(truncateText(req.method.toUpperCase(), 6), 6);
  const target = truncateText(`${clean(req.slug)}/${clean(req.service)}`, 24);
  const dur = `${Math.max(0, Math.round(req.duration_ms))}ms`;

  // Fixed columns: "  HH:MM:SS  HTTP  200  GET     " + "  " + target + "  " + dur
  const fixedOverhead = 2 + 8 + 2 + 4 + 2 + 3 + 2 + 6 + 2 + 2 + target.length + 2 + dur.length;
  const pathWidth = Math.max(16, Math.min(48, width - fixedOverhead));
  const safePath = padRightVisible(truncateText(clean(req.pathname), pathWidth), pathWidth);

  return `  ${style(time, ANSI_DIM, color)}  ${proto}  ${status}  ${method}  ${safePath}  ${style(target, ANSI_DIM, color)}  ${dur}`;
}

function computeColumnWidths(
  lanes: readonly ControlTowerLane[],
  totalWidth: number,
): {
  readonly repoSlug: number;
  readonly source: number;
  readonly health: number;
  readonly ports: number;
  readonly routes: number;
  readonly state: number;
  readonly req: number;
} {
  const effective = Math.max(80, Math.min(200, totalWidth));
  const gaps = 6 * 2; // 2 spaces between 7 columns

  let desiredRepoSlug = "REPO / SLUG".length;
  let desiredSource = "SOURCE".length;
  let desiredHealth = "HEALTH".length;
  let desiredPorts = "PORTS".length;
  let desiredRoutes = "ROUTES".length;
  let desiredState = "STATE".length;
  let desiredReq = "REQ/60s".length;

  for (const lane of lanes) {
    const marker = lane.is_current ? "*" : " ";
    desiredRepoSlug = Math.max(
      desiredRepoSlug,
      `${marker}${clean(lane.repo_name)}/${clean(lane.slug)}`.length,
    );
    desiredSource = Math.max(
      desiredSource,
      (lane.config_source ? clean(lane.config_source) : "-").length,
    );
    desiredHealth = Math.max(desiredHealth, lane.status.length);
    desiredPorts = Math.max(desiredPorts, formatPortsFull(lane, false).plain.length);
    desiredRoutes = Math.max(desiredRoutes, getRoutesRaw(lane).length);
    desiredState = Math.max(desiredState, getStateRaw(lane).length);
    desiredReq = Math.max(desiredReq, String(lane.requests_60s).length);
  }

  const fixedSum = desiredSource + desiredHealth + desiredReq + gaps;
  const flexDesiredSum = desiredRepoSlug + desiredPorts + desiredRoutes + desiredState;
  const availableFlex = Math.max(40, effective - fixedSum);

  if (flexDesiredSum <= availableFlex) {
    return {
      repoSlug: desiredRepoSlug,
      source: desiredSource,
      health: desiredHealth,
      ports: desiredPorts,
      routes: desiredRoutes,
      state: desiredState,
      req: desiredReq,
    };
  }

  // Proportionally shrink only columns exceeding their minimum readable width.
  const flexCols = [
    { key: "repoSlug" as const, min: 14, desired: desiredRepoSlug, width: desiredRepoSlug },
    { key: "ports" as const, min: 12, desired: desiredPorts, width: desiredPorts },
    { key: "routes" as const, min: 14, desired: desiredRoutes, width: desiredRoutes },
    { key: "state" as const, min: 8, desired: desiredState, width: desiredState },
  ];

  let excess = flexDesiredSum - availableFlex;
  while (excess > 0) {
    const shrinkable = flexCols.filter((c) => c.width > c.min);
    if (shrinkable.length === 0) {
      break;
    }
    // Trim from the currently widest shrinkable column first so shorter columns stay untruncated.
    shrinkable.sort((a, b) => b.width - a.width);
    const widest = shrinkable[0];
    if (!widest) {
      break;
    }
    widest.width -= 1;
    excess -= 1;
  }

  return {
    repoSlug: flexCols[0]?.width ?? 14,
    source: desiredSource,
    health: desiredHealth,
    ports: flexCols[1]?.width ?? 12,
    routes: flexCols[2]?.width ?? 14,
    state: flexCols[3]?.width ?? 8,
    req: desiredReq,
  };
}

/**
 * Pure renderer for a single `wtlane top` frame. Emits zero alternate-screen
 * or cursor-positioning escape sequences so it can be used identically for
 * non-TTY / `--once` snapshots and wrapped by the live TTY renderer.
 */
export function renderTopFrame(
  snapshot: ControlTowerSnapshot,
  options: RenderTopFrameOptions = {},
): string {
  const color = Boolean(options.color);
  const live = Boolean(options.live);
  const width = Math.max(80, options.width ?? (live ? 120 : 140));
  const intervalMs = options.intervalMs ?? DEFAULT_TOP_INTERVAL_MS;

  const lines: string[] = [];

  // 1. Top title & scope / proxy / keybinding bar
  const scopeLabel =
    snapshot.scope === "repo"
      ? `repo: ${clean(snapshot.current_repo_name ?? "current")}`
      : "all repos";
  const titlePart = style("wtlane top", `${ANSI_BOLD}${ANSI_CYAN}`, color);
  const scopePart = `scope: ${style(scopeLabel, ANSI_BOLD, color)}`;
  const proxyPart = `proxy: ${formatProxyBadge(snapshot, color)}`;
  const modePart = live
    ? `${intervalMs}ms  ${style("[↑↓/jk sel · l/Enter logs · d down · g gc · a scope · r ref · q quit]", ANSI_DIM, color)}`
    : style("snapshot", ANSI_DIM, color);

  lines.push(`${titlePart}  ${scopePart}  |  ${proxyPart}  |  ${modePart}`);

  // 2. Global summary metrics line
  const activeTxt = style(
    `${snapshot.summary.active_lanes} active`,
    snapshot.summary.active_lanes > 0 ? ANSI_GREEN : ANSI_DIM,
    color,
  );
  const stoppedTxt = style(
    `${snapshot.summary.stopped_lanes} stopped`,
    snapshot.summary.stopped_lanes > 0 ? ANSI_YELLOW : ANSI_DIM,
    color,
  );
  const orphanedTxt = style(
    `${snapshot.summary.orphaned_lanes} orphaned`,
    snapshot.summary.orphaned_lanes > 0 ? ANSI_RED : ANSI_DIM,
    color,
  );
  const portsTxt = style(
    `${snapshot.summary.listening_ports} listening`,
    snapshot.summary.listening_ports > 0 ? ANSI_GREEN : ANSI_DIM,
    color,
  );
  const reqTxt = snapshot.proxy.telemetry_available
    ? String(snapshot.summary.total_requests_60s)
    : style("n/a", ANSI_DIM, color);

  lines.push(
    `Lanes: ${activeTxt} · ${stoppedTxt} · ${orphanedTxt}  |  Ports: ${portsTxt}  |  Req/60s: ${reqTxt}`,
  );

  if (options.notice) {
    lines.push(style(`Note: ${clean(options.notice)}`, ANSI_YELLOW, color));
  }

  const ruleWidth = Math.min(width, 140);
  lines.push(style("─".repeat(ruleWidth), ANSI_DIM, color));

  // 3. Compact multi-lane table
  const cols = computeColumnWidths(snapshot.lanes, width);
  const headerLine = [
    padRightVisible("REPO / SLUG", cols.repoSlug),
    padRightVisible("SOURCE", cols.source),
    padRightVisible("HEALTH", cols.health),
    padRightVisible("PORTS", cols.ports),
    padRightVisible("ROUTES", cols.routes),
    padRightVisible("STATE", cols.state),
    padLeftVisible("REQ/60s", cols.req),
  ].join("  ");
  lines.push(style(headerLine, ANSI_BOLD, color));

  if (snapshot.lanes.length === 0) {
    const emptyMsg =
      snapshot.scope === "repo"
        ? 'No workspaces registered for this repository. Run "wtlane up" to initialize one.'
        : 'No workspaces registered. Run "wtlane up" inside a git worktree to initialize one.';
    lines.push(style(`  ${emptyMsg}`, ANSI_DIM, color));
  } else {
    const selectedIndex =
      live && typeof options.selectedIndex === "number"
        ? Math.max(0, Math.min(snapshot.lanes.length - 1, options.selectedIndex))
        : -1;

    for (let idx = 0; idx < snapshot.lanes.length; idx += 1) {
      const lane = snapshot.lanes[idx];
      if (!lane) {
        continue;
      }
      const isSelected = live && idx === selectedIndex;
      const marker = isSelected ? ">" : lane.is_current ? "*" : " ";
      const repoSlugRaw = `${marker}${clean(lane.repo_name)}/${clean(lane.slug)}`;
      const repoSlugText = padRightVisible(truncateText(repoSlugRaw, cols.repoSlug), cols.repoSlug);
      const repoSlugCell = isSelected
        ? style(repoSlugText, `${ANSI_BOLD}${ANSI_CYAN}`, color)
        : repoSlugText;
      const sourceCell = padRightVisible(
        truncateText(lane.config_source ? clean(lane.config_source) : "-", cols.source),
        cols.source,
      );
      const healthCell = padRightVisible(formatHealthCell(lane.status, color), cols.health);
      const portsFormatted = formatPortsCell(lane, cols.ports, color);
      const portsCell = padRightVisible(portsFormatted.styled, cols.ports);
      const routesCell = padRightVisible(formatRoutesCell(lane, cols.routes, color), cols.routes);
      const stateCell = padRightVisible(formatStateCell(lane, cols.state, color), cols.state);
      const reqValue = snapshot.proxy.telemetry_available ? String(lane.requests_60s) : "-";
      const reqCell = padLeftVisible(
        snapshot.proxy.telemetry_available ? reqValue : style("-", ANSI_DIM, color),
        cols.req,
      );

      lines.push(
        [repoSlugCell, sourceCell, healthCell, portsCell, routesCell, stateCell, reqCell].join(
          "  ",
        ),
      );

      if (options.expandedLogs && options.expandedLogs.workspaceId === lane.workspace_id) {
        const procLabel = options.expandedLogs.procId
          ? ` (${clean(options.expandedLogs.procId).slice(0, 8)})`
          : "";
        lines.push(
          style(
            `  Logs: ${clean(lane.slug)}${procLabel} (last 10 redacted lines)`,
            `${ANSI_BOLD}${ANSI_CYAN}`,
            color,
          ),
        );
        if (options.expandedLogs.lines.length === 0) {
          lines.push(style("    (no managed process logs captured yet)", ANSI_DIM, color));
        } else {
          for (const rawLogLine of options.expandedLogs.lines.slice(-10)) {
            const safeLine = truncateText(
              clean(redactTextLine(rawLogLine)),
              Math.max(20, width - 4),
            );
            lines.push(`    ${safeLine}`);
          }
        }
      }
    }
  }

  lines.push("");

  // 4. Bottom recent 5 sanitized proxy requests
  lines.push(style("Recent Proxy Requests (last 5)", ANSI_BOLD, color));
  if (!snapshot.proxy.telemetry_available) {
    let reason: string;
    if (snapshot.proxy.backend === "off") {
      reason = "Telemetry unavailable (proxy mode is off).";
    } else if (snapshot.proxy.backend === "portless") {
      reason = "Telemetry unavailable (portless backend does not expose local traffic telemetry).";
    } else if (!snapshot.proxy.running) {
      reason = 'Telemetry unavailable (built-in proxy is not running; run "wtlane proxy start").';
    } else {
      reason = "Telemetry unavailable (running proxy daemon does not expose GET /telemetry).";
    }
    lines.push(style(`  ${reason}`, ANSI_DIM, color));
  } else if (snapshot.recent_requests.length === 0) {
    lines.push(style("  No proxy requests recorded yet.", ANSI_DIM, color));
  } else {
    const topFive = snapshot.recent_requests.slice(0, 5);
    for (const req of topFive) {
      lines.push(renderRecentRequestLine(req, width, color));
    }
  }

  if (options.pendingConfirm) {
    lines.push("");
    const primaryNote =
      options.pendingConfirm.kind === "down" && options.pendingConfirm.lane.is_primary
        ? " (primary: databases preserved)"
        : "";
    const promptText =
      options.pendingConfirm.kind === "down"
        ? `Confirm: stop lane "${clean(options.pendingConfirm.lane.slug)}" (zero-zombie down)${primaryNote}? [y/N]`
        : `Confirm: run orphan GC (${options.pendingConfirm.repoOnly ? "current repo" : "all repos"})? [y/N]`;
    lines.push(style(promptText, `${ANSI_BOLD}${ANSI_YELLOW}`, color));
  }

  if (options.height && options.height > 4 && lines.length > options.height) {
    if (options.pendingConfirm) {
      // Keep bottom confirmation prompt visible even in short terminals.
      const keep = lines.slice(0, options.height - 1);
      keep.push(lines[lines.length - 1] ?? "");
      return keep.join("\n");
    }
    return lines.slice(0, options.height).join("\n");
  }

  return lines.join("\n");
}

function buildLiveFrameChunk(frame: string): string {
  const lines = frame.split("\n");
  const clearedLines = lines.map((line) => `${line}${ANSI_CLEAR_LINE}`).join("\n");
  return `${ANSI_CURSOR_HOME}${clearedLines}${ANSI_CLEAR_TO_END}`;
}

/**
 * Runs the interactive TTY live dashboard loop using the alternate screen
 * buffer, hidden cursor, single-chunk frame writes, and guaranteed terminal
 * state restoration inside `finally`.
 */
export async function runTopInteractive(options: RunTopInteractiveOptions): Promise<void> {
  let repoOnly = options.initialRepoOnly;
  let notice: string | null = null;
  let selectedIndex = 0;
  let expandedLogs: TopExpandedLogs | null = null;
  let pendingConfirm: TopPendingConfirm | null = null;
  let actionBusy = false;
  let stopped = false;
  let refreshing = false;
  let pendingRefresh = false;
  let timer: NodeJS.Timeout | null = null;
  let lastSnapshot: ControlTowerSnapshot | null = null;

  // Validate initial scope and collect first snapshot BEFORE touching terminal state.
  lastSnapshot = await options.collectSnapshot(repoOnly);

  const color = options.color !== false;
  const stdin = options.stdin;
  const stdout = options.stdout;
  let enteredAltScreen = false;
  let modifiedRawMode = false;
  let previousRawMode = false;

  const getTerminalSize = (): { width: number; height: number | undefined } => ({
    width: typeof stdout?.columns === "number" && stdout.columns > 0 ? stdout.columns : 116,
    height: typeof stdout?.rows === "number" && stdout.rows > 0 ? stdout.rows : undefined,
  });

  const clampSelection = (snapshot: ControlTowerSnapshot): void => {
    if (snapshot.lanes.length === 0) {
      selectedIndex = 0;
      expandedLogs = null;
      return;
    }
    if (selectedIndex < 0) {
      selectedIndex = 0;
    } else if (selectedIndex >= snapshot.lanes.length) {
      selectedIndex = snapshot.lanes.length - 1;
    }
    if (expandedLogs && !snapshot.lanes.some((l) => l.workspace_id === expandedLogs?.workspaceId)) {
      expandedLogs = null;
    }
  };

  const getSelectedLane = (): ControlTowerLane | null => {
    if (!lastSnapshot || lastSnapshot.lanes.length === 0) {
      return null;
    }
    clampSelection(lastSnapshot);
    return lastSnapshot.lanes[selectedIndex] ?? null;
  };

  const paint = (snapshot: ControlTowerSnapshot): void => {
    clampSelection(snapshot);
    const { width, height } = getTerminalSize();
    const frame = renderTopFrame(snapshot, {
      color,
      width,
      height,
      intervalMs: options.intervalMs,
      live: true,
      notice,
      selectedIndex,
      expandedLogs,
      pendingConfirm,
    });
    options.writeStdout(buildLiveFrameChunk(frame));
  };

  const refreshExpandedLogsIfOpen = async (snapshot: ControlTowerSnapshot): Promise<void> => {
    if (!expandedLogs || !options.readLaneLogs) {
      return;
    }
    const target = snapshot.lanes.find((l) => l.workspace_id === expandedLogs?.workspaceId);
    if (!target) {
      expandedLogs = null;
      return;
    }
    try {
      const res = await options.readLaneLogs(target);
      if (!stopped && expandedLogs?.workspaceId === target.workspace_id) {
        expandedLogs = {
          workspaceId: target.workspace_id,
          slug: target.slug,
          procId: res.procId,
          lines: res.lines.slice(-10),
        };
      }
    } catch {
      // Keep last captured lines on transient log read error.
    }
  };

  let resolveDone: (() => void) | null = null;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const requestStop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    resolveDone?.();
  };

  const scheduleNextTick = (): void => {
    if (stopped) {
      return;
    }
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      void triggerRefresh();
    }, options.intervalMs);
  };

  const triggerRefresh = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    if (refreshing) {
      pendingRefresh = true;
      return;
    }
    refreshing = true;
    try {
      const next = await options.collectSnapshot(repoOnly);
      if (!stopped) {
        lastSnapshot = next;
        await refreshExpandedLogsIfOpen(next);
        if (!stopped) {
          paint(next);
        }
      }
    } catch (error) {
      if (!stopped) {
        if (repoOnly && error instanceof GitWorktreeError && error.code === "NOT_A_GIT_REPO") {
          repoOnly = false;
          notice = "Not inside a git repository — showing all repositories.";
          try {
            const fallback = await options.collectSnapshot(false);
            if (!stopped) {
              lastSnapshot = fallback;
              paint(fallback);
            }
          } catch {
            // Keep last frame visible.
          }
        } else {
          notice = error instanceof Error ? clean(error.message) : clean(String(error));
          if (lastSnapshot) {
            paint(lastSnapshot);
          }
        }
      }
    } finally {
      refreshing = false;
      if (!stopped) {
        if (pendingRefresh) {
          pendingRefresh = false;
          void triggerRefresh();
        } else {
          scheduleNextTick();
        }
      }
    }
  };

  const toggleLogsForSelected = async (): Promise<void> => {
    const lane = getSelectedLane();
    if (!lane || !lastSnapshot) {
      return;
    }
    if (expandedLogs && expandedLogs.workspaceId === lane.workspace_id) {
      expandedLogs = null;
      paint(lastSnapshot);
      return;
    }
    if (!options.readLaneLogs) {
      expandedLogs = {
        workspaceId: lane.workspace_id,
        slug: lane.slug,
        procId: null,
        lines: [],
      };
      paint(lastSnapshot);
      return;
    }
    try {
      const res = await options.readLaneLogs(lane);
      if (!stopped && lastSnapshot) {
        expandedLogs = {
          workspaceId: lane.workspace_id,
          slug: lane.slug,
          procId: res.procId,
          lines: res.lines.slice(-10),
        };
        paint(lastSnapshot);
      }
    } catch (error) {
      if (!stopped && lastSnapshot) {
        notice = `Logs error: ${error instanceof Error ? clean(error.message) : clean(String(error))}`;
        paint(lastSnapshot);
      }
    }
  };

  const executeConfirmedAction = async (confirm: TopPendingConfirm): Promise<void> => {
    if (actionBusy || stopped) {
      return;
    }
    actionBusy = true;
    try {
      if (confirm.kind === "down") {
        if (!options.stopLane) {
          notice = "Stop lane action unavailable in this session.";
        } else {
          notice = `Stopping lane "${clean(confirm.lane.slug)}"…`;
          if (lastSnapshot) paint(lastSnapshot);
          const res = await options.stopLane(confirm.lane);
          notice = res.message;
        }
      } else {
        if (!options.runGcAction) {
          notice = "GC action unavailable in this session.";
        } else {
          notice = "Running orphan GC…";
          if (lastSnapshot) paint(lastSnapshot);
          const res = await options.runGcAction(confirm.repoOnly);
          notice = res.message;
        }
      }
    } catch (error) {
      notice = `Action failed: ${error instanceof Error ? clean(error.message) : clean(String(error))}`;
    } finally {
      actionBusy = false;
      if (!stopped) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void triggerRefresh();
      }
    }
  };

  const moveSelection = (delta: number): void => {
    if (!lastSnapshot || lastSnapshot.lanes.length === 0) {
      return;
    }
    const nextIdx = Math.max(0, Math.min(lastSnapshot.lanes.length - 1, selectedIndex + delta));
    if (nextIdx !== selectedIndex) {
      selectedIndex = nextIdx;
      paint(lastSnapshot);
    }
  };

  const onKeyData = (chunk: Buffer | string): void => {
    if (stopped) {
      return;
    }
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let i = 0;
    while (i < text.length) {
      const code = text.charCodeAt(i);
      // Handle Ctrl+C immediately even during confirmation prompts.
      if (code === 0x03) {
        requestStop();
        return;
      }

      // Parse ANSI / terminal escape sequences:
      // - Bare Arrow Up (`\x1b[A`) / Arrow Down (`\x1b[B`) move lane selection.
      // - All other CSI/SS3/OSC/Alt sequences are safely skipped.
      if (code === 0x1b) {
        const next = text.charCodeAt(i + 1);
        if (next === 0x5b) {
          // CSI: ESC [ ... final byte 0x40..0x7e
          const start = i + 2;
          i += 2;
          while (i < text.length) {
            const c = text.charCodeAt(i);
            i += 1;
            if (c >= 0x40 && c <= 0x7e) {
              break;
            }
          }
          const seqBody = text.slice(start, i);
          if (!pendingConfirm) {
            if (seqBody === "A") {
              moveSelection(-1);
            } else if (seqBody === "B") {
              moveSelection(1);
            }
          }
          continue;
        }
        if (next === 0x4f) {
          // SS3: ESC O <single final byte> (e.g. F1-F4: \x1bOP..\x1bOS)
          i += i + 2 < text.length ? 3 : text.length - i;
          continue;
        }
        if (next === 0x5d) {
          // OSC: ESC ] ... terminated by BEL (0x07) or ST (ESC \)
          i += 2;
          while (i < text.length) {
            const c = text.charCodeAt(i);
            if (c === 0x07) {
              i += 1;
              break;
            }
            if (c === 0x1b && text.charCodeAt(i + 1) === 0x5c) {
              i += 2;
              break;
            }
            i += 1;
          }
          continue;
        }
        // Bare ESC cancels any pending confirmation prompt; Alt+key chords are skipped.
        if (i + 1 >= text.length && pendingConfirm) {
          pendingConfirm = null;
          notice = "Cancelled.";
          if (lastSnapshot) paint(lastSnapshot);
        }
        i += i + 1 < text.length ? 2 : 1;
        continue;
      }

      const ch = text[i];
      i += 1;

      if (pendingConfirm) {
        const activeConfirm = pendingConfirm;
        pendingConfirm = null;
        if (ch === "y" || ch === "Y") {
          void executeConfirmedAction(activeConfirm);
        } else {
          notice = "Cancelled.";
          if (lastSnapshot) paint(lastSnapshot);
        }
        return;
      }

      if (ch === "q" || ch === "Q") {
        requestStop();
        return;
      }
      if (ch === "r" || ch === "R") {
        notice = null;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void triggerRefresh();
        return;
      }
      if (ch === "a" || ch === "A") {
        repoOnly = !repoOnly;
        notice = null;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void triggerRefresh();
        return;
      }
      if (ch === "j") {
        moveSelection(1);
        continue;
      }
      if (ch === "k") {
        moveSelection(-1);
        continue;
      }
      if (ch === "l" || ch === "L" || ch === "\r" || ch === "\n") {
        void toggleLogsForSelected();
        return;
      }
      if (ch === "d" || ch === "D") {
        const lane = getSelectedLane();
        if (lane && lastSnapshot) {
          pendingConfirm = { kind: "down", lane };
          notice = null;
          paint(lastSnapshot);
        }
        return;
      }
      if (ch === "g" || ch === "G") {
        if (lastSnapshot) {
          pendingConfirm = { kind: "gc", repoOnly };
          notice = null;
          paint(lastSnapshot);
        }
        return;
      }
    }
  };

  const onResize = (): void => {
    if (!stopped && lastSnapshot) {
      paint(lastSnapshot);
    }
  };

  const onSignal = (): void => {
    requestStop();
  };

  try {
    options.writeStdout(`${ANSI_ENTER_ALT_SCREEN}${ANSI_HIDE_CURSOR}`);
    enteredAltScreen = true;

    if (stdin?.isTTY && typeof stdin.setRawMode === "function") {
      previousRawMode = Boolean(stdin.isRaw);
      stdin.setRawMode(true);
      modifiedRawMode = true;
      stdin.resume?.();
    }

    stdin?.on("data", onKeyData);
    stdout?.on?.("resize", onResize);
    if (options.registerSignals !== false) {
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    }

    paint(lastSnapshot);
    scheduleNextTick();

    await donePromise;
  } finally {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    stdin?.off("data", onKeyData);
    stdout?.off?.("resize", onResize);
    if (options.registerSignals !== false) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }

    if (modifiedRawMode && stdin && typeof stdin.setRawMode === "function") {
      try {
        stdin.setRawMode(previousRawMode);
      } catch {
        // Best-effort raw mode restoration.
      }
      try {
        stdin.pause?.();
      } catch {
        // Ignore pause failures.
      }
    }

    if (enteredAltScreen) {
      options.writeStdout(`${ANSI_SHOW_CURSOR}${ANSI_LEAVE_ALT_SCREEN}`);
    }
  }
}

export interface ExecuteTopCommandOptions extends Omit<ControlTowerSnapshotOptions, "repoOnly"> {
  readonly interval?: string;
  readonly once?: boolean;
  readonly repo?: boolean;
  readonly json?: boolean;
  readonly isTTY?: boolean;
  readonly stdin?: TopStdinLike;
  readonly stdout?: TopStdoutLike;
  readonly writeStdout: (chunk: string) => void;
  readonly registerSignals?: boolean;
}

export interface ExecuteTopCommandResult {
  readonly mode: "json" | "once" | "live";
  readonly snapshot: ControlTowerSnapshot | null;
}

export async function executeTopCommand(
  options: ExecuteTopCommandOptions,
): Promise<ExecuteTopCommandResult> {
  const intervalMs = parseTopIntervalMs(options.interval);
  const repoOnly = Boolean(options.repo);
  const asJson = Boolean(options.json);
  const asOnce = Boolean(options.once);
  const env = options.env ?? process.env;
  const noColor = typeof env.NO_COLOR === "string" && env.NO_COLOR.length > 0;
  const isTTY = options.isTTY ?? Boolean(options.stdout?.isTTY);

  const collect = (scopedRepoOnly: boolean): Promise<ControlTowerSnapshot> =>
    collectControlTowerSnapshot({
      cwd: options.cwd,
      repoOnly: scopedRepoOnly,
      probePorts: options.probePorts,
      probeTimeoutMs: options.probeTimeoutMs,
      probeConcurrency: options.probeConcurrency,
      stateDir: options.stateDir,
      configDir: options.configDir,
      env,
      homeDir: options.homeDir,
      proxyManager: options.proxyManager,
    });

  if (asJson) {
    const snapshot = await collect(repoOnly);
    return { mode: "json", snapshot };
  }

  if (asOnce || !isTTY) {
    const snapshot = await collect(repoOnly);
    const width =
      isTTY && typeof options.stdout?.columns === "number" && options.stdout.columns > 0
        ? options.stdout.columns
        : 140;
    const rendered = renderTopFrame(snapshot, {
      color: isTTY && !noColor,
      width,
      intervalMs,
      live: false,
    });
    options.writeStdout(`${rendered}\n`);
    return { mode: "once", snapshot };
  }

  const registryOpts = {
    env,
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
  };

  await runTopInteractive({
    intervalMs,
    initialRepoOnly: repoOnly,
    color: !noColor,
    writeStdout: options.writeStdout,
    stdin: options.stdin,
    stdout: options.stdout,
    collectSnapshot: collect,
    readLaneLogs: async (lane) => {
      const candidates = await listWorkspaceLogCandidates(lane.workspace_id, registryOpts);
      const target = candidates[0];
      if (!target) {
        return { procId: null, lines: [] };
      }
      const res = await readTailLines(target.logPath, 10);
      return { procId: target.procId, lines: res.lines };
    },
    stopLane: async (lane) => {
      const downRes = await runDown({
        worktreePath: lane.worktree_path,
        registry: registryOpts,
        env,
        configDir: options.configDir,
        homeDir: options.homeDir,
        proxyManager: options.proxyManager,
      });
      const procNote =
        downRes.stoppedProcs.length > 0 ? ` (${downRes.stoppedProcs.length} proc(s) stopped)` : "";
      return { message: `Stopped lane "${clean(lane.slug)}"${procNote}.` };
    },
    runGcAction: async (scopedRepoOnly) => {
      const gcRes = await runGc({
        cwd: options.cwd,
        all: !scopedRepoOnly,
        dryRun: false,
        registry: registryOpts,
        env,
        proxyManager: options.proxyManager,
      });
      return {
        message: `GC reclaimed ${gcRes.cleanedWorkspaces.length} orphan(s)${
          gcRes.failures.length > 0 ? ` (${gcRes.failures.length} failure(s))` : ""
        }.`,
      };
    },
    registerSignals: options.registerSignals,
  });

  return { mode: "live", snapshot: null };
}
