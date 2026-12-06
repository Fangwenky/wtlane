import { redactTextLine } from "../utils/redact.js";
import { sanitizeTerminalText } from "../utils/terminal.js";

const ANSI_RESET = "\x1b[0m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_DIM = "\x1b[2m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_BLUE = "\x1b[34m";

function cleanSegment(raw: string): string {
  // Strictly strip terminal escapes, redact secrets, and never emit exclamation marks.
  return sanitizeTerminalText(redactTextLine(raw)).replaceAll("!", "").trim();
}

function formatMeasuredDuration(durationMs: number): string {
  const safeMs = Math.max(0, Math.round(durationMs));
  if (safeMs < 1_000) {
    return `${safeMs} ms`;
  }
  return `${(safeMs / 1_000).toFixed(1)}s`;
}

function formatMeasuredBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= 1024 ** 3) {
    return `${(safe / 1024 ** 3).toFixed(1)} GB`;
  }
  if (safe >= 1024 ** 2) {
    return `${Math.round(safe / 1024 ** 2)} MB`;
  }
  if (safe >= 1024) {
    return `${Math.round(safe / 1024)} KB`;
  }
  return `${safe} B`;
}

function formatOrdinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) {
    return `${n}th`;
  }
  const mod10 = n % 10;
  if (mod10 === 1) return `${n}st`;
  if (mod10 === 2) return `${n}nd`;
  if (mod10 === 3) return `${n}rd`;
  return `${n}th`;
}

function paint(text: string, code: string, color: boolean): string {
  return color ? `${code}${text}${ANSI_RESET}` : text;
}

function prefixLine(
  glyphColor: string,
  unicodeGlyph: string,
  asciiGlyph: string,
  subsystem: string,
  color: boolean,
): string {
  const glyph = color ? paint(unicodeGlyph, glyphColor, true) : asciiGlyph;
  const brand = paint("wtlane", ANSI_DIM, color);
  const sub = paint(subsystem.padEnd(5), ANSI_BOLD, color);
  return `${glyph} ${brand} ${sub} `;
}

export interface GoMicroReceiptInput {
  readonly slug: string;
  readonly durationMs: number;
  readonly cowDurationMs?: number;
  readonly url?: string;
  readonly color?: boolean;
}

/**
 * 1-line restrained micro-receipt for isolated lane startup (`go` / `up`).
 * Zero emoji, zero exclamation marks, measured numbers only.
 */
export function formatGoMicroReceipt(input: GoMicroReceiptInput): string {
  const color = Boolean(input.color);
  const parts: string[] = [
    `${cleanSegment(input.slug)} ready in ${formatMeasuredDuration(input.durationMs)}`,
  ];
  if (input.cowDurationMs !== undefined && input.cowDurationMs > 0) {
    parts.push(`deps CoW ${formatMeasuredDuration(input.cowDurationMs)}`);
  }
  if (input.url) {
    parts.push(cleanSegment(input.url));
  }
  return `${prefixLine(ANSI_GREEN, "✓", "ok", "go", color)}${parts.join(" · ")}\n`;
}

export interface GuardMicroReceiptInput {
  readonly commandSummary: string;
  readonly targetDb?: string;
  readonly monthCount?: number;
  readonly nextHint?: string;
  readonly color?: boolean;
}

/**
 * 1-line restrained micro-receipt when `guard` blocks a destructive DB command.
 * Uses amber glyph (successful protection, not a crash). Zero emoji, zero exclamation marks.
 */
export function formatGuardMicroReceipt(input: GuardMicroReceiptInput): string {
  const color = Boolean(input.color);
  const cmd = cleanSegment(input.commandSummary).slice(0, 48);
  const targetPart = input.targetDb ? ` on primary DB ${cleanSegment(input.targetDb)}` : "";
  const parts: string[] = [`blocked "${cmd}"${targetPart}`];
  if (input.monthCount !== undefined && input.monthCount > 0) {
    parts.push(`${formatOrdinal(input.monthCount)} this month`);
  }
  const nextText = input.nextHint
    ? ` ${paint(`-> ${cleanSegment(input.nextHint)}`, ANSI_DIM, color)}`
    : "";
  return `${prefixLine(ANSI_YELLOW, "✗", "x", "guard", color)}${parts.join(" · ")}${nextText}\n`;
}

export interface SnapMicroReceiptInput {
  readonly name?: string;
  readonly durationMs?: number;
  readonly skippedOver500Mb?: boolean;
  readonly dbName?: string;
  readonly sizeMb?: number;
  readonly limitMb?: number;
  readonly color?: boolean;
}

/**
 * 1-line restrained micro-receipt for automatic pre-migrate snapshot (saved or >500 MB skipped).
 * Zero emoji, zero exclamation marks, measured values only.
 */
export function formatSnapMicroReceipt(input: SnapMicroReceiptInput): string {
  const color = Boolean(input.color);
  if (input.skippedOver500Mb) {
    const dbPart = input.dbName ? `${cleanSegment(input.dbName)} is ` : "database is ";
    const sizePart = input.sizeMb !== undefined ? `${Math.round(input.sizeMb)} MB` : "over limit";
    const limitPart = input.limitMb ?? 500;
    const hint = paint("· wtlane snap save --force", ANSI_DIM, color);
    return `${prefixLine(ANSI_YELLOW, "↺", "<-", "snap", color)}skipped auto-snapshot · ${dbPart}${sizePart} (limit ${limitPart} MB) ${hint}\n`;
  }

  const snapName = cleanSegment(input.name ?? "auto-pre-migrate");
  const dur = formatMeasuredDuration(input.durationMs ?? 0);
  const hint = paint("· undo: wtlane snap restore", ANSI_DIM, color);
  return `${prefixLine(ANSI_BLUE, "↺", "<-", "snap", color)}${snapName} saved in ${dur} ${hint}\n`;
}

export interface GcMicroReceiptInput {
  readonly lanes: number;
  readonly ports: number;
  readonly ramBytes?: number;
  readonly diskBytes?: number;
  readonly color?: boolean;
}

/**
 * 1-line restrained micro-receipt for GC resource reclamation.
 * Only reports real measured counts/bytes. Zero emoji, zero exclamation marks.
 */
export function formatGcMicroReceipt(input: GcMicroReceiptInput): string {
  const color = Boolean(input.color);
  const parts: string[] = [
    `reclaimed ${input.lanes} lane${input.lanes === 1 ? "" : "s"}`,
    `${input.ports} port${input.ports === 1 ? "" : "s"}`,
  ];
  if (input.ramBytes !== undefined && input.ramBytes > 0) {
    parts.push(`${formatMeasuredBytes(input.ramBytes)} RAM`);
  }
  if (input.diskBytes !== undefined && input.diskBytes > 0) {
    parts.push(`${formatMeasuredBytes(input.diskBytes)} disk`);
  }
  return `${prefixLine(ANSI_GREEN, "✓", "ok", "gc", color)}${parts.join(" · ")}\n`;
}
