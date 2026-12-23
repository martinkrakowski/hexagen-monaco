import { sanitizePseudoYaml } from "../../../../domain/utils/sanitize-pseudo-yaml";
import { mapManifestDialect } from "../../../../domain/utils/manifest-dialect";
import * as yaml from "js-yaml";
import type { StructuredConfig } from "./types";
import {
  readUseCases,
  StructuredConfigShapeError,
  validateStructuredConfigEntries,
  validateStructuredConfigShape,
} from "./shape";
import { normalizeDialect } from "./dialect";
import {
  assertConfigLength,
  assertConfigWithinLimits,
  assertContextCount,
  boundedLoadOptions,
} from "./limits";

/**
 * Merge a list of YAML documents into a single object.
 * Returns null if any document is not a plain object or if two documents
 * declare the same top-level key with conflicting values. This is the
 * "no surprises" merge — visual `---` separators between disjoint sections
 * (a common authoring style) work; ambiguous overrides do not.
 */
function tryMergeMultiDocYaml(
  rawConfig: string,
): Record<string, unknown> | null {
  let docs: unknown[];
  try {
    docs = yaml.loadAll(rawConfig, null, boundedLoadOptions());
  } catch (e) {
    if (e instanceof StructuredConfigShapeError) throw e; // over a limit
    return null;
  }
  const objectDocs = docs.filter(
    (d): d is Record<string, unknown> =>
      d !== null && typeof d === "object" && !Array.isArray(d),
  );
  if (objectDocs.length === 0) return null;

  const merged: Record<string, unknown> = {};
  for (const doc of objectDocs) {
    // Before the comparison below writes values out, and before a key of this
    // document is assigned to the merged object.
    assertConfigWithinLimits(doc);
    for (const [key, value] of Object.entries(doc)) {
      if (
        Object.hasOwn(merged, key) &&
        JSON.stringify(merged[key]) !== JSON.stringify(value)
      ) {
        // Conflict — caller must resolve. Don't silently override.
        return null;
      }
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Parse a raw config string as YAML or JSON, with a best-effort recovery pass.
 * Tries a strict parse first; if that fails, retries once on a
 * `sanitizePseudoYaml`-cleaned copy (TypeScript-in-YAML specs). If the cleaned
 * copy does not parse either — or is the same — the strict error is surfaced.
 *
 * Refuses, with a {@link StructuredConfigShapeError}, a config that is over a
 * limit (see ./limits) or holds an entry the pipeline cannot read (see
 * ./shape). The length is checked once, on the author's text: the recovery
 * pass adds quotes, which must not push an accepted config over the limit.
 */
export function parseStructuredConfig(rawConfig: string): StructuredConfig {
  assertConfigLength(rawConfig);
  try {
    return parseStructuredConfigStrict(rawConfig);
  } catch (strictError) {
    const sanitized = sanitizePseudoYaml(rawConfig);
    if (sanitized !== rawConfig) {
      try {
        return parseStructuredConfigStrict(sanitized);
      } catch (recoveredError) {
        // The recovered text parses and is refused for what it says: that is
        // the reason to report. Otherwise surface the original error.
        if (
          recoveredError instanceof StructuredConfigShapeError &&
          !(strictError instanceof StructuredConfigShapeError)
        ) {
          throw recoveredError;
        }
      }
    }
    throw strictError;
  }
}

/**
 * Parse a raw config string as YAML or JSON.
 * Attempts JSON first (fastest path for .json files).
 * Falls back to single-document YAML, then to multi-document YAML
 * (visual `---` separators between disjoint top-level sections).
 * Throws a descriptive error if no parse succeeds.
 */
function parseStructuredConfigStrict(rawConfig: string): StructuredConfig {
  const trimmed = rawConfig.trimStart();

  // Every parse path funnels through here: the Hexagen manifest dialect
  // (`contexts:` + top-level `ports:`/`adapters:`) maps onto the canonical
  // shape BEFORE the shape check, so real manifests stay on the deterministic
  // path instead of detouring through the lossy LLM conversion. A canonical
  // config passes through mapManifestDialect unchanged.
  const finalize = (parsed: unknown): StructuredConfig => {
    // First: every later step may read, copy or print any part of the value.
    assertConfigWithinLimits(parsed);
    const mapped = mapManifestDialect(parsed) as StructuredConfig;
    validateStructuredConfigShape(mapped);
    const config = normalizeDialect(mapped);
    // After normalising: entries without a name are dropped and never run.
    assertContextCount(config.bounded_contexts.length);
    validateStructuredConfigEntries(config);
    if (config.use_cases !== undefined) config.use_cases = readUseCases(config);
    return config;
  };

  // JSON fast path
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return finalize(JSON.parse(rawConfig));
    } catch (e) {
      if (e instanceof StructuredConfigShapeError) throw e;
      // JSON parse failed — fall through to YAML
    }
  }

  // Single-document YAML path (covers .yaml, .yml, and malformed JSON)
  let singleDocError: unknown = null;
  try {
    return finalize(yaml.load(rawConfig, boundedLoadOptions()));
  } catch (e) {
    if (e instanceof StructuredConfigShapeError) {
      // Single-doc parse succeeded but shape was wrong — could still be
      // multi-doc YAML where the first doc lacks bounded_contexts. Try merge.
      singleDocError = e;
    } else if (
      e instanceof Error &&
      e.message.includes("expected a single document")
    ) {
      // js-yaml refuses multi-doc input via load(); fall through to loadAll.
      singleDocError = e;
    } else {
      throw new Error(
        `Failed to parse structured config as YAML or JSON. ` +
          `Ensure the file is valid YAML or JSON with a "bounded_contexts" array. ` +
          `Parser error: ${String(e)}`,
      );
    }
  }

  // Multi-document YAML path. Handles authoring styles that use `---` as
  // a visual separator between top-level sections (apps, bounded_contexts,
  // use_cases, etc.).
  const merged = tryMergeMultiDocYaml(rawConfig);
  if (merged) {
    return finalize(merged);
  }

  // Multi-doc fallback didn't apply — surface the single-doc error.
  if (singleDocError instanceof StructuredConfigShapeError) {
    throw singleDocError;
  }
  throw new Error(
    `Failed to parse structured config as YAML or JSON. ` +
      `Ensure the file is valid YAML or JSON with a "bounded_contexts" array. ` +
      `Parser error: ${String(singleDocError)}`,
  );
}
