import yaml from "js-yaml";
// Import from the dedicated lightweight subpaths (not the package barrel) so this
// client-reachable util doesn't pull the staged-generation pipeline into the
// browser bundle.
import { sanitizePseudoYaml } from "@hexagen/agentic-interaction/sanitize-pseudo-yaml";
import { isManifestDialect } from "@hexagen/agentic-interaction/manifest-dialect";
import {
  assertConfigWithinLimits,
  boundedLoadOptions,
} from "@hexagen/agentic-interaction/structured-config-limits";

export type InputMode = "description" | "structured-config" | "semi-structured";

export function detectInputMode(content: string): InputMode {
  if (!content.trim()) return "description";

  try {
    let parsed =
      maybeParseJson(content) ??
      parseLeanYaml(content) ??
      mergeYamlDocs(content);
    if (!parsed) {
      // Recovery: "pseudo-YAML" specs (TypeScript method signatures, quoted
      // union types) fail a strict parse. Quote those scalars and retry so a
      // well-structured spec still routes to the deterministic structured-config
      // path instead of the lossy LLM conversion fallback.
      const sanitized = sanitizePseudoYaml(content);
      if (sanitized !== content) {
        parsed = parseLeanYaml(sanitized) ?? mergeYamlDocs(sanitized);
      }
    }
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const hasContexts =
        Array.isArray(obj.bounded_contexts) &&
        (obj.bounded_contexts as unknown[]).length > 0;

      // The Hexagen manifest dialect (`contexts:` + top-level ports/adapters)
      // maps deterministically server-side (mapManifestDialect in
      // parseStructuredConfig) — the shared predicate keeps this routing and
      // that mapping in lockstep, so such files skip the LLM conversion.
      if (hasContexts || isManifestDialect(obj)) return "structured-config";
    }
  } catch (error) {
    // Over a limit: the review step sends it to the server, which answers with
    // the reason. It never goes to the model conversion.
    if (isOverLimit(error)) return "structured-config";
    // Anything else falls through
  }

  const hints = [
    // Prose / heading-style hints
    /\bbounded[_\s-]?contexts?/i,
    /\baggregates?/i,
    /\bvalue[_\s-]?objects?/i,
    /\buse[_\s-]?cases?/i,
    /\bdomain[_\s-]?events?/i,
    /\bcontext[_\s-]?mappings?/i,
    /\bentities\b/i,
    // YAML-structural hints — catch partial / loosely-typed YAML
    /^---\s*$/m, // multi-document separator
    /^\s*-\s+name:/m, // list of named entries
    /^\s*apps?:/m, // top-level apps section
  ];

  let hintCount = 0;
  for (const hint of hints) {
    if (hint.test(content)) {
      hintCount++;
      if (hintCount >= 2) return "semi-structured";
    }
  }

  return "description";
}

/**
 * True for the error `boundedLoadOptions` and `assertConfigWithinLimits` throw.
 * Told by name: the limits subpath does not export the class.
 */
function isOverLimit(error: unknown): boolean {
  return error instanceof Error && error.name === "StructuredConfigShapeError";
}

function maybeParseJson(content: string): unknown | null {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  assertConfigWithinLimits(parsed);
  return parsed;
}

function parseLeanYaml(content: string): Record<string, unknown> | null {
  try {
    const parsed = yaml.load(content, boundedLoadOptions()) as Record<
      string,
      unknown
    > | null;
    assertConfigWithinLimits(parsed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch (error) {
    if (isOverLimit(error)) throw error;
    return null;
  }
}

/**
 * Parse multi-document YAML (visual `---` separators) and merge the
 * resulting documents. Returns null if any doc is not an object, if two
 * docs declare the same top-level key with conflicting values, or if the text
 * is over a config limit.
 *
 * Exported so the import page parses uploads with the *same* strict semantics
 * used here for input-mode detection — no silent last-wins overwrites that could
 * make the two paths disagree about the same file.
 */
export function parseMultiDocYaml(
  content: string,
): Record<string, unknown> | null {
  try {
    return mergeYamlDocs(content);
  } catch (error) {
    if (isOverLimit(error)) return null;
    throw error;
  }
}

/** `parseMultiDocYaml`, but text over a limit throws. */
function mergeYamlDocs(content: string): Record<string, unknown> | null {
  let docs: unknown[];
  try {
    docs = yaml.loadAll(content, null, boundedLoadOptions());
  } catch (error) {
    if (isOverLimit(error)) throw error;
    return null;
  }
  const objectDocs = docs.filter(
    (d): d is Record<string, unknown> =>
      d !== null && typeof d === "object" && !Array.isArray(d),
  );
  if (objectDocs.length === 0) return null;

  const merged: Record<string, unknown> = {};
  for (const doc of objectDocs) {
    // Before the comparison below writes values out.
    assertConfigWithinLimits(doc);
    for (const [key, value] of Object.entries(doc)) {
      if (
        Object.hasOwn(merged, key) &&
        JSON.stringify(merged[key]) !== JSON.stringify(value)
      ) {
        return null;
      }
      merged[key] = value;
    }
  }
  // Each document can be within the limits while all of them together are not.
  assertConfigWithinLimits(merged);
  return merged;
}
