import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { probePort, probePorts } from "../../src/ui/probe.js";

async function startTcpListener(
  host: string,
  ipv6Only = false,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer((socket) => {
    socket.end();
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: 0, ...(ipv6Only ? { ipv6Only: true } : {}) }, () => {
      const addr = server.address();
      resolve(addr && typeof addr === "object" ? addr.port : 0);
    });
  });
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function allocateClosedPort(): Promise<number> {
  const srv = await startTcpListener("127.0.0.1");
  const { port } = srv;
  await srv.close();
  return port;
}

async function isIpv6LoopbackSupported(): Promise<boolean> {
  try {
    const srv = await startTcpListener("::1", true);
    await srv.close();
    return true;
  } catch {
    return false;
  }
}

describe("probePorts", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) {
        await close();
      }
    }
  });

  it("detects listening IPv4 (127.0.0.1) TCP ports and returns non-negative latency_ms", async () => {
    const srv = await startTcpListener("127.0.0.1");
    closers.push(srv.close);

    const res = await probePort(srv.port, 500);
    expect(res.port).toBe(srv.port);
    expect(res.listening).toBe(true);
    expect(typeof res.latency_ms).toBe("number");
    expect(res.latency_ms).toBeGreaterThanOrEqual(0);
  });

  it("automatically falls back to IPv6 ([::1]) when IPv4 returns ECONNREFUSED", async () => {
    if (!(await isIpv6LoopbackSupported())) {
      return;
    }

    const v6Srv = await startTcpListener("::1", true);
    closers.push(v6Srv.close);

    const res = await probePort(v6Srv.port, 500);
    expect(res.port).toBe(v6Srv.port);
    expect(res.listening).toBe(true);
    expect(typeof res.latency_ms).toBe("number");
  });

  it("returns listening: false and latency_ms: null for closed/unbound ports", async () => {
    const closedPort = await allocateClosedPort();
    const res = await probePort(closedPort, 150);
    expect(res).toEqual({
      port: closedPort,
      listening: false,
      latency_ms: null,
    });
  });

  it("safely converges invalid port numbers without throwing", async () => {
    const invalidPorts = [0, -1, 65536, 999999, Number.NaN, 1.5, Number.POSITIVE_INFINITY];
    const results = await probePorts(invalidPorts);
    expect(results).toHaveLength(invalidPorts.length);
    for (let i = 0; i < invalidPorts.length; i += 1) {
      expect(results[i]?.listening).toBe(false);
      expect(results[i]?.latency_ms).toBeNull();
    }
  });

  it("probes multiple ports with bounded concurrency, deduplication, and preserved input order", async () => {
    const srvA = await startTcpListener("127.0.0.1");
    const srvB = await startTcpListener("127.0.0.1");
    closers.push(srvA.close, srvB.close);

    const closedPorts = await Promise.all([
      allocateClosedPort(),
      allocateClosedPort(),
      allocateClosedPort(),
      allocateClosedPort(),
      allocateClosedPort(),
      allocateClosedPort(),
    ]);

    const inputPorts = [
      closedPorts[0] ?? 19991,
      srvA.port,
      -5,
      closedPorts[1] ?? 19992,
      srvB.port,
      srvA.port, // duplicate
      ...closedPorts.slice(2),
      0,
    ];

    const results = await probePorts(inputPorts, { concurrency: 3, timeoutMs: 250 });
    expect(results).toHaveLength(inputPorts.length);
    expect(results.map((r) => r.port)).toEqual(inputPorts);
    expect(results[0]?.listening).toBe(false);
    expect(results[1]?.listening).toBe(true);
    expect(results[2]).toEqual({ port: -5, listening: false, latency_ms: null });
    expect(results[4]?.listening).toBe(true);
    expect(results[5]?.listening).toBe(true);
    expect(results[results.length - 1]).toEqual({ port: 0, listening: false, latency_ms: null });
  });

  it("returns empty array for empty input", async () => {
    expect(await probePorts([])).toEqual([]);
  });
});
