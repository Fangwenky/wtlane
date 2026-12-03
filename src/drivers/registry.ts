import type { StateDriverKind } from "../config/constants.js";
import type { StateDriverConfig, WtlaneConfig } from "../config/schema.js";
import type { ResourceMetadata } from "../core/registry-schema.js";
import { DriverError } from "./errors.js";
import { PostgresDriver, type PostgresDriverOptions } from "./postgres.js";
import { RedisDriver, type RedisDriverOptions } from "./redis.js";
import { SqliteDriver, type SqliteDriverOptions } from "./sqlite.js";
import type { StateDriver } from "./types.js";

export type AnyStateDriver = StateDriver<StateDriverConfig, ResourceMetadata>;

export interface DefaultDriverRegistryOptions {
  readonly postgres?: PostgresDriverOptions;
  readonly sqlite?: SqliteDriverOptions;
  readonly redis?: RedisDriverOptions;
}

export class DriverRegistry {
  private readonly drivers = new Map<StateDriverKind, AnyStateDriver>();

  register<TConfig extends StateDriverConfig, TMeta extends ResourceMetadata>(
    driver: StateDriver<TConfig, TMeta>,
  ): this {
    this.drivers.set(driver.kind, driver as unknown as AnyStateDriver);
    return this;
  }

  has(kind: StateDriverKind): boolean {
    return this.drivers.has(kind);
  }

  listKinds(): StateDriverKind[] {
    return Array.from(this.drivers.keys());
  }

  get(kind: StateDriverKind, stateName?: string): AnyStateDriver {
    const driver = this.drivers.get(kind);
    if (driver) {
      return driver;
    }

    if (kind === "docker-compose") {
      throw new DriverError(
        "DRIVER_NOT_IMPLEMENTED",
        "docker-compose",
        `State driver "docker-compose"${stateName ? ` (used by state.${stateName})` : ""} is not implemented yet in M2; Docker Compose isolation lands in M3.`,
        { stateName },
      );
    }

    throw new DriverError(
      "DRIVER_NOT_FOUND",
      kind,
      `No state driver registered for kind "${kind}"${stateName ? ` (used by state.${stateName})` : ""}`,
      { stateName },
    );
  }

  validateAll(stateConfig: WtlaneConfig["state"]): void {
    for (const [stateName, config] of Object.entries(stateConfig)) {
      const driver = this.get(config.driver, stateName);
      driver.validateConfig(stateName, config);
    }
  }
}

export function createDefaultDriverRegistry(
  options: DefaultDriverRegistryOptions = {},
): DriverRegistry {
  return new DriverRegistry()
    .register(new PostgresDriver(options.postgres))
    .register(new SqliteDriver(options.sqlite))
    .register(new RedisDriver(options.redis));
}
