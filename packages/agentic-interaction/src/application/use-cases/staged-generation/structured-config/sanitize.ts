import { normalizeContextName } from "../../../../domain/index";
import {
  isBannedContextName,
  bannedTokensInContextName,
  sanitizeContextName,
} from "../../../../domain/prompts/architecture-contract";
import type { StructuredConfig } from "./types";

/** First line of an error, truncated — surfaces a previously-swallowed reason. */
export function summarizeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.split("\n")[0].slice(0, 160);
}

/**
 * Coerce one port/adapter entry to its NAME. A manifest carries these as bare
 * name STRINGS, but a repair model often "helpfully" emits a typed object
 * (`{ name, type }`) because the findings talk about port types — that used to
 * throw `name.toLowerCase is not a function` deep in the rebuild and was swallowed
 * as "not a valid manifest". Salvage the name from either shape; return null for a
 * genuinely un-nameable entry so the caller can DISCARD it (and report it) instead
 * of crashing or silently keeping garbage. (Stage-7 robustness.)
 */
export function coercePortName(entry: unknown): string | null {
  if (typeof entry === "string") return entry.trim() || null;
  if (entry && typeof entry === "object") {
    const name = (entry as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return null;
}

/**
 * Coerce a ports/adapters list SLOT to an array. A manifest carries these as YAML
 * lists, but a repair model may emit a single item as a scalar (`out: FooPort`)
 * or, less recoverably, an object. Salvage a scalar as a one-element list;
 * anything else (object, number) yields [] — and is reported by
 * collectMalformedManifestEntries, never silently dropped. Without this the bare
 * `.map` / `for…of` over the slot would throw and discard the whole repair (PR #346).
 */
export function toEntryArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) return [value];
  return [];
}

/**
 * Port/adapter entries a repair model emitted that aren't a usable bare name —
 * collected so the orchestrator can REPORT them. A silently-dropped port the
 * model was trying to add would make an applied repair quietly incomplete, which
 * is harder to notice than an outright failure (PR #344 review follow-up).
 */
export function collectMalformedManifestEntries(
  manifest: StructuredConfig,
): Array<{ context: string; kind: string; raw: unknown }> {
  const malformed: Array<{ context: string; kind: string; raw: unknown }> = [];
  const scan = (ctx: string, kind: string, value: unknown) => {
    // A present-but-wrong-shape slot (an object/number, not a list or a scalar
    // name) can't be salvaged — report the slot itself rather than throw on
    // `for…of` over a non-iterable.
    if (
      value != null &&
      !Array.isArray(value) &&
      !(typeof value === "string" && value.trim().length > 0)
    ) {
      malformed.push({ context: ctx, kind, raw: value });
      return;
    }
    for (const entry of toEntryArray(value)) {
      if (coercePortName(entry) === null)
        malformed.push({ context: ctx, kind, raw: entry });
    }
  };
  for (const ctx of manifest.bounded_contexts) {
    scan(ctx.name, "in-port", ctx.layers?.application?.ports?.in);
    scan(ctx.name, "out-port", ctx.layers?.application?.ports?.out);
    scan(ctx.name, "adapter", ctx.layers?.infrastructure?.adapters);
  }
  return malformed;
}

/**
 * Deterministically resolve R01 (a banned technology token in a context name) at
 * the SOURCE: rename each offending context to a token-free name and rewrite every
 * reference (context_mappings upstream/downstream + use_cases keys). `depends_on`
 * is derived from the mappings during Stage-5 assembly, so it inherits the clean
 * name. A name that can't be salvaged (every token banned, e.g. `api-gateway`) is
 * left untouched for the user as an R01 advisory. Mutates `config` in place and
 * returns the renames — reported as an adjustment, never silent (mirrors R12/R03).
 */
export function sanitizeBannedContextNames(config: StructuredConfig): {
  renamed: Array<{ from: string; to: string; tokens: string[] }>;
} {
  const taken = new Set(
    config.bounded_contexts.map((c) => c.name).filter(Boolean),
  );
  const rename = new Map<string, string>();
  const renamed: Array<{ from: string; to: string; tokens: string[] }> = [];
  for (const ctx of config.bounded_contexts) {
    if (!ctx.name || !isBannedContextName(ctx.name)) continue;
    const base = sanitizeContextName(ctx.name);
    if (!base) continue; // unsalvageable → leave as an R01 advisory
    taken.delete(ctx.name);
    let candidate = base;
    for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`;
    taken.add(candidate);
    rename.set(ctx.name, candidate);
    renamed.push({
      from: ctx.name,
      to: candidate,
      tokens: bannedTokensInContextName(ctx.name),
    });
    ctx.name = candidate;
  }
  if (rename.size === 0) return { renamed };

  // Rewrite references by NORMALIZED identity (casing/alias-tolerant, matching the
  // rest of the pipeline's `normalizeContextName` lookups) — an exact-string match
  // would orphan a mapping/use_case that points at the context via a casing or
  // alias variant of the old name (e.g. `PaymentGateway` for `payment-gateway`).
  const renameNorm = new Map(
    [...rename].map(([from, to]) => [normalizeContextName(from), to]),
  );
  const remap = (ref: string): string | undefined =>
    renameNorm.get(normalizeContextName(ref));

  for (const m of config.context_mappings ?? []) {
    if (m.upstream) m.upstream = remap(m.upstream) ?? m.upstream;
    if (m.downstream) m.downstream = remap(m.downstream) ?? m.downstream;
  }
  if (config.use_cases) {
    for (const [key, value] of Object.entries(config.use_cases)) {
      const to = remap(key);
      if (to && to !== key) {
        config.use_cases[to] = value;
        delete config.use_cases[key];
      }
    }
  }
  return { renamed };
}
