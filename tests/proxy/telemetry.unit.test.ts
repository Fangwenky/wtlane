import { describe, expect, it } from "vitest";
import {
  MAX_TELEMETRY_PATHNAME_LENGTH,
  type ProxyTelemetryRecord,
  ProxyTelemetryStore,
  sanitizeTelemetryPathname,
  stripAnsiAndControlChars,
} from "../../src/proxy/telemetry.js";

describe("sanitizeTelemetryPathname", () => {
  it("strips query strings and fragments while keeping clean pathname", () => {
    expect(sanitizeTelemetryPathname("/api/users?token=secret&pwd=123#frag")).toBe("/api/users");
    expect(sanitizeTelemetryPathname("/v1/search?q=hello&api_key=xyz")).toBe("/v1/search");
    expect(sanitizeTelemetryPathname("/dashboard#settings")).toBe("/dashboard");
  });

  it("strips scheme, userinfo credentials, and host from absolute and protocol-relative URLs", () => {
    expect(
      sanitizeTelemetryPathname("http://admin:supersecret@app.localhost:1355/orders/42?a=1#h"),
    ).toBe("/orders/42");
    expect(sanitizeTelemetryPathname("https://ghp_secret@example.com/hook?token=abc")).toBe(
      "/hook",
    );
    expect(sanitizeTelemetryPathname("//user:pass@evil.local/private/path?pwd=1#frag")).toBe(
      "/private/path",
    );
    // Malformed host that causes WHATWG URL parser to throw still strips userinfo & query.
    expect(
      sanitizeTelemetryPathname("http://alice:topsecret@[invalid-host/v2/items?secret=123#hash"),
    ).toBe("/v2/items");
  });

  it("removes ANSI escape sequences (CSI/OSC/ESC) and C0/C1 control characters", () => {
    const injected = "/safe/\x1b[31mred\x1b[0m/\x1b]0;pwned\x07path\r\n\x00\x7f?token=123";
    const sanitized = sanitizeTelemetryPathname(injected);
    expect(sanitized).toBe("/safe/red/path");
    expect(sanitized).not.toContain("\x1b");
    expect(sanitized).not.toContain("\r");
    expect(sanitized).not.toContain("\n");
    expect(sanitized).not.toContain("\x00");
    expect(sanitized).not.toContain("token=123");
  });

  it("truncates overly long paths to 256 chars and falls back to '/' when empty", () => {
    const longPath = `/${"a".repeat(400)}?secret=xyz`;
    const sanitized = sanitizeTelemetryPathname(longPath);
    expect(sanitized.length).toBe(MAX_TELEMETRY_PATHNAME_LENGTH);
    expect(sanitized.startsWith("/")).toBe(true);
    expect(sanitized).not.toContain("secret");

    expect(sanitizeTelemetryPathname("")).toBe("/");
    expect(sanitizeTelemetryPathname("   ")).toBe("/");
    expect(sanitizeTelemetryPathname(null)).toBe("/");
    expect(sanitizeTelemetryPathname(undefined)).toBe("/");
    expect(sanitizeTelemetryPathname("?only_query=secret")).toBe("/");
  });

  it("stripAnsiAndControlChars strips OSC ST-terminated sequences and C1 controls", () => {
    expect(stripAnsiAndControlChars("abc\x1b]8;;https://evil\x1b\\link\x9b31m")).toBe("abclink31m");
  });
});

describe("ProxyTelemetryStore", () => {
  it("emits strictly whitelisted sanitized fields with zero headers/cookies/body", () => {
    let now = 1_700_000_000_000;
    const store = new ProxyTelemetryStore({ now: () => now });

    const rec = store.record({
      workspace_id: "ws-alpha",
      slug: "feat-auth",
      service: "api",
      method: "post",
      rawUrl: "http://user:pass@feat-auth.localhost:1355/api/login?token=secret&pwd=123#frag",
      status: 200,
      duration_ms: 14.6,
      protocol: "http",
    });

    expect(Object.keys(rec).sort()).toEqual([
      "duration_ms",
      "method",
      "pathname",
      "protocol",
      "service",
      "slug",
      "status",
      "ts",
      "workspace_id",
    ]);
    expect(rec).toEqual({
      ts: new Date(now).toISOString(),
      workspace_id: "ws-alpha",
      slug: "feat-auth",
      service: "api",
      method: "POST",
      pathname: "/api/login",
      status: 200,
      duration_ms: 15,
      protocol: "http",
    });
    const serialized = JSON.stringify(rec);
    expect(serialized).not.toContain("pass");
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("pwd");
    expect(serialized).not.toContain("frag");

    now += 1000;
    const snap = store.getSnapshot();
    expect(snap.recent).toHaveLength(1);
    expect(snap.total_requests_60s).toBe(1);
    expect(snap.per_lane_counts_60s).toEqual({ "ws-alpha": 1 });
  });

  it("enforces per-lane ring limit of 20 (with slug fallback) and global limit of 200", () => {
    let now = 1_700_000_000_000;
    const store = new ProxyTelemetryStore({ now: () => now });

    // Single lane (workspace_id empty -> falls back to slug) with 25 records -> retains newest 20
    for (let i = 1; i <= 25; i += 1) {
      now += 10;
      store.record({
        workspace_id: "",
        slug: "fallback-lane",
        service: "web",
        method: "GET",
        rawUrl: `/item/${i}?secret=${i}`,
        status: 200,
        duration_ms: i,
        protocol: "http",
      });
    }

    const fallbackLane = store.getLaneRecords("fallback-lane");
    expect(fallbackLane).toHaveLength(20);
    expect(fallbackLane[0]?.pathname).toBe("/item/25");
    expect(fallbackLane[19]?.pathname).toBe("/item/6");
    expect(store.getRecent()).toHaveLength(20);

    // Add 12 more lanes * 20 records = 240 more records -> global cap stays strictly 200
    for (let laneIdx = 1; laneIdx <= 12; laneIdx += 1) {
      for (let reqIdx = 1; reqIdx <= 20; reqIdx += 1) {
        now += 10;
        store.record({
          workspace_id: `ws-${laneIdx}`,
          slug: `lane-${laneIdx}`,
          service: "api",
          method: "GET",
          rawUrl: `/l${laneIdx}/r${reqIdx}`,
          status: 200,
          duration_ms: 1,
          protocol: "http",
        });
      }
    }

    const recent = store.getRecent();
    expect(recent).toHaveLength(200);
    expect(recent[0]?.pathname).toBe("/l12/r20");
    // Oldest lanes were evicted cleanly from per-lane map too.
    expect(store.getLaneRecords("fallback-lane")).toHaveLength(0);
    expect(store.getLaneRecords("ws-1")).toHaveLength(0);
    expect(store.getLaneRecords("ws-2")).toHaveLength(0);
    expect(store.getLaneRecords("ws-3")).toHaveLength(20);
    expect(store.getLaneRecords("ws-12")).toHaveLength(20);
  });

  it("computes exact 60-second rolling window counts using injected clock", () => {
    let now = 100_000;
    const store = new ProxyTelemetryStore({ now: () => now });

    store.record({
      workspace_id: "ws-a",
      slug: "a",
      service: "web",
      method: "GET",
      rawUrl: "/first",
      status: 200,
      duration_ms: 5,
      protocol: "http",
    });

    now = 130_000; // +30s
    store.record({
      workspace_id: "ws-a",
      slug: "a",
      service: "web",
      method: "GET",
      rawUrl: "/second",
      status: 200,
      duration_ms: 5,
      protocol: "http",
    });
    store.record({
      workspace_id: "ws-b",
      slug: "b",
      service: "api",
      method: "GET",
      rawUrl: "/ws",
      status: 101,
      duration_ms: 2,
      protocol: "ws",
    });

    // At t = 159_999 (first record is 59_999ms old -> still inside 60s window)
    expect(store.getCounts60s(159_999)).toEqual({
      per_lane_counts_60s: { "ws-a": 2, "ws-b": 1 },
      total_requests_60s: 3,
    });

    // At t = 160_000 (first record is 60_000ms old -> expired)
    expect(store.getCounts60s(160_000)).toEqual({
      per_lane_counts_60s: { "ws-a": 1, "ws-b": 1 },
      total_requests_60s: 2,
    });

    // At t = 190_000 (all records expired)
    expect(store.getCounts60s(190_000)).toEqual({
      per_lane_counts_60s: {},
      total_requests_60s: 0,
    });
  });

  it("isolates subscriber exceptions and supports clean unsubscribe", () => {
    const store = new ProxyTelemetryStore();
    const received: ProxyTelemetryRecord[] = [];

    const unsubBad = store.subscribe(() => {
      throw new Error("boom listener");
    });
    const unsubGood = store.subscribe((rec) => {
      received.push(rec);
    });

    expect(() =>
      store.record({
        workspace_id: "ws-1",
        slug: "s1",
        service: "web",
        method: "GET",
        rawUrl: "/ok",
        status: 200,
        duration_ms: 3,
        protocol: "http",
      }),
    ).not.toThrow();

    expect(received).toHaveLength(1);
    expect(received[0]?.pathname).toBe("/ok");

    unsubBad();
    unsubGood();

    store.record({
      workspace_id: "ws-1",
      slug: "s1",
      service: "web",
      method: "GET",
      rawUrl: "/after-unsub",
      status: 200,
      duration_ms: 2,
      protocol: "http",
    });

    expect(received).toHaveLength(1);
    expect(store.getRecent()).toHaveLength(2);
  });

  it("handles prototype property names (toString, constructor, __proto__) safely in getCounts60s", () => {
    const now = 200_000;
    const store = new ProxyTelemetryStore({ now: () => now });

    for (const specialKey of ["toString", "constructor", "__proto__"]) {
      store.record({
        workspace_id: "",
        slug: specialKey,
        service: "web",
        method: "GET",
        rawUrl: `/${specialKey}`,
        status: 200,
        duration_ms: 1,
        protocol: "http",
      });
    }

    const counts = store.getCounts60s(now);
    expect(counts.total_requests_60s).toBe(3);
    expect(Object.hasOwn(counts.per_lane_counts_60s, "toString")).toBe(true);
    expect(Object.hasOwn(counts.per_lane_counts_60s, "constructor")).toBe(true);
    expect(Object.hasOwn(counts.per_lane_counts_60s, "__proto__")).toBe(true);
    expect(counts.per_lane_counts_60s.toString).toBe(1);
    expect(counts.per_lane_counts_60s.constructor).toBe(1);
    expect(Object.getOwnPropertyDescriptor(counts.per_lane_counts_60s, "__proto__")?.value).toBe(1);
    expect(Object.getPrototypeOf(counts.per_lane_counts_60s)).toBe(Object.prototype);
  });
});
