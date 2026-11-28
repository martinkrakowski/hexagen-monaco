// packages/ontology/src/adapters/browser/index.ts
//
// Browser preview adapter: decodes UNTRUSTED ontology source text through
// the core boundary codec (`decodeOntologySource`) and feeds the validated
// AST to the preview core. Imports ONLY from `core/` — never `node:*` and
// never the Node adapter (`../node/index.js` imports `node:util`).

import type { IsProxyDetector, Result } from "../../core/OntologyAst.js";
import { decodeOntologySource } from "../../core/OntologyCodec.js";
import type {
  EmittedFile,
  OntologyPreview,
} from "../../core/OntologyPreview.js";
import { buildOntologyPreview } from "../../core/OntologyPreview.js";

/**
 * Options for the browser preview adapter. `parse` is injected (e.g.
 * `JSON.parse` or a caller-supplied YAML parser) — no parser ships inside
 * the package. Passing raw source text through `decodeOntologySource` is
 * SAFE even with `isProxy: () => false`: the codec parses fresh text from a
 * string and never accepts arbitrary pre-built objects.
 */
export interface BrowserOntologyPreviewOptions {
  readonly parse: (text: string) => unknown;
  readonly knownBoundedContexts: ReadonlySet<string>;
  readonly isProxy?: IsProxyDetector;
}

/** Read-only editor file descriptor ready for the Monaco workspace projection. */
export interface EditorPreviewFile {
  readonly path: string;
  readonly content: string;
  readonly language: EmittedFile["language"];
  readonly readOnly: true;
}

/**
 * Decode untrusted ontology source text and build the editor-ready preview.
 * Never throws; returns a typed Result (typed refusal for hostile, invalid,
 * oversized, or semantically unreachable input).
 */
export function previewOntologySource(
  source: string,
  options: BrowserOntologyPreviewOptions,
): Result<OntologyPreview> {
  const decoded = decodeOntologySource(source, {
    parse: options.parse,
    knownBoundedContexts: options.knownBoundedContexts,
    isProxy: options.isProxy ?? (() => false),
  });
  if (!decoded.success) return decoded;
  return buildOntologyPreview(decoded.value);
}

/**
 * Project a preview onto read-only editor file descriptors (Monaco editor /
 * workspace projection). The descriptors and the array are frozen, so the
 * editor contents cannot be mutated through them.
 */
export function toEditorPreviewFiles(
  preview: OntologyPreview,
): readonly EditorPreviewFile[] {
  return Object.freeze(
    preview.files.map((file) =>
      Object.freeze({
        path: file.path,
        content: file.content,
        language: file.language,
        readOnly: true,
      }),
    ),
  );
}
