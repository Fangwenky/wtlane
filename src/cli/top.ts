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
export const TOP_FIXED_LOG_LINES = 10;

export const ANSI_ENTER_ALT_SCREEN = "\x1b[?1049h";
export const ANSI_LEAVE_ALT_SCREEN = "\x1b[?1049l";
export const ANSI_HIDE_CURSOR = "\x1b[?25l";
export const ANSI_SHOW_CURSOR = "\x1b[?25h";
export const ANSI_CURSOR_HOME = "\x1b[H";
export const ANSI_CLEAR_LINE = "\x1b[K";
export const ANSI_CLEAR_TO_END = "\x1b[J";

// Strictly standard ANSI 16-color SGR codes only (zero background fills, zero 256-color/truecolor)
const ANSI_RESET = "\x1b[0m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_DIM = "\x1b[2m";
const ANSI_RED = "\x1b[31m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_CYAN = "\x1b[36m";
const ANSI_BOLD_RED = "\x1b[1;31m";
const ANSI_BOLD_YELLOW = "\x1b[1;33m";

const ESC_CHAR = String.fromCharCode(0x1b);
const BEL_CHAR = String.fromCharCode(0x07);
const C1_ST_CHAR = String.fromCharCode(0x9c);
const C1_OSC_CHAR = String.fromCharCode(0x9d);
const C1_CSI_CHAR = String.fromCharCode(0x9b);
const C1_DCS_CLASS = `[${String.fromCharCode(0x90)}${String.fromCharCode(0x98)}${String.fromCharCode(0x9e)}${String.fromCharCode(0x9f)}]`;
// Closed or unclosed 7-bit/8-bit OSC, DCS/SOS/PM/APC, CSI (C1 & non-SGR 7-bit), charset nF (e.g. ESC(0), and 2-byte ESC (e.g. ESCc)
const OSC_RE = new RegExp(
  `${ESC_CHAR}\\][^${BEL_CHAR}${ESC_CHAR}]*(?:${BEL_CHAR}|${ESC_CHAR}\\\\|$)`,
  "g",
);
const C1_OSC_RE = new RegExp(
  `${C1_OSC_CHAR}[^${BEL_CHAR}${C1_ST_CHAR}${ESC_CHAR}]*(?:${BEL_CHAR}|${C1_ST_CHAR}|${ESC_CHAR}\\\\|$)`,
  "g",
);
const DCS_RE = new RegExp(`${ESC_CHAR}[PX^_][^${ESC_CHAR}]*(?:${ESC_CHAR}\\\\|$)`, "g");
const C1_DCS_RE = new RegExp(
  `${C1_DCS_CLASS}[^${C1_ST_CHAR}${ESC_CHAR}]*(?:${C1_ST_CHAR}|${ESC_CHAR}\\\\|$)`,
  "g",
);
const C1_CSI_RE = new RegExp(`${C1_CSI_CHAR}[0-?]*[ -/]*[@-~]?`, "g");
const CSI_RE = new RegExp(`${ESC_CHAR}\\[[0-?]*[ -/]*[@-~]`, "g");
const CSI_UNCLOSED_RE = new RegExp(`${ESC_CHAR}\\[[0-?]*[ -/]*$`, "g");
const ESC_NF_RE = new RegExp(`${ESC_CHAR}[ -/]+[0-~]`, "g");
const ESC_2BYTE_RE = new RegExp(`${ESC_CHAR}[0-Z\\\\^_-~]`, "g");
const SGR_RE = new RegExp(`${ESC_CHAR}\\[([0-9;]*)m`, "g");
const CTRL_AND_C1_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}-${String.fromCharCode(0x1a)}${String.fromCharCode(0x1c)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`,
  "g",
);
const ORPHAN_ESC_AND_CTRL_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`,
  "g",
);

export interface TopExpandedLogs {
  readonly workspaceId: string;
  readonly slug: string;
  readonly procId?: string | null;
  readonly commandDisplay?: string | null;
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
  readonly readLaneLogs?: (lane: ControlTowerLane) => Promise<{
    readonly procId: string | null;
    readonly commandDisplay?: string | null;
    readonly lines: readonly string[];
  }>;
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

function formatStatusGlyph(status: ControlTowerLane["status"], color: boolean): string {
  if (status === "active") {
    return style("●", ANSI_GREEN, color);
  }
  if (status === "stopped") {
    return style("○", ANSI_YELLOW, color);
  }
  return style("✕", ANSI_RED, color);
}

function countAliveProcesses(lane: ControlTowerLane): number {
  if (!Array.isArray(lane.processes)) {
    return 0;
  }
  let count = 0;
  for (const proc of lane.processes) {
    if (proc.alive) {
      count += 1;
    }
  }
  return count;
}

function formatLaneLabel(lane: ControlTowerLane, scope: ControlTowerSnapshot["scope"]): string {
  return scope === "repo" ? clean(lane.slug) : `${clean(lane.repo_name)}/${clean(lane.slug)}`;
}

function formatPortToken(
  port: ControlTowerLane["ports"][number],
  color: boolean,
): { readonly plain: string; readonly styled: string } {
  const service = clean(port.service);
  if (port.listening && port.unmanaged) {
    const prefix = service && service !== "ext" ? `◌${service}:${port.port}` : `◌:${port.port}`;
    const label = `${prefix} ext`;
    return { plain: label, styled: style(label, ANSI_DIM, color) };
  }
  if (port.listening) {
    const label = `${service}:${port.port}`;
    return { plain: label, styled: label };
  }
  const label = `${service}:${port.port}○`;
  return { plain: label, styled: style(label, ANSI_DIM, color) };
}

function formatPortsFull(
  lane: ControlTowerLane,
  color: boolean,
): { readonly plain: string; readonly styled: string } {
  if (lane.ports.length === 0) {
    return { plain: "–", styled: style("–", ANSI_DIM, color) };
  }
  const plainTokens: string[] = [];
  const styledTokens: string[] = [];
  for (const p of lane.ports) {
    const token = formatPortToken(p, color);
    plainTokens.push(token.plain);
    styledTokens.push(token.styled);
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
    const token = formatPortToken(p, color);
    const sepLen = plainTokens.length > 0 ? 1 : 0;

    if (plainTokens.length > 0 && usedLen + sepLen + token.plain.length > maxWidth) {
      const remaining = lane.ports.length - i;
      const suffix = `+${remaining}`;
      if (usedLen + 1 + suffix.length <= maxWidth) {
        plainTokens.push(suffix);
        styledTokens.push(style(suffix, ANSI_DIM, color));
      }
      break;
    }

    plainTokens.push(token.plain);
    styledTokens.push(token.styled);
    usedLen += sepLen + token.plain.length;
  }

  const plainJoined = plainTokens.join(" ");
  if (plainJoined.length > maxWidth) {
    const truncated = truncateText(plainJoined, maxWidth);
    return { plain: truncated, styled: truncated };
  }
  return { plain: plainJoined, styled: styledTokens.join(" ") };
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

  const fixedOverhead = 2 + 8 + 2 + 4 + 2 + 3 + 2 + 6 + 2 + 2 + target.length + 2 + dur.length;
  const pathWidth = Math.max(16, Math.min(48, width - fixedOverhead));
  const safePath = padRightVisible(truncateText(clean(req.pathname), pathWidth), pathWidth);

  return `  ${style(time, ANSI_DIM, color)}  ${proto}  ${status}  ${method}  ${safePath}  ${style(target, ANSI_DIM, color)}  ${dur}`;
}

function stripUnsafeTextControls(segment: string): string {
  return segment
    .replace(OSC_RE, "")
    .replace(C1_OSC_RE, "")
    .replace(DCS_RE, "")
    .replace(C1_DCS_RE, "")
    .replace(C1_CSI_RE, "")
    .replace(CSI_UNCLOSED_RE, "")
    .replace(ESC_NF_RE, "")
    .replace(ESC_2BYTE_RE, "")
    .replace(ORPHAN_ESC_AND_CTRL_RE, "");
}

/**
 * Sanitizes a single terminal log line:
 * 1. Redacts secrets via `redactTextLine`
 * 2. Strips 7-bit/8-bit OSC (incl. unclosed OSC 52/8), DCS/SOS/PM/APC, C1 CSI (`\x9b`),
 *    non-SGR CSI, charset/2-byte ESC (`\x1bc`, `\x1b(0`), carriage-return overwrites, C0 and C1 (`[\x80-\x9f]`) controls
 * 3. Preserves ONLY standard 16-color foreground + basic style SGR when `color: true` (zero backgrounds,
 *    zero 256-color/truecolor); strips ALL escape codes when `color: false` (NO_COLOR)
 * 4. Truncates by visible width without splitting escape sequences and terminates colored lines with `\x1b[0m`
 */
function sanitizeTerminalLogLine(rawLine: string, maxWidth: number, color: boolean): string {
  if (maxWidth <= 0) {
    return "";
  }
  let text = redactTextLine(rawLine)
    .replace(OSC_RE, "")
    .replace(C1_OSC_RE, "")
    .replace(DCS_RE, "")
    .replace(C1_DCS_RE, "")
    .replace(C1_CSI_RE, "")
    .replace(CSI_RE, (seq) => (seq.endsWith("m") ? seq : ""))
    .replace(CSI_UNCLOSED_RE, "")
    .replace(ESC_NF_RE, "")
    .replace(ESC_2BYTE_RE, "")
    .replace(/\r+$/, "");
  const lastCr = text.lastIndexOf("\r");
  if (lastCr !== -1) {
    text = text.slice(lastCr + 1);
  }
  text = text.replace(CTRL_AND_C1_RE, "");

  if (!color) {
    const plain = stripUnsafeTextControls(text.replace(SGR_RE, ""));
    return truncateText(plain, maxWidth);
  }

  // Filter SGR codes to safe 16-color foreground & text attributes only
  const tokens: Array<{ readonly kind: "sgr" | "text"; readonly value: string }> = [];
  let lastIndex = 0;
  SGR_RE.lastIndex = 0;
  let match = SGR_RE.exec(text);
  while (match !== null) {
    if (match.index > lastIndex) {
      const safeText = stripUnsafeTextControls(text.slice(lastIndex, match.index));
      if (safeText.length > 0) {
        tokens.push({ kind: "text", value: safeText });
      }
    }
    const rawCodes = (match[1] || "0").split(";").map((part) => Number.parseInt(part, 10));
    const safeCodes: number[] = [];
    for (let i = 0; i < rawCodes.length; i += 1) {
      const code = rawCodes[i];
      if (code === undefined || Number.isNaN(code) || code === 0) {
        safeCodes.push(0);
      } else if (code === 38 || code === 48) {
        const mode = rawCodes[i + 1];
        i += mode === 5 ? 2 : mode === 2 ? 4 : 1;
      } else if (
        code === 1 ||
        code === 2 ||
        code === 3 ||
        code === 4 ||
        code === 22 ||
        code === 23 ||
        code === 24 ||
        code === 39 ||
        (code >= 30 && code <= 37)
      ) {
        safeCodes.push(code);
      } else if (code === 90) {
        safeCodes.push(2);
      } else if (code >= 91 && code <= 97) {
        safeCodes.push(code - 60);
      }
      // Drop backgrounds (40-47, 49, 100-107), reverse (7), blink, etc.
    }
    if (safeCodes.length > 0) {
      tokens.push({ kind: "sgr", value: `${ESC_CHAR}[${safeCodes.join(";")}m` });
    }
    lastIndex = SGR_RE.lastIndex;
    match = SGR_RE.exec(text);
  }
  if (lastIndex < text.length) {
    const safeTail = stripUnsafeTextControls(text.slice(lastIndex));
    if (safeTail.length > 0) {
      tokens.push({ kind: "text", value: safeTail });
    }
  }

  let totalVisible = 0;
  for (const tok of tokens) {
    if (tok.kind === "text") {
      totalVisible += tok.value.length;
    }
  }
  const needsEllipsis = totalVisible > maxWidth;
  const limit = needsEllipsis ? Math.max(0, maxWidth - 1) : maxWidth;

  let out = "";
  let emittedVisible = 0;
  let usedSgr = false;

  for (const tok of tokens) {
    if (tok.kind === "sgr") {
      if (emittedVisible < limit || !needsEllipsis) {
        out += tok.value;
        usedSgr = true;
      }
      continue;
    }
    if (emittedVisible >= limit) {
      break;
    }
    const remaining = limit - emittedVisible;
    if (tok.value.length <= remaining) {
      out += tok.value;
      emittedVisible += tok.value.length;
    } else {
      out += tok.value.slice(0, remaining);
      emittedVisible += remaining;
      break;
    }
  }

  if (needsEllipsis && maxWidth >= 1) {
    out += "…";
  }
  if (usedSgr) {
    out += ANSI_RESET;
  }
  return out;
}

interface TopTableColumns {
  readonly lane: number;
  readonly slot: number;
  readonly procs: number;
  readonly ports: number;
  readonly req: number;
}

function computeColumnWidths(
  lanes: readonly ControlTowerLane[],
  scope: ControlTowerSnapshot["scope"],
  totalWidth: number,
): TopTableColumns {
  // Leading 2-char cursor gutter + 2-char ST + 5 column gaps of 2 spaces = 14 fixed chars
  const effective = Math.max(80, Math.min(140, totalWidth));
  const fixedOverhead = 2 + 2 + 5 * 2;

  let desiredLane = Math.max(22, "LANE".length);
  let desiredSlot = "SLOT".length;
  let desiredProcs = "PROCS".length;
  let desiredPorts = Math.max(24, "PORTS".length);
  let desiredReq = "REQ/60s".length;

  for (const lane of lanes) {
    desiredLane = Math.max(desiredLane, formatLaneLabel(lane, scope).length);
    desiredSlot = Math.max(desiredSlot, String(lane.slot).length);
    desiredProcs = Math.max(desiredProcs, String(countAliveProcesses(lane)).length);
    desiredPorts = Math.max(desiredPorts, formatPortsFull(lane, false).plain.length);
    desiredReq = Math.max(desiredReq, String(lane.requests_60s).length);
  }

  // Cap lane width so PORTS always gets generous space on standard terminals
  const maxLaneWidth = Math.max(22, Math.min(34, Math.floor(effective * 0.3)));
  const laneWidth = Math.min(desiredLane, maxLaneWidth);

  const usedFixed = fixedOverhead + laneWidth + desiredSlot + desiredProcs + desiredReq;
  const portsWidth = Math.max(16, Math.min(Math.max(desiredPorts, 24), effective - usedFixed));

  return {
    lane: laneWidth,
    slot: desiredSlot,
    procs: desiredProcs,
    ports: portsWidth,
    req: desiredReq,
  };
}

function formatShortcutLegend(width: number, color: boolean): string {
  // Required groups always kept: ↑↓ select, ⏎ logs, d stop, q quit
  // Optional groups dropped right-to-left on narrow terminals: a scope, r refresh, g gc
  const allGroups: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly dropPriority: number;
  }> = [
    { key: "↑↓", label: "select", dropPriority: 0 },
    { key: "⏎", label: "logs", dropPriority: 0 },
    { key: "d", label: "stop", dropPriority: 0 },
    { key: "g", label: "gc", dropPriority: 3 },
    { key: "r", label: "refresh", dropPriority: 2 },
    { key: "a", label: "scope", dropPriority: 1 },
    { key: "q", label: "quit", dropPriority: 0 },
  ];

  let active = [...allGroups];
  const renderPlain = (items: typeof active): string =>
    `  ${items.map((g) => `${g.key} ${g.label}`).join("  ")}`;

  for (const dropPrio of [1, 2, 3]) {
    if (renderPlain(active).length <= width) {
      break;
    }
    active = active.filter((g) => g.dropPriority !== dropPrio);
  }

  return `  ${active
    .map((g) => `${style(g.key, ANSI_BOLD, color)} ${style(g.label, ANSI_DIM, color)}`)
    .join("  ")}`;
}

function formatConfirmBar(
  confirm: TopPendingConfirm,
  snapshot: ControlTowerSnapshot,
  width: number,
  color: boolean,
): string {
  const promptPlain = "[y/N]";
  const promptStyled = `${style("[y/", ANSI_DIM, color)}${style("N", ANSI_BOLD, color)}${style("]", ANSI_DIM, color)}`;

  if (confirm.kind === "down") {
    const lane = confirm.lane;
    const slug = clean(lane.slug);
    const aliveProcs = countAliveProcesses(lane);
    const extPorts = lane.ports.filter((p) => p.listening && p.unmanaged);
    const procDetail =
      aliveProcs > 0
        ? `${aliveProcs} proc${aliveProcs === 1 ? "" : "s"} get SIGTERM → SIGKILL after 5s`
        : "ports & routes will be released";
    const extDetail =
      extPorts.length > 0
        ? ` · ${extPorts.map((p) => `:${p.port}`).join(", ")} external, not touched`
        : "";
    const primaryDetail = lane.is_primary ? " (primary: databases preserved)" : "";

    const bodyRaw = `${procDetail}${extDetail}${primaryDetail}`;
    const prefixPlain = `  Stop ${slug}? `;
    const maxBody = Math.max(12, width - prefixPlain.length - 2 - promptPlain.length);
    const bodyText =
      bodyRaw.length <= maxBody
        ? bodyRaw
        : primaryDetail && bodyRaw.length > maxBody
          ? `${truncateText(`${procDetail}${extDetail}`, Math.max(4, maxBody - primaryDetail.length))}${primaryDetail}`
          : truncateText(bodyRaw, maxBody);

    return `  ${style("Stop", ANSI_BOLD_RED, color)} ${style(slug, ANSI_BOLD, color)}? ${bodyText}  ${promptStyled}`;
  }

  const orphanCount = snapshot.summary.orphaned_lanes;
  const targetText =
    orphanCount > 0 ? `${orphanCount} orphan${orphanCount === 1 ? "" : "s"}` : "orphans";
  const scopeText = confirm.repoOnly ? "current repo" : "all repos";
  const bodyPlain = ` (${scopeText})?`;
  const prefixPlain = `  Reclaim ${targetText}`;
  const maxTail = Math.max(4, width - prefixPlain.length - 2 - promptPlain.length);
  const tailText = truncateText(bodyPlain, maxTail);
  return `  ${style("Reclaim", ANSI_BOLD_YELLOW, color)} ${style(targetText, ANSI_BOLD, color)}${tailText}  ${promptStyled}`;
}

function formatNoticeBar(notice: string, width: number, color: boolean): string {
  const cleaned = clean(stripUnsafeTextControls(notice));
  const safe = truncateText(cleaned, Math.max(16, width - 4));
  const lower = safe.toLowerCase();
  if (lower.startsWith("stopping ") || lower.startsWith("running ")) {
    return `  ${style(`⠋ ${safe}`, ANSI_DIM, color)}`;
  }
  if (lower === "cancelled." || lower === "cancelled") {
    return `  ${style("cancelled", ANSI_DIM, color)}`;
  }
  if (lower.startsWith("action failed") || lower.startsWith("logs error")) {
    return `  ${style(safe, ANSI_RED, color)}`;
  }
  if (lower.startsWith("stopped ") || lower.startsWith("gc reclaimed") || safe.startsWith("✓")) {
    const label = safe.startsWith("✓") ? safe : `✓ ${safe}`;
    return `  ${style(label, ANSI_GREEN, color)}`;
  }
  return `  ${style(safe, ANSI_YELLOW, color)}`;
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

  // 1. Top title & scope / proxy / mode bar
  const scopeLabel =
    snapshot.scope === "repo"
      ? `repo: ${clean(snapshot.current_repo_name ?? "current")}`
      : "all repos";
  const titlePart = style("wtlane top", ANSI_BOLD, color);
  const scopePart = `${style("scope:", ANSI_DIM, color)} ${style(scopeLabel, ANSI_BOLD, color)}`;
  const proxyPart = `${style("proxy:", ANSI_DIM, color)} ${formatProxyBadge(snapshot, color)}`;
  const modePart = live
    ? style(`${intervalMs}ms`, ANSI_DIM, color)
    : style("snapshot", ANSI_DIM, color);

  lines.push(
    `${titlePart}  ${scopePart}  ${style("|", ANSI_DIM, color)}  ${proxyPart}  ${style("|", ANSI_DIM, color)}  ${modePart}`,
  );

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
  let managedProcs = 0;
  for (const lane of snapshot.lanes) {
    managedProcs += countAliveProcesses(lane);
  }
  const procsTxt = style(
    `${managedProcs} managed`,
    managedProcs > 0 ? ANSI_GREEN : ANSI_DIM,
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
    `Lanes: ${activeTxt} · ${stoppedTxt} · ${orphanedTxt}  ${style("|", ANSI_DIM, color)}  Procs: ${procsTxt}  ${style("|", ANSI_DIM, color)}  Ports: ${portsTxt}  ${style("|", ANSI_DIM, color)}  Req/60s: ${reqTxt}`,
  );

  if (!live && options.notice) {
    lines.push(style(`Note: ${clean(options.notice)}`, ANSI_YELLOW, color));
  }

  const ruleWidth = Math.min(width, 140);
  lines.push("");

  // 3. Aligned lanes table (100-col baseline, standard ANSI 16-color only, zero background fills)
  const cols = computeColumnWidths(snapshot.lanes, snapshot.scope, width);
  const headerLine = [
    "  ST",
    padRightVisible("LANE", cols.lane),
    padLeftVisible("SLOT", cols.slot),
    padLeftVisible("PROCS", cols.procs),
    padRightVisible("PORTS", cols.ports),
    padLeftVisible("REQ/60s", cols.req),
  ].join("  ");
  const ruleLine = [
    "  ──",
    "─".repeat(cols.lane),
    "─".repeat(cols.slot),
    "─".repeat(cols.procs),
    "─".repeat(cols.ports),
    "─".repeat(cols.req),
  ].join("  ");
  lines.push(style(headerLine, ANSI_DIM, color));
  lines.push(style(ruleLine, ANSI_DIM, color));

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
      // Col 0-1 cursor gutter: ` ›` (selected, bold yellow / plain under NO_COLOR), ` *` (current in snapshot), else `  `
      const cursorPrefix = isSelected
        ? ` ${style("›", ANSI_BOLD_YELLOW, color)}`
        : !live && lane.is_current
          ? " *"
          : "  ";
      const statusCell = `${cursorPrefix} ${formatStatusGlyph(lane.status, color)}`;

      const laneRaw = formatLaneLabel(lane, snapshot.scope);
      const laneTrunc = padRightVisible(truncateText(laneRaw, cols.lane), cols.lane);
      const laneCell = isSelected ? style(laneTrunc, ANSI_BOLD, color) : laneTrunc;

      const slotCell = padLeftVisible(String(lane.slot), cols.slot);

      const aliveProcs = countAliveProcesses(lane);
      const procsRaw = aliveProcs > 0 ? String(aliveProcs) : "–";
      const procsCell = padLeftVisible(
        aliveProcs > 0 ? procsRaw : style(procsRaw, ANSI_DIM, color),
        cols.procs,
      );

      const portsFormatted = formatPortsCell(lane, cols.ports, color);
      const portsCell = padRightVisible(portsFormatted.styled, cols.ports);

      const reqValue = snapshot.proxy.telemetry_available ? String(lane.requests_60s) : "–";
      const reqCell = padLeftVisible(
        snapshot.proxy.telemetry_available ? reqValue : style("–", ANSI_DIM, color),
        cols.req,
      );

      lines.push([statusCell, laneCell, slotCell, procsCell, portsCell, reqCell].join("  "));
    }
  }

  // 4. Fixed-height expanded log pane (placed BELOW the table so toggling logs never shifts lane rows)
  if (options.expandedLogs) {
    const isShortTerminal = typeof options.height === "number" && options.height < 24;
    const fixedLogRows = isShortTerminal
      ? Math.max(3, Math.min(TOP_FIXED_LOG_LINES, (options.height ?? 24) - 14))
      : TOP_FIXED_LOG_LINES;
    const procDisplay = options.expandedLogs.commandDisplay
      ? ` · ${clean(options.expandedLogs.commandDisplay)}`
      : options.expandedLogs.procId
        ? ` · ${clean(options.expandedLogs.procId).slice(0, 8)}`
        : "";
    const leftLabel = `  ── logs · ${clean(options.expandedLogs.slug)}${procDisplay} `;
    const rightLabel = ` ${fixedLogRows} lines · live ──`;
    const dashCount = Math.max(2, ruleWidth - leftLabel.length - rightLabel.length);
    lines.push("");
    lines.push(style(`${leftLabel}${"─".repeat(dashCount)}${rightLabel}`, ANSI_DIM, color));

    const contentWidth = Math.max(20, width - 2);
    const renderedLogLines: string[] = [];
    if (options.expandedLogs.lines.length === 0) {
      renderedLogLines.push(
        `  ${style("(no managed process logs captured yet)", ANSI_DIM, color)}`,
      );
    } else {
      const sliceCount = isShortTerminal && fixedLogRows > 1 ? fixedLogRows - 1 : fixedLogRows;
      const tail = options.expandedLogs.lines.slice(-sliceCount);
      for (const rawLogLine of tail) {
        renderedLogLines.push(`  ${sanitizeTerminalLogLine(rawLogLine, contentWidth, color)}`);
      }
      if (isShortTerminal && fixedLogRows > 1) {
        renderedLogLines.push(`  ${style("↑ more: wtlane logs -f", ANSI_DIM, color)}`);
      }
    }

    // Pad with empty lines to guarantee an exact fixed height of `fixedLogRows`
    while (renderedLogLines.length < fixedLogRows) {
      renderedLogLines.push("");
    }
    for (let i = 0; i < fixedLogRows; i += 1) {
      lines.push(renderedLogLines[i] ?? "");
    }
  }

  lines.push("");

  // 5. Recent 5 sanitized proxy requests
  lines.push(style("Recent Proxy Requests (last 5)", ANSI_DIM, color));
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

  // 6. Dedicated single-line bottom bar in live mode (confirm/notice replaces legend IN-PLACE: zero row jump!)
  let bottomBar: string | null = null;
  if (live) {
    if (options.pendingConfirm) {
      bottomBar = formatConfirmBar(options.pendingConfirm, snapshot, width, color);
    } else if (options.notice) {
      bottomBar = formatNoticeBar(options.notice, width, color);
    } else {
      bottomBar = formatShortcutLegend(width, color);
    }
    lines.push("");
    lines.push(bottomBar);
  } else if (options.pendingConfirm) {
    bottomBar = formatConfirmBar(options.pendingConfirm, snapshot, width, color);
    lines.push("");
    lines.push(bottomBar);
  }

  if (options.height && options.height > 4 && lines.length > options.height) {
    if (bottomBar !== null) {
      // Keep the dedicated bottom bar pinned as the final row even in short terminals.
      const keep = lines.slice(0, options.height - 1);
      keep.push(bottomBar);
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
  let noticeTimer: NodeJS.Timeout | null = null;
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

  const clearNoticeTimer = (): void => {
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
  };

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

  const setTransientNotice = (msg: string | null, autoClearMs?: number): void => {
    clearNoticeTimer();
    notice = msg;
    if (msg && autoClearMs && autoClearMs > 0 && !stopped) {
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        if (!stopped && notice === msg) {
          notice = null;
          if (lastSnapshot) {
            paint(lastSnapshot);
          }
        }
      }, autoClearMs);
      noticeTimer.unref?.();
    }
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
          commandDisplay: res.commandDisplay ?? null,
          lines: res.lines.slice(-TOP_FIXED_LOG_LINES),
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
    clearNoticeTimer();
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
          setTransientNotice("Not inside a git repository — showing all repositories.", 3000);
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
          setTransientNotice(
            error instanceof Error ? clean(error.message) : clean(String(error)),
            4000,
          );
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
        commandDisplay: null,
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
          commandDisplay: res.commandDisplay ?? null,
          lines: res.lines.slice(-TOP_FIXED_LOG_LINES),
        };
        paint(lastSnapshot);
      }
    } catch (error) {
      if (!stopped && lastSnapshot) {
        setTransientNotice(
          `Logs error: ${error instanceof Error ? clean(error.message) : clean(String(error))}`,
          3000,
        );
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
          setTransientNotice("Stop lane action unavailable in this session.", 3000);
        } else {
          setTransientNotice(`Stopping ${clean(confirm.lane.slug)}…`);
          if (lastSnapshot) paint(lastSnapshot);
          const res = await options.stopLane(confirm.lane);
          setTransientNotice(res.message, 3000);
        }
      } else {
        if (!options.runGcAction) {
          setTransientNotice("GC action unavailable in this session.", 3000);
        } else {
          setTransientNotice("Running orphan GC…");
          if (lastSnapshot) paint(lastSnapshot);
          const res = await options.runGcAction(confirm.repoOnly);
          setTransientNotice(res.message, 3000);
        }
      }
    } catch (error) {
      setTransientNotice(
        `Action failed: ${error instanceof Error ? clean(error.message) : clean(String(error))}`,
        4000,
      );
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
          i += i + 2 < text.length ? 3 : text.length - i;
          continue;
        }
        if (next === 0x5d) {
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
          setTransientNotice("cancelled", 1500);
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
          setTransientNotice("cancelled", 1500);
          if (lastSnapshot) paint(lastSnapshot);
        }
        return;
      }

      if (ch === "q" || ch === "Q") {
        requestStop();
        return;
      }
      if (ch === "r" || ch === "R") {
        setTransientNotice(null);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void triggerRefresh();
        return;
      }
      if (ch === "a" || ch === "A") {
        repoOnly = !repoOnly;
        setTransientNotice(null);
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
          setTransientNotice(null);
          paint(lastSnapshot);
        }
        return;
      }
      if (ch === "g" || ch === "G") {
        if (lastSnapshot) {
          pendingConfirm = { kind: "gc", repoOnly };
          setTransientNotice(null);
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
    clearNoticeTimer();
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
        return { procId: null, commandDisplay: null, lines: [] };
      }
      const res = await readTailLines(target.logPath, TOP_FIXED_LOG_LINES);
      return {
        procId: target.procId,
        commandDisplay: target.commandDisplay ?? null,
        lines: res.lines,
      };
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
        downRes.stoppedProcs.length > 0 ? ` · ${downRes.stoppedProcs.length} exited` : "";
      return { message: `Stopped ${clean(lane.slug)}${procNote}` };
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
        }`,
      };
    },
    registerSignals: options.registerSignals,
  });

  return { mode: "live", snapshot: null };
}
