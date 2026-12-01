/**
 * The Python SCIP adapter for `ImportEdgeExtractorPort`: a local, offline,
 * bounded reader of a `scip-python` protobuf index. It reads exactly one file
 * (the `--scip-index` path) under the repository root, never follows a symlink
 * in any path component, and converts every failure into a typed refusal.
 */

import path from "node:path";
import { safeReadBytesNoFollow } from "./safe-read.js";
import {
  MAX_SCIP_BYTES,
  MAX_SCIP_MS,
  decodeScipIndex,
  extractScipPythonEdges,
} from "./scip-wire.js";
import {
  readOwnProperty,
  validatePlainOptions,
  type ExtractorCoverageStatus,
  type ExtractorRefusal,
  type ImportEdgeExtractorInput,
  type ImportEdgeExtractorPort,
  type ImportEdgeExtractorResult,
} from "./port.js";

export const PYTHON_EXTENSIONS: ReadonlySet<string> = new Set(["py", "pyi"]);

const refusal = (
  code: ExtractorRefusal["code"],
  reason: string,
): ExtractorRefusal => ({
  collected: false,
  code,
  path: "scip-python-extractor",
  reason,
});

/** A port whose every `extract` returns the given refusal. */
const refusingPort = (captured: ExtractorRefusal): ImportEdgeExtractorPort => ({
  id: "scip-python",
  readExtensions: PYTHON_EXTENSIONS,
  async extract(): Promise<ImportEdgeExtractorResult> {
    return captured;
  },
});

export function createScipPythonExtractor(options: {
  scipIndexPath: string;
  maxScipBytes?: number;
  maxScipMs?: number;
}): ImportEdgeExtractorPort {
  const checked = validatePlainOptions(options, "scip-python-extractor");
  if (!checked.ok) {
    return {
      id: "scip-python",
      readExtensions: PYTHON_EXTENSIONS,
      async extract(): Promise<ImportEdgeExtractorResult> {
        return checked;
      },
    };
  }
  const record = checked.value;
  const pathRead = readOwnProperty(
    record,
    "scipIndexPath",
    "scip-python-extractor",
  );
  if (!pathRead.ok) return refusingPort(pathRead);
  if (typeof pathRead.value !== "string" || pathRead.value === "") {
    return refusingPort(
      refusal("HOSTILE_INPUT", "scipIndexPath must be a non-empty string"),
    );
  }
  if ((pathRead.value as string).includes("\u0000")) {
    return refusingPort(
      refusal("HOSTILE_INPUT", "scipIndexPath contains a NUL byte"),
    );
  }
  // Every consumed option is read through `readOwnProperty`: an accessor or
  // a throwing getter must take the typed refusal path, never throw.
  const bytesRead = readOwnProperty(
    record,
    "maxScipBytes",
    "scip-python-extractor",
  );
  if (!bytesRead.ok) return refusingPort(bytesRead);
  // The caller-supplied byte limit is clamped to the fixed 16 MiB maximum
  // *here*, before any read: `safeReadBytesNoFollow` sizes its allocation
  // against this limit, so `Infinity` or an oversized setting must never
  // reach it. Lower (finite, positive) limits stay honoured for tests.
  const maxScipBytes =
    typeof bytesRead.value === "number" &&
    Number.isFinite(bytesRead.value) &&
    bytesRead.value > 0
      ? Math.min(bytesRead.value, MAX_SCIP_BYTES)
      : MAX_SCIP_BYTES;
  const msRead = readOwnProperty(record, "maxScipMs", "scip-python-extractor");
  if (!msRead.ok) return refusingPort(msRead);
  const maxScipMs =
    typeof msRead.value === "number" &&
    Number.isFinite(msRead.value) &&
    msRead.value > 0
      ? Math.min(msRead.value, MAX_SCIP_MS)
      : MAX_SCIP_MS;
  const scipIndexPath = pathRead.value as string;
  return {
    id: "scip-python",
    readExtensions: PYTHON_EXTENSIONS,
    async extract(
      input: ImportEdgeExtractorInput,
    ): Promise<ImportEdgeExtractorResult> {
      if (input.now() - input.start > maxScipMs) {
        return refusal(
          "BOUNDS_EXCEEDED",
          "time budget exhausted before reading",
        );
      }
      // The index path is resolved under the repository root and may not
      // escape it: an absolute path is used as given, a relative one is
      // anchored at the root.
      const absolute = path.isAbsolute(scipIndexPath)
        ? path.normalize(scipIndexPath)
        : path.resolve(input.root, scipIndexPath);
      const resolvedRoot = path.resolve(input.root);
      const relative = path
        .relative(resolvedRoot, absolute)
        .split(path.sep)
        .join("/");
      if (
        relative === "" ||
        relative.startsWith("..") ||
        path.isAbsolute(relative)
      ) {
        return refusal(
          "HOSTILE_INPUT",
          "scip index path is not inside the repository root",
        );
      }
      const read = await safeReadBytesNoFollow(
        resolvedRoot,
        relative,
        maxScipBytes,
      );
      if (!read.ok) {
        if (read.why === "too-large") {
          return refusal(
            "BOUNDS_EXCEEDED",
            `scip index larger than ${maxScipBytes} bytes`,
          );
        }
        // Unreadable (missing is not a thing here): refused, never treated as
        // an empty index.
        return refusal(
          "HOSTILE_INPUT",
          `scip index ${scipIndexPath} is not a readable regular file`,
        );
      }
      if (read.bytes.length === 0) {
        return refusal("MALFORMED_SCIP", "scip index file is empty");
      }
      const remainingMs = maxScipMs - (input.now() - input.start);
      if (remainingMs <= 0) {
        return refusal(
          "BOUNDS_EXCEEDED",
          "time budget exhausted before decoding",
        );
      }
      const decoded = decodeScipIndex(read.bytes, {
        maxMs: maxScipMs,
        now: input.now,
        start: input.start,
      });
      if (!decoded.ok) return decoded;
      // Only claim an extension was read when the index actually covers
      // every walked file of that extension. A partial index (for example
      // one with `.py` documents but no `.pyi` document) must preserve the
      // unread status of the uncovered files instead of making
      // `contract check` treat their missing edges as complete.
      const docPaths = new Set<string>();
      for (const doc of decoded.index.documents) {
        if (doc !== null && typeof doc === "object" && !Array.isArray(doc)) {
          const rel = (doc as { relativePath?: unknown }).relativePath;
          if (typeof rel === "string") docPaths.add(rel);
        }
      }
      // An extension is covered only when EVERY walked file of that
      // extension has a document in the index; a single missing file leaves
      // the whole extension unread.
      const walked = new Set<string>();
      const walkedByExt = new Map<string, { total: number; present: number }>();
      for (const file of input.files) {
        if (typeof file !== "string") continue;
        const dot = file.lastIndexOf(".");
        const ext = dot >= 0 ? file.slice(dot + 1).toLowerCase() : "";
        if (!PYTHON_EXTENSIONS.has(ext)) continue;
        const absolute = path.isAbsolute(file)
          ? path.resolve(file)
          : path.resolve(input.root, file);
        const relative = path
          .relative(path.resolve(input.root), absolute)
          .split(path.sep)
          .join("/");
        walked.add(relative);
        const tally = walkedByExt.get(ext) ?? { total: 0, present: 0 };
        tally.total += 1;
        if (docPaths.has(relative) || docPaths.has(file)) tally.present += 1;
        walkedByExt.set(ext, tally);
      }
      const covered = new Set<string>();
      const coverage: Record<string, ExtractorCoverageStatus> = {};
      for (const [ext, tally] of walkedByExt) {
        if (tally.total <= 0) continue;
        if (tally.present === tally.total) {
          covered.add(ext);
          coverage[ext] = "covered";
        } else if (tally.present > 0) {
          coverage[ext] = "partial";
        } else {
          coverage[ext] = "none";
        }
      }
      const extracted = extractScipPythonEdges(decoded.index, {
        now: input.now,
        start: input.start,
        maxMs: maxScipMs,
      });
      if (!extracted.collected) return extracted;
      // Observations are limited to the walked files: a full-repository or
      // stale index must not add rows for files outside the current slice.
      // `to` stays unfiltered so an in-slice file importing outside is kept.
      return {
        collected: true,
        readExtensions: covered,
        coverage,
        edges: extracted.edges.filter((edge) => walked.has(edge.from)),
        unresolved: extracted.unresolved.filter((row) => walked.has(row.from)),
      };
    },
  };
}
