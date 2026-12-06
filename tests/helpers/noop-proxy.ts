import type { BuiltinProxyBackend } from "../../src/proxy/builtin.js";
import { OffProxyBackend, ProxyManager } from "../../src/proxy/manager.js";

export function createNoopProxyManager(): ProxyManager {
  const off = new OffProxyBackend();
  const noopBuiltin = Object.assign(Object.create(off), {
    async ensureChainRelayStarted() {
      return {
        kind: "builtin" as const,
        running: false,
        protocol: "http" as const,
        port: 0,
      };
    },
    async stop() {
      return { stopped: false, wasRunning: false };
    },
    async getTelemetry() {
      return null;
    },
  }) as unknown as BuiltinProxyBackend;

  return new ProxyManager({
    portless: off,
    builtin: noopBuiltin,
    off,
  });
}
