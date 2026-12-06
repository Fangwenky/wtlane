import { readFile } from "node:fs/promises";
import { parse as parseToml, TomlError } from "smol-toml";
import { z } from "zod";
import { hasControlChars } from "../utils/terminal.js";
import {
  DEFAULT_HOOK_MODE,
  DEFAULT_PORT_POOL,
  DEFAULT_PROXY_DOMAIN,
  DEFAULT_PROXY_MODE,
  DEFAULT_PROXY_PORT,
  DEFAULT_SLOT_SIZE,
  HOOK_MODES,
  PROXY_MODES,
  WTLANE_CONFIG_VERSION,
} from "./constants.js";
import {
  ConfigValidationError,
  extractZodIssues,
  formatTomlError,
  formatZodError,
} from "./errors.js";
import { portSchema } from "./schema.js";

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const dnsDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, { error: "Proxy domain must not be empty" })
  .max(253, { error: "Proxy domain must be <= 253 characters" })
  .refine(
    (value) =>
      !value.startsWith(".") &&
      !value.endsWith(".") &&
      value.split(".").every((label) => DNS_LABEL_PATTERN.test(label)),
    {
      error:
        'Proxy domain must be a valid DNS suffix (e.g. "localhost", "local.test") with lowercase alphanumeric labels',
    },
  );

export const globalPortsConfigSchema = z
  .object({
    pool: z
      .tuple([portSchema, portSchema])
      .refine(([start, end]) => start < end, {
        error: "Port pool start must be strictly less than end",
      })
      .default([DEFAULT_PORT_POOL[0], DEFAULT_PORT_POOL[1]]),
    slot_size: z.number().int().min(1).max(1000).default(DEFAULT_SLOT_SIZE),
  })
  .strict();

export const globalProxyConfigSchema = z
  .object({
    mode: z.enum(PROXY_MODES).default(DEFAULT_PROXY_MODE),
    port: portSchema.default(DEFAULT_PROXY_PORT),
    domain: dnsDomainSchema.default(DEFAULT_PROXY_DOMAIN),
  })
  .strict();

export const globalZeroConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    auto_compose: z.boolean().default(false),
  })
  .strict();

export const globalHooksConfigSchema = z
  .object({
    mode: z.enum(HOOK_MODES).default(DEFAULT_HOOK_MODE),
  })
  .strict();

export const globalLanesConfigSchema = z
  .object({
    dir_template: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((value) => !hasControlChars(value), {
        error: "dir_template must not contain control characters",
      })
      .refine(
        (value) => !value.startsWith("/") && !value.startsWith("\\") && !/^[A-Za-z]:/.test(value),
        {
          error: "dir_template must be a relative path under the repository parent directory",
        },
      )
      .refine(
        (value) => !value.split(/[\\/]+/).some((segment) => segment === ".." || segment === "."),
        {
          error: 'dir_template must not contain "." or ".." path segments',
        },
      )
      .refine((value) => value.includes("{{slug}}"), {
        error: 'dir_template must include the "{{slug}}" placeholder',
      })
      .optional(),
  })
  .strict();

export const globalExecConfigSchema = z
  .object({
    auto_inject_port: z.boolean().default(true),
  })
  .strict();

export const globalConfigSchema = z
  .object({
    version: z
      .literal(WTLANE_CONFIG_VERSION, {
        error: `Global config version must be ${WTLANE_CONFIG_VERSION}`,
      })
      .default(WTLANE_CONFIG_VERSION),
    ports: globalPortsConfigSchema.prefault({}),
    proxy: globalProxyConfigSchema.prefault({}),
    zero_config: globalZeroConfigSchema.prefault({}),
    hooks: globalHooksConfigSchema.prefault({}),
    lanes: globalLanesConfigSchema.optional(),
    exec: globalExecConfigSchema.optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const [poolStart, poolEnd] = config.ports.pool;
    const poolSize = poolEnd - poolStart + 1;
    if (poolSize < config.ports.slot_size) {
      ctx.addIssue({
        code: "custom",
        path: ["ports", "slot_size"],
        message: `slot_size (${config.ports.slot_size}) exceeds port pool capacity (${poolSize})`,
      });
    }
  });

export type GlobalPortsConfig = z.infer<typeof globalPortsConfigSchema>;
export type GlobalProxyConfig = z.infer<typeof globalProxyConfigSchema>;
export type GlobalZeroConfig = z.infer<typeof globalZeroConfigSchema>;
export type GlobalHooksConfig = z.infer<typeof globalHooksConfigSchema>;
export type GlobalLanesConfig = z.infer<typeof globalLanesConfigSchema>;
export type GlobalExecConfig = z.infer<typeof globalExecConfigSchema>;
export type GlobalConfig = z.infer<typeof globalConfigSchema>;
export type GlobalConfigInput = z.input<typeof globalConfigSchema>;

export interface LoadedGlobalConfig {
  readonly config: GlobalConfig;
  readonly exists: boolean;
  readonly path: string;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function getDefaultGlobalConfig(): GlobalConfig {
  return globalConfigSchema.parse({});
}

export function parseGlobalConfig(tomlSource: string, sourcePath?: string): GlobalConfig {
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

  const parsed = globalConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigValidationError(
      formatZodError(parsed.error, sourcePath),
      extractZodIssues(parsed.error),
      sourcePath,
    );
  }

  return parsed.data;
}

export async function loadGlobalConfig(filePath: string): Promise<LoadedGlobalConfig> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return {
        config: getDefaultGlobalConfig(),
        exists: false,
        path: filePath,
      };
    }
    throw error;
  }

  return {
    config: parseGlobalConfig(content, filePath),
    exists: true,
    path: filePath,
  };
}
