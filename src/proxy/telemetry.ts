export const DEFAULT_TELEMETRY_PER_LANE_LIMIT = 20;
export const DEFAULT_TELEMETRY_GLOBAL_LIMIT = 200;
export const DEFAULT_TELEMETRY_WINDOW_MS = 60_000;
export const MAX_TELEMETRY_PATHNAME_LENGTH = 256;
const MAX_ROLLING_WINDOW_EVENTS = 10_000;

export type ProxyTelemetryProtocol = "http" | "ws";

export interface ProxyTelemetryRecord {
  readonly ts: string;
  readonly workspace_id: string;
  readonly slug: string;
  readonly service: string;
  readonly method: string;
  readonly pathname: string;
  readonly status: number;
  readonly duration_ms: number;
  readonly protocol: ProxyTelemetryProtocol;
}

export interface RecordTelemetryInput {
  readonly workspace_id: string;
  readonly slug: string;
  readonly service: string;
  readonly method: string;
  readonly rawUrl?: string | null;
  readonly status: number;
  readonly duration_ms: number;
  readonly protocol: ProxyTelemetryProtocol;
  readonly now?: number;
}

export interface ProxyTelemetryCounts60s {
  readonly per_lane_counts_60s: Record<string, number>;
  readonly total_requests_60s: number;
}

export interface ProxyTelemetrySnapshot extends ProxyTelemetryCounts60s {
  readonly recent: readonly ProxyTelemetryRecord[];
  readonly started_at: string;
}

export type ProxyTelemetryListener = (record: ProxyTelemetryRecord) => void;

export interface ProxyTelemetryStoreOptions {
  readonly perLaneLimit?: number;
  readonly globalLimit?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
  readonly startedAt?: string;
}

/**
 * Strips ANSI escape sequences (CSI, OSC, and 2-byte ESC sequences) and all
 * C0/C1 control characters (`0x00-0x1f`, `0x7f-0x9f`) to prevent terminal
 * escape-sequence injection.
 */
export function stripAnsiAndControlChars(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code === 0x1b) {
      const next = input.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI sequence: ESC [ ... final byte 0x40..0x7e
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) {
            break;
          }
        }
        continue;
      }
      if (next === 0x5d) {
        // OSC sequence: ESC ] ... terminated by BEL (0x07) or ST (ESC \)
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          if (c === 0x07) {
            i += 1;
            break;
          }
          if (c === 0x1b && input.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next >= 0x40 && next <= 0x5f) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      i += 1;
      continue;
    }

    out += input[i] ?? "";
    i += 1;
  }
  return out;
}

function sanitizeTelemetryField(raw: string, fallback: string, maxLen = 128): string {
  const cleaned = stripAnsiAndControlChars(raw).trim();
  if (cleaned.length === 0) {
    return fallback;
  }
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function fallbackExtractPathname(raw: string): string {
  const queryIdx = raw.indexOf("?");
  const hashIdx = raw.indexOf("#");
  let cutIdx = raw.length;
  if (queryIdx !== -1 && queryIdx < cutIdx) {
    cutIdx = queryIdx;
  }
  if (hashIdx !== -1 && hashIdx < cutIdx) {
    cutIdx = hashIdx;
  }
  let candidate = raw.slice(0, cutIdx).trim();

  // Strip scheme + authority (including userinfo@host:port) if present.
  const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\//i.exec(candidate);
  if (schemeMatch) {
    const afterScheme = candidate.slice(schemeMatch[0].length);
    const slashIdx = afterScheme.indexOf("/");
    candidate = slashIdx === -1 ? "/" : afterScheme.slice(slashIdx);
  } else if (candidate.startsWith("//")) {
    const afterSlashes = candidate.slice(2);
    const slashIdx = afterSlashes.indexOf("/");
    candidate = slashIdx === -1 ? "/" : afterSlashes.slice(slashIdx);
  }

  // Defense-in-depth: strip any remaining userinfo before first slash.
  const firstSlash = candidate.indexOf("/");
  const atIdx = candidate.indexOf("@");
  if (atIdx !== -1 && (firstSlash === -1 || atIdx < firstSlash)) {
    candidate = firstSlash === -1 ? "/" : candidate.slice(firstSlash);
  }

  if (candidate.length === 0) {
    return "/";
  }
  return candidate.startsWith("/") ? candidate : `/${candidate}`;
}

/**
 * Safely extracts and sanitizes a request pathname for telemetry storage:
 * - Parses URLs safely, stripping scheme, userinfo (`user:pass@`), host,
 *   `?query` string, and `#fragment`.
 * - Removes ANSI escape sequences and all ASCII/C1 control characters.
 * - Truncates to `MAX_TELEMETRY_PATHNAME_LENGTH` (256 chars) and falls back
 *   to `"/"` when empty.
 */
export function sanitizeTelemetryPathname(rawUrl: string | undefined | null): string {
  if (typeof rawUrl !== "string") {
    return "/";
  }

  const strippedRaw = stripAnsiAndControlChars(rawUrl).trim();
  if (strippedRaw.length === 0) {
    return "/";
  }

  let pathname: string;
  try {
    const parsed = new URL(strippedRaw, "http://wtlane.invalid");
    pathname = parsed.pathname;
  } catch {
    pathname = fallbackExtractPathname(strippedRaw);
  }

  // Strip any residual query/hash or control chars after URL parsing.
  const qIdx = pathname.indexOf("?");
  if (qIdx !== -1) {
    pathname = pathname.slice(0, qIdx);
  }
  const hIdx = pathname.indexOf("#");
  if (hIdx !== -1) {
    pathname = pathname.slice(0, hIdx);
  }

  const cleaned = stripAnsiAndControlChars(pathname).trim();
  if (cleaned.length === 0) {
    return "/";
  }

  const normalized = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  return normalized.length > MAX_TELEMETRY_PATHNAME_LENGTH
    ? normalized.slice(0, MAX_TELEMETRY_PATHNAME_LENGTH)
    : normalized;
}

interface RollingWindowEvent {
  readonly tsMs: number;
  readonly laneKey: string;
}

/**
 * Lightweight in-memory ring buffer for sanitized built-in proxy traffic
 * telemetry. Retains at most `perLaneLimit` (20) recent records per lane and
 * `globalLimit` (200) globally, tracks 60-second rolling request counts, and
 * supports fault-isolated subscriptions for live streaming (SSE).
 */
export class ProxyTelemetryStore {
  private readonly perLaneLimit: number;
  private readonly globalLimit: number;
  private readonly windowMs: number;
  private readonly clock: () => number;
  private readonly startedAt: string;

  /** Chronological order (oldest -> newest). */
  private readonly globalRecords: ProxyTelemetryRecord[] = [];
  private readonly perLaneRecords = new Map<string, ProxyTelemetryRecord[]>();
  private readonly rollingEvents: RollingWindowEvent[] = [];
  private readonly listeners = new Set<ProxyTelemetryListener>();

  constructor(options: ProxyTelemetryStoreOptions = {}) {
    this.perLaneLimit = Math.max(1, options.perLaneLimit ?? DEFAULT_TELEMETRY_PER_LANE_LIMIT);
    this.globalLimit = Math.max(1, options.globalLimit ?? DEFAULT_TELEMETRY_GLOBAL_LIMIT);
    this.windowMs = Math.max(1_000, options.windowMs ?? DEFAULT_TELEMETRY_WINDOW_MS);
    this.clock = options.now ?? (() => Date.now());
    this.startedAt = options.startedAt ?? new Date(this.clock()).toISOString();
  }

  get startedAtIso(): string {
    return this.startedAt;
  }

  private resolveLaneKey(workspaceId: string, slug: string): string {
    return workspaceId.length > 0 ? workspaceId : slug.length > 0 ? slug : "unknown";
  }

  private pruneRollingWindow(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    let firstValid = 0;
    while (firstValid < this.rollingEvents.length) {
      const item = this.rollingEvents[firstValid];
      if (item && item.tsMs > cutoff) {
        break;
      }
      firstValid += 1;
    }
    if (firstValid > 0) {
      this.rollingEvents.splice(0, firstValid);
    }
  }

  private removeRecordFromGlobal(target: ProxyTelemetryRecord): void {
    const idx = this.globalRecords.indexOf(target);
    if (idx !== -1) {
      this.globalRecords.splice(idx, 1);
    }
  }

  private removeRecordFromLane(laneKey: string, target: ProxyTelemetryRecord): void {
    const list = this.perLaneRecords.get(laneKey);
    if (!list) {
      return;
    }
    const idx = list.indexOf(target);
    if (idx !== -1) {
      list.splice(idx, 1);
    }
    if (list.length === 0) {
      this.perLaneRecords.delete(laneKey);
    }
  }

  record(input: RecordTelemetryInput): ProxyTelemetryRecord {
    const nowMs = input.now ?? this.clock();
    const workspaceId = sanitizeTelemetryField(input.workspace_id ?? "", "", 128);
    const slug = sanitizeTelemetryField(input.slug ?? "", "unknown", 128);
    const service = sanitizeTelemetryField(input.service ?? "", "unknown", 64);
    const method = sanitizeTelemetryField(input.method ?? "GET", "GET", 16).toUpperCase();
    const pathname = sanitizeTelemetryPathname(input.rawUrl);
    const status =
      typeof input.status === "number" && Number.isFinite(input.status)
        ? Math.max(0, Math.round(input.status))
        : 0;
    const durationMs =
      typeof input.duration_ms === "number" && Number.isFinite(input.duration_ms)
        ? Math.max(0, Math.round(input.duration_ms))
        : 0;
    const protocol: ProxyTelemetryProtocol = input.protocol === "ws" ? "ws" : "http";

    // Strictly emit only the 9 whitelisted sanitized fields (no headers, cookies, query, or body).
    const entry: ProxyTelemetryRecord = {
      ts: new Date(nowMs).toISOString(),
      workspace_id: workspaceId,
      slug,
      service,
      method,
      pathname,
      status,
      duration_ms: durationMs,
      protocol,
    };

    const laneKey = this.resolveLaneKey(workspaceId, slug);

    // 1. Per-lane ring buffer eviction
    let laneList = this.perLaneRecords.get(laneKey);
    if (!laneList) {
      laneList = [];
      this.perLaneRecords.set(laneKey, laneList);
    }
    laneList.push(entry);
    while (laneList.length > this.perLaneLimit) {
      const evicted = laneList.shift();
      if (evicted) {
        this.removeRecordFromGlobal(evicted);
      }
    }

    // 2. Global ring buffer eviction
    this.globalRecords.push(entry);
    while (this.globalRecords.length > this.globalLimit) {
      const evictedGlobal = this.globalRecords.shift();
      if (evictedGlobal) {
        const evictedLaneKey = this.resolveLaneKey(evictedGlobal.workspace_id, evictedGlobal.slug);
        this.removeRecordFromLane(evictedLaneKey, evictedGlobal);
      }
    }

    // 3. Rolling 60s window counter
    this.rollingEvents.push({ tsMs: nowMs, laneKey });
    this.pruneRollingWindow(nowMs);
    if (this.rollingEvents.length > MAX_ROLLING_WINDOW_EVENTS) {
      this.rollingEvents.splice(0, this.rollingEvents.length - MAX_ROLLING_WINDOW_EVENTS);
    }

    // 4. Fault-isolated subscriber notification
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(entry);
      } catch {
        // Never allow subscriber errors to disrupt proxy request forwarding.
      }
    }

    return entry;
  }

  /**
   * Returns recent records across all lanes in newest-first order.
   */
  getRecent(limit?: number): ProxyTelemetryRecord[] {
    const reversed = [...this.globalRecords].reverse();
    if (limit !== undefined && limit >= 0) {
      return reversed.slice(0, limit);
    }
    return reversed;
  }

  /**
   * Returns recent records for a specific lane (`workspace_id` or fallback
   * `slug`) in newest-first order.
   */
  getLaneRecords(laneKey: string): ProxyTelemetryRecord[] {
    const list = this.perLaneRecords.get(laneKey);
    if (!list) {
      return [];
    }
    return [...list].reverse();
  }

  getCounts60s(now?: number): ProxyTelemetryCounts60s {
    const nowMs = now ?? this.clock();
    this.pruneRollingWindow(nowMs);
    const counts = new Map<string, number>();
    let total = 0;

    for (const ev of this.rollingEvents) {
      if (ev.tsMs <= nowMs) {
        counts.set(ev.laneKey, (counts.get(ev.laneKey) ?? 0) + 1);
        total += 1;
      }
    }

    const perLane: Record<string, number> = {};
    for (const [laneKey, count] of counts.entries()) {
      Object.defineProperty(perLane, laneKey, {
        value: count,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    return {
      per_lane_counts_60s: perLane,
      total_requests_60s: total,
    };
  }

  getSnapshot(now?: number): ProxyTelemetrySnapshot {
    const counts = this.getCounts60s(now);
    return {
      recent: this.getRecent(),
      per_lane_counts_60s: counts.per_lane_counts_60s,
      total_requests_60s: counts.total_requests_60s,
      started_at: this.startedAt,
    };
  }

  subscribe(listener: ProxyTelemetryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
