import { readFile } from "node:fs/promises";
import { parse as parseToml, TomlError } from "smol-toml";
import {
  ConfigValidationError,
  extractZodIssues,
  formatTomlError,
  formatZodError,
} from "./errors.js";
import { type WtlaneConfig, wtlaneConfigSchema } from "./schema.js";

export function parseWtlaneConfig(tomlSource: string, sourcePath?: string): WtlaneConfig {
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

  const parsed = wtlaneConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigValidationError(
      formatZodError(parsed.error, sourcePath),
      extractZodIssues(parsed.error),
      sourcePath,
    );
  }

  return parsed.data;
}

export async function loadWtlaneConfig(filePath: string): Promise<WtlaneConfig> {
  const content = await readFile(filePath, "utf8");
  return parseWtlaneConfig(content, filePath);
}
