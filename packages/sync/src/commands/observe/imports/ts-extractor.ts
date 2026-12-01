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
  type ImportEdgeExtractorInput,
  type ImportEdgeExtractorPort,
  type ImportEdgeExtractorResult,
} from "./port.js";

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
        return {
          collected: true,
          readExtensions: READ_EXTENSIONS,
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
