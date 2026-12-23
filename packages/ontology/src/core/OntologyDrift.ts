// packages/ontology/src/core/OntologyDrift.ts
//
// HXO7: pure drift comparator between what a set of target emitters WOULD
// emit for a validated ontology AST and what is actually on disk. ZERO
// `node:*`, filesystem, or network imports — this file is safe for browser /
// Next.js bundles via the `@hexagen/ontology/core` subpath export. Disk
// access is injected through the `OntologyFileReader` port so every failure
// path can fail closed with a typed `OntologyCodecError`.

import {
  err,
  ok,
  OntologyCodecError,
  type OntologyDocument,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import { emitOntologyFiles } from "./OntologyEmission.js";
import type { TargetEmitterPort } from "./TargetEmitterPort.js";

/** Kind of divergence between emitted expectations and on-disk reality. */
export type OntologyDriftKind = "missing" | "modified";

/** One divergent emitted file: what was expected versus what is on disk. */
export interface OntologyDriftEntry {
  readonly path: string;
  readonly kind: OntologyDriftKind;
  readonly expectedBytes: number;
  readonly actualBytes: number | null;
}

/** Outcome of a full drift check across every emitted file. */
export interface OntologyDriftReport {
  readonly status: "converged" | "drift";
  readonly checkedPaths: readonly string[];
  readonly entries: readonly OntologyDriftEntry[];
}

/**
 * What the infrastructure layer reports about one on-disk file. `exists:
 * false` MUST only be produced for a genuine ENOENT — an unreadable file is
 * a typed refusal, never a silent "missing".
 */
export type OntologyDiskFileRead =
  | { readonly exists: true; readonly content: string }
  | { readonly exists: false };

/**
 * Reader port injected by the infrastructure layer. May return the read
 * directly or wrap it in a `Result`; may also throw, in which case the
 * comparator fails closed.
 */
export type OntologyFileReader = (
  relativePath: string,
) => OntologyDiskFileRead | Result<OntologyDiskFileRead, OntologyCodecError>;

/** UTF-8 byte length of a string, computed without materializing bytes. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3; // Lone high surrogate encodes as replacement char.
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Compare the emitters' output for a validated ontology document against the
 * on-disk files reported by the injected reader. Never throws and never
 * reports `"converged"` on an error — every failure path below returns a
 * typed `err(OntologyCodecError)`:
 *
 * - empty `emitters` → `MALFORMED_ONTOLOGY` (a vacuous check can never
 *   report converged),
 * - hostile / malformed / oversized `doc` in `normalizeOntologyAst` → the
 *   codec's typed refusal,
 * - emitter `err(...)` → propagated unchanged; a thrown emitter error is
 *   wrapped as `UNSUPPORTED_TYPE`,
 * - unsafe or duplicate `EmittedFile.path` → `INVALID_IDENTIFIER` /
 *   `DUPLICATE_NAME`,
 * - a reader that throws or returns `err(...)` → `HOSTILE_INPUT` (or the
 *   propagated `err`) — an unreadable file is never treated as missing.
 *
 * Only genuine `exists: false` reads produce `"missing"` entries, and only
 * byte-level content inequality produces `"modified"` entries.
 */
export function checkOntologyDrift(
  doc: Validated<OntologyDocument>,
  emitters: readonly TargetEmitterPort[],
  readFile: OntologyFileReader,
): Result<OntologyDriftReport, OntologyCodecError> {
  const emission = emitOntologyFiles(doc, emitters);
  if (!emission.success) return emission;
  const emitted = emission.value;

  const entries: OntologyDriftEntry[] = [];
  for (const file of emitted) {
    const expectedBytes = utf8ByteLength(file.content);
    let read:
      | OntologyDiskFileRead
      | Result<OntologyDiskFileRead, OntologyCodecError>;
    try {
      read = readFile(file.path);
    } catch (cause) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          file.path,
          `the injected reader threw for ${JSON.stringify(file.path)}: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
      );
    }
    if (read && typeof read === "object" && "success" in read) {
      if (!read.success) return err(read.error);
      read = read.value;
    }
    const disk = read as OntologyDiskFileRead;
    if (!disk || typeof disk !== "object" || typeof disk.exists !== "boolean") {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          file.path,
          `the injected reader returned a malformed read for ${JSON.stringify(file.path)}`,
        ),
      );
    }
    if (!disk.exists) {
      entries.push(
        Object.freeze({
          path: file.path,
          kind: "missing" as const,
          expectedBytes,
          actualBytes: null,
        }),
      );
      continue;
    }
    if (disk.content !== file.content) {
      entries.push(
        Object.freeze({
          path: file.path,
          kind: "modified" as const,
          expectedBytes,
          actualBytes: utf8ByteLength(disk.content),
        }),
      );
    }
  }

  return ok(
    Object.freeze({
      status:
        entries.length === 0 ? ("converged" as const) : ("drift" as const),
      checkedPaths: Object.freeze(emitted.map((file) => file.path)),
      entries: Object.freeze(entries),
    }),
  );
}
