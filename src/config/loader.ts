import { readFile } from "node:fs/promises";
import { parse as parseToml, TomlError } from "smol-toml";
import {
  ConfigValidationError,
  extractZodIssues,
  formatTomlError,
  formatZodError,
} from "./errors.js";
import type { GlobalConfig } from "./global-schema.js";
import { type WtlaneConfig, wtlaneConfigSchema } from "./schema.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Merges global configuration defaults into a raw parsed TOML object ONLY for
 * fields that were not explicitly declared in the repo/sidecar TOML.
 * Never overwrites explicitly specified fields and preserves invalid types or
 * unknown keys so strict Zod validation still reports exact field paths.
 */
export function mergeGlobalDefaultsIntoRawConfig(
  raw: unknown,
  globalConfig: GlobalConfig,
): unknown {
  if (!isPlainObject(raw)) {
    return raw;
  }

  const merged: Record<string, unknown> = { ...raw };

  if (raw.ports === undefined) {
    merged.ports = {
      pool: [...globalConfig.ports.pool],
      slot_size: globalConfig.ports.slot_size,
    };
  } else if (isPlainObject(raw.ports)) {
    merged.ports = {
      ...(raw.ports.pool === undefined ? { pool: [...globalConfig.ports.pool] } : {}),
      ...(raw.ports.slot_size === undefined ? { slot_size: globalConfig.ports.slot_size } : {}),
      ...raw.ports,
    };
  }

  if (raw.proxy === undefined) {
    merged.proxy = {
      mode: globalConfig.proxy.mode,
      port: globalConfig.proxy.port,
      domain: globalConfig.proxy.domain,
    };
  } else if (isPlainObject(raw.proxy)) {
    merged.proxy = {
      ...(raw.proxy.mode === undefined ? { mode: globalConfig.proxy.mode } : {}),
      ...(raw.proxy.port === undefined ? { port: globalConfig.proxy.port } : {}),
      ...(raw.proxy.domain === undefined ? { domain: globalConfig.proxy.domain } : {}),
      ...raw.proxy,
    };
  }

  return merged;
}

export function parseWtlaneConfig(
  tomlSource: string,
  sourcePath?: string,
  globalDefaults?: GlobalConfig,
): WtlaneConfig {
  let raw: unknown;
  try {
    raw = parseToml(tomlSource);
  } catch (error) {
    if (error instanceof TomlError) {
      throw new ConfigValidationError(
        formatTomlError(error, sourcePath),
        [
          {
            path: "<toml>",
            message: error.message,
            line: error.line,
            column: error.column,
          },
        ],
        sourcePath,
      );
    }
    throw error;
  }

  const effectiveRaw = globalDefaults ? mergeGlobalDefaultsIntoRawConfig(raw, globalDefaults) : raw;
  const parsed = wtlaneConfigSchema.safeParse(effectiveRaw);
  if (!parsed.success) {
    throw new ConfigValidationError(
      formatZodError(parsed.error, sourcePath),
      extractZodIssues(parsed.error),
      sourcePath,
    );
  }

  return parsed.data;
}

export async function loadWtlaneConfig(
  filePath: string,
  globalDefaults?: GlobalConfig,
): Promise<WtlaneConfig> {
  const content = await readFile(filePath, "utf8");
  return parseWtlaneConfig(content, filePath, globalDefaults);
}
