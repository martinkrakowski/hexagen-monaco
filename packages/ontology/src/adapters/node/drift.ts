// packages/ontology/src/adapters/node/drift.ts
//
// HXO7: Node disk drift-check adapter. Reads the ontology source and every
// generated output from a local workspace and delegates the comparison to
// the pure core `checkOntologyDrift`. Threat model: this is a local
// developer/CI drift check operating on caller-supplied `ontologyPath` and
// `outDir`, not a kernel-sandboxed boundary against an active local attacker
// concurrently replacing parent directories. `node:fs` / `node:fs/promises`
// does not expose POSIX `openat(dirfd, segment, O_NOFOLLOW)`, so
// intermediate-directory checks cannot pin directory fds across traversal
// steps; however, `ontologyPath`, `outDir`, and each target file are opened
// directly with `O_NOFOLLOW` and read from the pinned descriptor, which
// eliminates TOCTOU races on the MAX_ONTOLOGY_SOURCE_BYTES size limit and on
// leaf-file replacement. Every failure path fails closed with a typed
// `OntologyCodecError` — the check never throws and never reports
// `"converged"` on an error.

import { constants } from "node:fs";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { open, realpath, stat as fsStat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import * as nodePath from "node:path";
import { types } from "node:util";
import {
  err,
  ok,
  OntologyCodecError,
  type OntologyDocument,
  type Result,
  type Validated,
} from "../../core/OntologyAst.js";
import {
  decodeOntologySource,
  MAX_ONTOLOGY_SOURCE_BYTES,
} from "../../core/OntologyCodec.js";
import {
  checkOntologyDrift,
  type OntologyDiskFileRead,
  type OntologyDriftReport,
  type OntologyFileReader,
} from "../../core/OntologyDrift.js";
import { emitOntologyFiles } from "../../core/OntologyEmission.js";
import type {
  EmittedFile,
  TargetEmitterPort,
} from "../../core/TargetEmitterPort.js";
import { createPostgresTargetEmitter } from "../../core/PostgresTargetEmitter.js";

/** Chunk size for bounded reads from a pinned descriptor. */
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Most bytes a generated file on disk may have to be compared: far above any
 * output of a source within MAX_ONTOLOGY_SOURCE_BYTES, and the same limit
 * `hexagen ontology generate` has for the files it replaces.
 */
const MAX_ONTOLOGY_OUTPUT_BYTES = 64 * 1024 * 1024;

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;
// Opening a FIFO with no writer would otherwise wait for one; the `isFile`
// check after the open then refuses it.
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

/** Typed refusal for a failed `open`, mapped from the errno code. */
function openError(
  cause: unknown,
  field: string,
  missingCode: "MALFORMED_ONTOLOGY" | "HOSTILE_INPUT",
): OntologyCodecError {
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") {
    return new OntologyCodecError(
      missingCode,
      field,
      `${field} does not exist on disk`,
    );
  }
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new OntologyCodecError(
    "HOSTILE_INPUT",
    field,
    `${field} could not be opened (refusing symlinks and unreadable paths): ${detail}`,
  );
}

/** Typed refusal for a generated file above MAX_ONTOLOGY_OUTPUT_BYTES. */
function outputTooLarge(field: string): Result<never, OntologyCodecError> {
  return err(
    new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      field,
      `on-disk target is larger than ${MAX_ONTOLOGY_OUTPUT_BYTES} bytes, the most this check reads`,
    ),
  );
}

function hostile(
  field: string,
  message: string,
): Result<never, OntologyCodecError> {
  return err(new OntologyCodecError("HOSTILE_INPUT", field, message));
}

/** Options for reading an ontology source from disk and emitting its files. */
export interface OntologyDiskEmitOptions {
  /** Path to the ontology source file on disk. */
  readonly ontologyPath: string;
  /** Bounded contexts the codec accepts in the source document. */
  readonly knownBoundedContexts: ReadonlySet<string>;
  /** Injected parser (defaults to `JSON.parse`). */
  readonly parse?: (text: string) => unknown;
  /** Target emitters (defaults to the PostgreSQL emitter). */
  readonly emitters?: readonly TargetEmitterPort[];
}

/** Options for the Node disk drift-check adapter. */
export interface OntologyDiskDriftOptions extends OntologyDiskEmitOptions {
  /** Directory holding the generated ontology outputs on disk. */
  readonly outDir: string;
}

/**
 * Pin and read `ontologyPath` through a single descriptor opened with
 * `O_NOFOLLOW` (symlinks refused atomically at open time), refusing
 * non-regular files and any source over MAX_ONTOLOGY_SOURCE_BYTES — both via
 * `fstat` and via the bounded chunked read itself, so a file that grows
 * after `fstat` still fails closed with BOUNDS_EXCEEDED.
 */
async function readOntologySourcePinned(
  ontologyPath: string,
): Promise<Result<string, OntologyCodecError>> {
  let handle: FileHandle;
  try {
    handle = await open(
      ontologyPath,
      constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
    );
  } catch (cause) {
    return err(openError(cause, "ontologyPath", "MALFORMED_ONTOLOGY"));
  }
  try {
    let st: Awaited<ReturnType<FileHandle["stat"]>>;
    try {
      st = await handle.stat();
    } catch (cause) {
      return err(openError(cause, "ontologyPath", "HOSTILE_INPUT"));
    }
    if (!st.isFile()) {
      return hostile(
        "ontologyPath",
        "ontologyPath is not a regular file (refusing directories, devices, and FIFOs)",
      );
    }
    if (st.size > MAX_ONTOLOGY_SOURCE_BYTES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          "ontologyPath",
          `ontology source is ${st.size} bytes, exceeding MAX_ONTOLOGY_SOURCE_BYTES (${MAX_ONTOLOGY_SOURCE_BYTES})`,
        ),
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let at = 0;
    for (;;) {
      const chunk = Buffer.alloc(
        Math.min(READ_CHUNK_BYTES, MAX_ONTOLOGY_SOURCE_BYTES + 1 - total),
      );
      let bytesRead: number;
      try {
        bytesRead = (await handle.read(chunk, 0, chunk.length, at)).bytesRead;
      } catch (cause) {
        return err(openError(cause, "ontologyPath", "HOSTILE_INPUT"));
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_ONTOLOGY_SOURCE_BYTES) {
        return err(
          new OntologyCodecError(
            "BOUNDS_EXCEEDED",
            "ontologyPath",
            `ontology source grew past MAX_ONTOLOGY_SOURCE_BYTES (${MAX_ONTOLOGY_SOURCE_BYTES}) during the bounded read`,
          ),
        );
      }
      chunks.push(chunk.subarray(0, bytesRead));
      at += bytesRead;
      // Probe one byte past the limit: a file that grows after `stat()` must
      // be detected here (total > MAX → BOUNDS_EXCEEDED above) rather than
      // having its first MAX bytes silently accepted as a valid source.
      // Probe one byte past the limit: a file that grows after `stat()` must
      // be detected here (total > MAX → BOUNDS_EXCEEDED above) rather than
      // having its first MAX bytes silently accepted as a valid source.
      if (total >= MAX_ONTOLOGY_SOURCE_BYTES + 1) break;
    }
    return ok(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await handle.close();
  }
}

/**
 * Segment-by-segment static symlink/containment guard plus a pinned-descriptor
 * open for one emitted path under `outDir`. Walks every intermediate
 * directory component with `lstat` (refusing symlinks and non-directories),
 * opens the final target with `O_NOFOLLOW`, verifies it is a regular file,
 * still inside `outDirReal`, and still the same `(dev, ino)` inode between
 * `open` and `realpath`, then reads its content from the pinned descriptor.
 * Synchronous because the core comparator's `OntologyFileReader` port is
 * synchronous — pinned sync fds give the same TOCTOU guarantees.
 */
function readTargetFilePinned(
  outDir: string,
  outDirReal: string,
  relativePath: string,
): Result<OntologyDiskFileRead, OntologyCodecError> {
  const segments = relativePath.split("/");
  let cumulative = outDir;
  for (const segment of segments.slice(0, -1)) {
    cumulative = nodePath.join(cumulative, segment);
    let intermediate: ReturnType<typeof lstatSync>;
    try {
      intermediate = lstatSync(cumulative);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return ok({ exists: false });
      }
      return hostile(
        relativePath,
        `intermediate path component could not be inspected: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (intermediate.isSymbolicLink()) {
      return hostile(
        relativePath,
        `intermediate path component is a symlink: ${JSON.stringify(segment)}`,
      );
    }
    if (!intermediate.isDirectory()) {
      return hostile(
        relativePath,
        `intermediate path component is not a directory: ${JSON.stringify(segment)}`,
      );
    }
  }

  const targetPath = nodePath.join(cumulative, segments[segments.length - 1]);
  let fd: number;
  try {
    fd = openSync(targetPath, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return ok({ exists: false });
    }
    return err(openError(cause, relativePath, "HOSTILE_INPUT"));
  }
  try {
    let targetStat: ReturnType<typeof fstatSync>;
    try {
      targetStat = fstatSync(fd);
    } catch (cause) {
      return err(openError(cause, relativePath, "HOSTILE_INPUT"));
    }
    if (!targetStat.isFile()) {
      return hostile(
        relativePath,
        "on-disk target is not a regular file (refusing directories, devices, and FIFOs)",
      );
    }
    if (targetStat.size > MAX_ONTOLOGY_OUTPUT_BYTES) {
      return outputTooLarge(relativePath);
    }
    let resolvedReal: string;
    try {
      resolvedReal = realpathSync(targetPath);
    } catch (cause) {
      return hostile(
        relativePath,
        `target realpath could not be resolved: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (!resolvedReal.startsWith(outDirReal + nodePath.sep)) {
      return hostile(
        relativePath,
        "resolved target escapes the output directory",
      );
    }
    let resolvedStat: ReturnType<typeof lstatSync>;
    try {
      resolvedStat = lstatSync(resolvedReal);
    } catch (cause) {
      return hostile(
        relativePath,
        `resolved target could not be re-stat'ed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (
      resolvedStat.dev !== targetStat.dev ||
      resolvedStat.ino !== targetStat.ino
    ) {
      return hostile(
        relativePath,
        "target file was replaced between open and realpath (dev/ino mismatch)",
      );
    }
    try {
      // Read through EOF, not merely to the size captured by fstat: a
      // concurrent append after the stat would otherwise be truncated off
      // the comparison and could read as "converged" while the on-disk file
      // has extra bytes. Past the stat size we keep reading (in chunks)
      // until the descriptor reports EOF.
      const parts: Buffer[] = [];
      let offset = 0;
      for (;;) {
        const remaining = targetStat.size - offset;
        const length =
          remaining > 0
            ? Math.min(READ_CHUNK_BYTES, remaining)
            : READ_CHUNK_BYTES;
        const chunk = Buffer.alloc(length);
        const bytesRead = readSync(fd, chunk, 0, length, offset);
        if (bytesRead === 0) break;
        parts.push(chunk.subarray(0, bytesRead));
        offset += bytesRead;
        if (offset > MAX_ONTOLOGY_OUTPUT_BYTES) {
          return outputTooLarge(relativePath);
        }
      }
      // Strict UTF-8 decoding: lossy `Buffer.toString("utf8")` maps invalid
      // bytes to the same U+FFFD as valid emitted content containing that
      // character, so a corrupted file could compare equal. Malformed
      // input fails closed instead of ever reading as "converged".
      let content: string;
      try {
        content = new TextDecoder("utf8", {
          fatal: true,
          // A byte order mark is a difference: `generate` refuses such a file.
          ignoreBOM: true,
        }).decode(Buffer.concat(parts));
      } catch {
        return hostile(
          relativePath,
          "on-disk target is not valid UTF-8 (refusing lossy replacement-character decoding)",
        );
      }
      return ok({ exists: true, content });
    } catch (cause) {
      return err(openError(cause, relativePath, "HOSTILE_INPUT"));
    }
  } finally {
    closeSync(fd);
  }
}

/** Typed refusal for a path option that is not a usable string. */
function checkPathOption(
  field: string,
  value: unknown,
): OntologyCodecError | null {
  if (typeof value === "string" && value.length > 0 && !value.includes("\0")) {
    return null;
  }
  return new OntologyCodecError(
    "MALFORMED_ONTOLOGY",
    field,
    `${field} must be a non-empty string without NUL bytes`,
  );
}

async function readAndDecode(
  options: OntologyDiskEmitOptions,
): Promise<Result<Validated<OntologyDocument>, OntologyCodecError>> {
  const source = await readOntologySourcePinned(options.ontologyPath);
  if (!source.success) return source;
  return decodeOntologySource(source.value, {
    parse: options.parse ?? JSON.parse,
    knownBoundedContexts: options.knownBoundedContexts,
    isProxy: types.isProxy,
  });
}

function defaultEmitters(): readonly TargetEmitterPort[] {
  return [createPostgresTargetEmitter({ isProxy: types.isProxy })];
}

/**
 * The files the emitters produce for the ontology source at `ontologyPath`,
 * with the same bounded read, decoding and default emitter as
 * `checkOntologyDiskDrift`. Writes nothing and never throws.
 */
export async function emitOntologyFromDisk(
  options: OntologyDiskEmitOptions,
): Promise<Result<readonly EmittedFile[], OntologyCodecError>> {
  const refusal = checkPathOption("ontologyPath", options.ontologyPath);
  if (refusal) return err(refusal);
  const decoded = await readAndDecode(options);
  if (!decoded.success) return decoded;
  return emitOntologyFiles(
    decoded.value,
    options.emitters ?? defaultEmitters(),
  );
}

/**
 * Check the generated ontology outputs on disk against what the emitters
 * would emit for the ontology source at `ontologyPath`. Never throws and
 * never reports `"converged"` on an error; every hostile or malformed input
 * fails closed with a typed `err(OntologyCodecError)` (see the module
 * docstring for the threat model).
 */
export async function checkOntologyDiskDrift(
  options: OntologyDiskDriftOptions,
): Promise<Result<OntologyDriftReport, OntologyCodecError>> {
  const { ontologyPath, outDir } = options;
  const refusal =
    checkPathOption("ontologyPath", ontologyPath) ??
    checkPathOption("outDir", outDir);
  if (refusal) return err(refusal);

  const decoded = await readAndDecode(options);
  if (!decoded.success) return decoded;

  // Pin the output directory itself: open with O_DIRECTORY | O_NOFOLLOW,
  // require a directory, and verify the realpath matches (dev, ino).
  let outDirHandle: FileHandle;
  try {
    outDirHandle = await open(
      outDir,
      constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW,
    );
  } catch (cause) {
    return err(openError(cause, "outDir", "MALFORMED_ONTOLOGY"));
  }
  let outDirReal: string;
  try {
    let outDirStat: Awaited<ReturnType<FileHandle["stat"]>>;
    try {
      outDirStat = await outDirHandle.stat();
    } catch (cause) {
      return err(openError(cause, "outDir", "HOSTILE_INPUT"));
    }
    if (!outDirStat.isDirectory()) {
      return hostile("outDir", "outDir is not a directory");
    }
    try {
      outDirReal = await realpath(outDir);
    } catch (cause) {
      return hostile(
        "outDir",
        `outDir realpath could not be resolved: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    let outDirRealStat: Awaited<ReturnType<typeof fsStat>>;
    try {
      outDirRealStat = await fsStat(outDirReal);
    } catch (cause) {
      return hostile(
        "outDir",
        `resolved outDir could not be stat'ed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (
      outDirRealStat.dev !== outDirStat.dev ||
      outDirRealStat.ino !== outDirStat.ino
    ) {
      return hostile(
        "outDir",
        "outDir was replaced between open and realpath (dev/ino mismatch)",
      );
    }
  } finally {
    await outDirHandle.close();
  }

  const emitters = options.emitters ?? defaultEmitters();

  const reader: OntologyFileReader = (relativePath) => {
    if (typeof relativePath !== "string" || relativePath.length === 0) {
      return hostile("path", "the emitted path is empty");
    }
    return readTargetFilePinned(outDir, outDirReal, relativePath);
  };

  return checkOntologyDrift(decoded.value, emitters, reader);
}
