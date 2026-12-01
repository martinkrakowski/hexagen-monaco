/**
 * The TypeScript adapter for `ImportEdgeExtractorPort`: it delegates to the
 * existing lexical import pass (`./pass.ts`) unchanged, so the port
 * introduction does not alter `hexagen observe` behaviour for JS/TS files.
 */

import {
  READ_EXTENSIONS,
  runImportPass,
  type EdgeRow,
  type UnresolvedRow,
} from "./pass.js";
import {
  validatePlainOptions,
  type ExtractorCoverageStatus,
  type ImportEdgeExtractorInput,
  type ImportEdgeExtractorPort,
  type ImportEdgeExtractorResult,
} from "./port.js";

/**
 * Per-extension coverage over the walked files: an extension is "covered"
 * only when every walked file of that extension was read; skipped files
 * (unreadable or over `maxFileBytes`, reported as `not-scanned` unresolved
 * rows by the pass) make it "partial" or "none".
 */
function coverageOf(
  files: readonly string[],
  unresolved: readonly UnresolvedRow[],
): Record<string, ExtractorCoverageStatus> {
  const walkedByExt = new Map<string, { total: number; skipped: number }>();
  for (const file of files) {
    if (typeof file !== "string") continue;
    const dot = file.lastIndexOf(".");
    const ext = dot >= 0 ? file.slice(dot + 1).toLowerCase() : "";
    if (!READ_EXTENSIONS.has(ext)) continue;
    const tally = walkedByExt.get(ext) ?? { total: 0, skipped: 0 };
    tally.total += 1;
    walkedByExt.set(ext, tally);
  }
  if (walkedByExt.size === 0) return {};
  const skippedByExt = new Map<string, number>();
  for (const row of unresolved) {
    if (row.reason !== "not-scanned") continue;
    const dot = row.from.lastIndexOf(".");
    const ext = dot >= 0 ? row.from.slice(dot + 1).toLowerCase() : "";
    if (!walkedByExt.has(ext)) continue;
    skippedByExt.set(ext, (skippedByExt.get(ext) ?? 0) + 1);
  }
  const covered = new Set<string>();
  const coverage: Record<string, ExtractorCoverageStatus> = {};
  for (const [ext, tally] of walkedByExt) {
    const skipped = skippedByExt.get(ext) ?? 0;
    if (skipped === 0) {
      covered.add(ext);
      coverage[ext] = "covered";
    } else if (skipped < tally.total) {
      coverage[ext] = "partial";
    } else {
      coverage[ext] = "none";
    }
  }
  return coverage;
}

export function createTsImportExtractor(
  options?: Record<string, never>,
): ImportEdgeExtractorPort {
  if (options !== undefined) {
    const checked = validatePlainOptions(options, "ts-import-extractor");
    if (!checked.ok) {
      const refusal = checked;
      return {
        id: "ts-import",
        readExtensions: READ_EXTENSIONS,
        async extract(): Promise<ImportEdgeExtractorResult> {
          return refusal;
        },
      };
    }
  }
  return {
    id: "ts-import",
    readExtensions: READ_EXTENSIONS,
    async extract(
      input: ImportEdgeExtractorInput,
    ): Promise<ImportEdgeExtractorResult> {
      const pass = await runImportPass({
        root: input.root,
        files: input.files,
        packages: input.packages,
        maxFiles: input.maxFiles,
        maxBytes: input.maxBytes,
        maxMs: input.maxMs,
        now: input.now,
        start: input.start,
        notes: input.notes,
        ...(input.maxFileBytes !== undefined
          ? { maxFileBytes: input.maxFileBytes }
          : {}),
      });
      if (pass.collected) {
        const edges: EdgeRow[] = pass.edges;
        const unresolved: UnresolvedRow[] = pass.unresolved;
        const coverage = coverageOf(input.files, unresolved);
        // `readExtensions` stays strictly limited to "covered" extensions: a
        // partially read extension must keep its unread status downstream.
        const readExtensions = new Set<string>();
        for (const [ext, status] of Object.entries(coverage)) {
          if (status === "covered") readExtensions.add(ext);
        }
        return {
          collected: true,
          readExtensions,
          coverage,
          edges,
          unresolved,
        };
      }
      return {
        collected: false,
        code: "BOUNDS_EXCEEDED",
        path: "ts-import-pass",
        reason: pass.reason,
      };
    },
  };
}
