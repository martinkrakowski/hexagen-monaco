// packages/ontology/src/core/OntologyPreview.ts
//
// Environment-agnostic preview core: normalises a validated ontology AST to
// its canonical byte-stable form, runs deterministic target emitters, and
// returns the editor-ready preview data plus every emitted file. ZERO Node,
// filesystem, or network imports — portable to a browser, a worker, or a
// Node process (layer rule: core/ is pure).

import {
  type OntologyDocument,
  type Result,
  type Validated,
  OntologyCodecError,
  err,
  ok,
} from "./OntologyAst.js";
import {
  compareCodePoint,
  normalizeOntologyAst,
  serializeOntologyAst,
} from "./OntologyCodec.js";

/** One file produced by the preview pipeline. Paths are relative and POSIX. */
export interface EmittedFile {
  readonly path: string;
  readonly content: string;
  readonly language:
    | "json"
    | "typescript"
    | "sql"
    | "markdown"
    | "yaml"
    | "text";
}

/**
 * A deterministic target emitter plugged into the preview pipeline. Emitters
 * receive the validated AST (never raw untrusted input) and return a typed
 * Result so a refusal propagates without throwing across the boundary.
 */
export interface TargetEmitterPort {
  readonly id: string;
  emit(doc: Validated<OntologyDocument>): Result<readonly EmittedFile[]>;
}

/** Counts and code-point-sorted names for the preview summary panel. */
export interface OntologyPreviewSummary {
  readonly entityCount: number;
  readonly linkCount: number;
  readonly kineticActionCount: number;
  readonly roleCount: number;
  readonly entityNames: readonly string[];
  readonly linkNames: readonly string[];
  readonly kineticActionNames: readonly string[];
  readonly roleNames: readonly string[];
}

/** Editor-ready preview data: canonical JSON, summary, and emitted files. */
export interface OntologyPreview {
  readonly document: Validated<OntologyDocument>;
  readonly canonicalJson: string;
  readonly summary: OntologyPreviewSummary;
  readonly files: readonly EmittedFile[];
}

/** Path of the always-present deterministic canonical file. */
export const CANONICAL_PREVIEW_PATH = "ontology.canonical.json";

function codePointSort(values: readonly string[]): string[] {
  return [...values].sort(compareCodePoint);
}

/**
 * Convert an arbitrary thrown value to a string WITHOUT ever throwing.
 * `String(cause)` invokes user-defined `Symbol.toPrimitive` / `toString`
 * hooks, so a hostile cause can itself raise. `Object.prototype.toString`
 * is a plain internal operation that cannot throw for any value.
 */
function describeCause(cause: unknown): string {
  try {
    return String(cause);
  } catch {
    return Object.prototype.toString.call(cause);
  }
}

function buildSummary(ast: OntologyDocument): OntologyPreviewSummary {
  return {
    entityCount: ast.entities.length,
    linkCount: ast.links.length,
    kineticActionCount: ast.kinetic_actions.length,
    roleCount: Object.keys(ast.access.roles).length,
    entityNames: codePointSort(ast.entities.map((entity) => entity.name)),
    linkNames: codePointSort(ast.links.map((link) => link.name)),
    kineticActionNames: codePointSort(
      ast.kinetic_actions.map((action) => action.name),
    ),
    roleNames: codePointSort(Object.keys(ast.access.roles)),
  };
}

/**
 * Build the editor-ready preview for a VALIDATED AST. The AST is normalised
 * via `normalizeOntologyAst` and serialised via `serializeOntologyAst`, so
 * the canonical file (`ontology.canonical.json`) is byte-stable for equal
 * ASTs. Every provided emitter runs in order; the first `err(...)` result is
 * propagated without throwing. The returned `files` list is sorted by `path`
 * with `compareCodePoint` so the output order is byte-stable and independent
 * of emitter order. Never throws; returns a typed Result.
 */
export function buildOntologyPreview(
  doc: Validated<OntologyDocument>,
  emitters: readonly TargetEmitterPort[] = [],
): Result<OntologyPreview> {
  let normalized: Validated<OntologyDocument>;
  let canonicalJson: string;
  try {
    normalized = normalizeOntologyAst(doc);
    canonicalJson = serializeOntologyAst(normalized);
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        `preview normalization refused the AST: ${describeCause(cause)}`,
      ),
    );
  }
  const summary = buildSummary(normalized.value);
  const files: EmittedFile[] = [
    {
      path: CANONICAL_PREVIEW_PATH,
      content: canonicalJson,
      language: "json",
    },
  ];
  for (const emitter of emitters) {
    let emitted: Result<readonly EmittedFile[]>;
    try {
      emitted = emitter.emit(normalized);
    } catch (cause) {
      // An emitter defect must not break the "never throws" contract: it is
      // surfaced as the same typed refusal a failing emitter would return.
      return err(
        new OntologyCodecError(
          "UNSUPPORTED_TYPE",
          emitter.id,
          `emitter ${emitter.id} threw: ${describeCause(cause)}`,
        ),
      );
    }
    if (!emitted.success) return err(emitted.error);
    for (const file of emitted.value) files.push(file);
  }
  // Sort by path, then by content, then by language: emitters may return
  // duplicate paths, so a path-only sort is not a total order and reordering
  // emitters could change the byte-stable output. The tie-breakers make the
  // comparison total and independent of emitter order.
  files.sort(
    (a, b) =>
      compareCodePoint(a.path, b.path) ||
      compareCodePoint(a.content, b.content) ||
      compareCodePoint(a.language, b.language),
  );
  return ok({ document: normalized, canonicalJson, summary, files });
}
