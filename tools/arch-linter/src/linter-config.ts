/**
 * Loading `linter-config.yaml`: a bound on its size, and a shape check on the
 * keys of the opt-in rules.
 *
 * The other keys are not checked here. They were read tolerantly before this
 * check existed, and a project whose file loads today must still load.
 */
import { createReadStream } from "node:fs";
import { z } from "zod";
import {
  loadOptionalYamlConfig,
  type OptionalYamlConfig,
} from "./optional-yaml-config.js";
import type { LinterConfig } from "./subpath-violation.js";

/** Far above any real file: this repository's own is about 11 KB. */
export const MAX_LINTER_CONFIG_BYTES = 1024 * 1024;

const Switch = z.object({ enforce: z.boolean().optional() }).strict();
const Names = z.array(z.string().min(1));

/**
 * The bounds of the allow-list of `source-outside-layers`. A name with a
 * directory or a `*` in it, or of no source file, would never match, so it is
 * refused.
 */
const MAX_ENTRIES = 1000;
const FileNames = z
  .array(
    z
      .string()
      .max(255)
      .regex(
        /^[^/\\*]+\.(ts|tsx|mts|cts)$/,
        "expected the name of one TypeScript file, with no directory or `*`",
      ),
  )
  .max(MAX_ENTRIES);

const OptInRulesSchema = z.object({
  domain_globals: Switch.optional(),
  source_outside_layers: Switch.optional(),
  source_outside_layers_allowlist: z
    .array(
      z
        .object({
          package: z.string().min(1).max(255),
          allowed_files: FileNames.optional(),
        })
        .strict(),
    )
    .max(MAX_ENTRIES)
    .optional(),
  application_packages: Switch.optional(),
  application_package_allowlist: z
    .array(
      z
        .object({
          package: z.string().min(1),
          allowed_packages: Names.optional(),
        })
        .strict(),
    )
    .optional(),
});

/** The config unchanged, or an error that names the first wrong field. */
export function parseLinterConfig(value: unknown): LinterConfig {
  const result = OptInRulesSchema.safeParse(value);
  if (!result.success) {
    const { path, message } = result.error.issues[0]!;
    throw new Error(`${path.join(".")}: ${message}`);
  }
  return value as LinterConfig;
}

/** Reads one byte past the limit at most, so a larger file is never held. */
async function readBounded(filePath: string): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of createReadStream(filePath, {
    end: MAX_LINTER_CONFIG_BYTES,
  })) {
    chunks.push(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  if (size > MAX_LINTER_CONFIG_BYTES) {
    throw new Error(`larger than ${MAX_LINTER_CONFIG_BYTES} bytes`);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function loadLinterConfig(
  filePath: string,
): Promise<OptionalYamlConfig<LinterConfig>> {
  return loadOptionalYamlConfig(filePath, readBounded, parseLinterConfig);
}
