// packages/ontology/src/adapters/node/sqlDdl.ts
//
// Node infrastructure adapter for the SQL DDL reader: all filesystem access
// lives here. Files are pinned with `O_NOFOLLOW`, verified regular, size- and
// budget-checked BEFORE any buffer allocation, and read in bounded chunks so
// a file that grows after `fstat` still fails closed.

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import {
  err,
  ok,
  OntologyCodecError,
  type Result,
} from "../../core/OntologyAst.js";
import { MAX_STRING_LENGTH } from "../../core/OntologyCodec.js";
import {
  MAX_DISCOVERY_TABLES,
  refusePollutingOwnKeys,
  type SchemaSnapshot,
  type SchemaTable,
} from "../../core/LinkProposals.js";
import {
  MAX_DISCOVERY_FILES,
  MAX_DISCOVERY_SOURCE_BYTES,
  parseSqlDdlToSchemaSnapshot,
  readParseSqlDdlOptions,
} from "../../core/SqlDdlReader.js";
import { compareCodePoint } from "../../core/OntologyCodec.js";

/** Chunk size for bounded reads from a pinned descriptor. */
const READ_CHUNK_BYTES = 64 * 1024;

// Fail closed: if the platform does not expose `O_NOFOLLOW`, opening without
// it would follow symlinks, which the adapter refuses by contract.
const O_NOFOLLOW: number | undefined =
  typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : undefined;

/** Options for `readSqlDdlSnapshotFromNode`. */
export interface ReadSqlDdlSnapshotOptions {
  /** Paths of the SQL DDL files to read (bounded by MAX_DISCOVERY_FILES). */
  readonly files: readonly string[];
  /** Snapshot source label; defaults to the fixed literal "sql-ddl". */
  readonly source?: string;
  /** Injected clock used to enforce the core parse budget. */
  readonly now?: () => number;
  /** When true, a `now` function MUST be provided. */
  readonly useCustomClock?: boolean;
}

function hostile(
  field: string,
  message: string,
): Result<never, OntologyCodecError> {
  return err(new OntologyCodecError("HOSTILE_INPUT", field, message));
}

/**
 * Map a failed `open` to a typed refusal. ENOENT and every other open
 * failure (EACCES, ELOOP from O_NOFOLLOW, EIO) are HOSTILE_INPUT: a missing
 * or unreadable file is never treated as empty.
 */
function openError(cause: unknown, field: string): OntologyCodecError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new OntologyCodecError(
    "HOSTILE_INPUT",
    field,
    `${field} could not be opened (refusing missing, symlinked, and unreadable paths): ${detail}`,
  );
}

/**
 * Read one DDL file's contents through an already-pinned descriptor,
 * refusing non-regular files and enforcing the cumulative byte budget both
 * via `fstat` before allocation and via the bounded chunked read itself.
 */
async function readFromPinnedHandle(
  handle: FileHandle,
  filePath: string,
  budget: { total: number },
): Promise<Result<string, OntologyCodecError>> {
  {
    let st: Awaited<ReturnType<FileHandle["stat"]>>;
    try {
      st = await handle.stat();
    } catch (cause) {
      return err(openError(cause, filePath));
    }
    if (!st.isFile()) {
      return hostile(
        filePath,
        `${filePath} is not a regular file (refusing directories, devices, and FIFOs)`,
      );
    }
    if (budget.total + st.size > MAX_DISCOVERY_SOURCE_BYTES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          "MAX_DISCOVERY_SOURCE_BYTES",
          `cumulative DDL source bytes would exceed MAX_DISCOVERY_SOURCE_BYTES (${MAX_DISCOVERY_SOURCE_BYTES})`,
        ),
      );
    }
    const chunks: Buffer[] = [];
    let total = budget.total;
    let at = 0;
    for (;;) {
      const chunk = Buffer.alloc(
        Math.min(READ_CHUNK_BYTES, MAX_DISCOVERY_SOURCE_BYTES + 1 - total),
      );
      let bytesRead: number;
      try {
        bytesRead = (await handle.read(chunk, 0, chunk.length, at)).bytesRead;
      } catch (cause) {
        return err(openError(cause, filePath));
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_DISCOVERY_SOURCE_BYTES) {
        // The file grew after fstat: fail closed without echoing contents.
        return err(
          new OntologyCodecError(
            "BOUNDS_EXCEEDED",
            "MAX_DISCOVERY_SOURCE_BYTES",
            `file ${filePath} grew past MAX_DISCOVERY_SOURCE_BYTES (${MAX_DISCOVERY_SOURCE_BYTES}) during read`,
          ),
        );
      }
      at += bytesRead;
      chunks.push(chunk.subarray(0, bytesRead));
    }
    budget.total = total;
    return ok(Buffer.concat(chunks).toString("utf8"));
  }
}

/**
 * Pin and read one DDL file through a descriptor opened with `O_NOFOLLOW`.
 * Closing the descriptor is itself a reflective operation on hostile input:
 * a rejecting `close()` is mapped to a typed `HOSTILE_INPUT` refusal and
 * never allowed to escape as a thrown rejection.
 */
async function readDdlFilePinned(
  filePath: string,
  budget: { total: number },
): Promise<Result<string, OntologyCodecError>> {
  if (O_NOFOLLOW === undefined) {
    return hostile(
      filePath,
      `${filePath} cannot be opened safely: O_NOFOLLOW is unavailable on this platform (refusing to open without symlink protection)`,
    );
  }
  let handle: FileHandle;
  try {
    handle = await open(filePath, constants.O_RDONLY | O_NOFOLLOW);
  } catch (cause) {
    return err(openError(cause, filePath));
  }
  const readResult = await readFromPinnedHandle(handle, filePath, budget);
  try {
    await handle.close();
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        filePath,
        `${filePath} descriptor could not be closed: ${detail}`,
      ),
    );
  }
  return readResult;
}

/**
 * Read SQL DDL files from a Node host and produce a deterministic, merged
 * `SchemaSnapshot`. Every validation and I/O failure returns a typed
 * `err(OntologyCodecError)` refusal.
 */
export async function readSqlDdlSnapshotFromNode(
  options: ReadSqlDdlSnapshotOptions,
): Promise<Result<SchemaSnapshot, OntologyCodecError>> {
  if (
    options === null ||
    options === undefined ||
    typeof options !== "object" ||
    Array.isArray(options)
  ) {
    return hostile(
      "readSqlDdlSnapshotFromNode.options",
      `readSqlDdlSnapshotFromNode.options must be a plain object, not ${
        options === null || options === undefined
          ? "null or undefined"
          : Array.isArray(options)
            ? "an array"
            : typeof options
      }`,
    );
  }
  const polluting = refusePollutingOwnKeys(
    options,
    "readSqlDdlSnapshotFromNode.options",
  );
  if (!polluting.success) return polluting;

  // Read every option through own descriptors only (accessors and throwing
  // reflection are refused; getters are never invoked).
  let files: unknown;
  let source: unknown;
  let now: unknown;
  let useCustomClock: unknown;
  const bag = options as object;
  for (const key of ["files", "source", "now", "useCustomClock"] as const) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch {
      return hostile(
        "readSqlDdlSnapshotFromNode.options",
        `reflection threw while reading "${key}" at readSqlDdlSnapshotFromNode.options`,
      );
    }
    if (desc === undefined) continue;
    if ("get" in desc || "set" in desc) {
      return hostile(
        "readSqlDdlSnapshotFromNode.options",
        `field "${key}" of readSqlDdlSnapshotFromNode.options is an accessor (getters are never invoked)`,
      );
    }
    if (key === "files") files = desc.value;
    else if (key === "source") source = desc.value;
    else if (key === "now") now = desc.value;
    else useCustomClock = desc.value;
  }

  // files: dense, non-empty array of clean path strings. Every reflective
  // and array operation is wrapped: a hostile proxy may throw from any trap,
  // and every throw must become a typed refusal, never a thrown rejection.
  let filesIsArray: boolean;
  try {
    filesIsArray = Array.isArray(files);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "files",
        `Array.isArray(files) threw during reflection: ${detail}`,
      ),
    );
  }
  if (!filesIsArray) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "files",
        `files must be a dense non-empty array, not ${files === null || files === undefined ? "null or undefined" : typeof files}`,
      ),
    );
  }
  let fileCount: number;
  try {
    fileCount = (files as unknown[]).length;
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "files",
        `reading files.length threw during reflection: ${detail}`,
      ),
    );
  }
  if (fileCount === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "files",
        "files must contain at least one path",
      ),
    );
  }
  if (fileCount > MAX_DISCOVERY_FILES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "MAX_DISCOVERY_FILES",
        `files exceeds MAX_DISCOVERY_FILES (${MAX_DISCOVERY_FILES})`,
      ),
    );
  }
  // Snapshot each descriptor's value into a local array during validation so
  // no later read touches the caller's object again (proxy `get` traps are
  // never invoked after this point).
  const filePaths: string[] = [];
  for (let i = 0; i < fileCount; i++) {
    let entry: unknown;
    try {
      const desc = Object.getOwnPropertyDescriptor(files, i);
      if (desc === undefined) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            "files",
            `files is sparse at index ${i}`,
          ),
        );
      }
      if (desc.get !== undefined || desc.set !== undefined) {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            `files[${i}]`,
            `files[${i}] must be a plain own value, not an accessor`,
          ),
        );
      }
      entry = desc.value;
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          `files[${i}]`,
          `reading files[${i}] threw during reflection: ${detail}`,
        ),
      );
    }
    if (typeof entry !== "string" || entry.length === 0) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `files[${i}]`,
          `files[${i}] must be a non-empty string path`,
        ),
      );
    }
    if (entry.includes("\0")) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `files[${i}]`,
          `files[${i}] must not contain NUL bytes`,
        ),
      );
    }
    filePaths.push(entry);
  }

  // source: optional, bounded, never derived from a filesystem path.
  let resolvedSource = "sql-ddl";
  if (source !== undefined) {
    if (typeof source !== "string" || source.length === 0) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          "source",
          "source must be a non-empty string when provided",
        ),
      );
    }
    if (source.includes("\0")) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          "source",
          "source must not contain NUL bytes",
        ),
      );
    }
    if (source.length > MAX_STRING_LENGTH) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          "MAX_STRING_LENGTH",
          `source exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
        ),
      );
    }
    resolvedSource = source;
  }

  const clockOptions: {
    now?: () => number;
    useCustomClock?: boolean;
  } = {};
  if (now !== undefined) {
    if (typeof now !== "function") {
      return hostile(
        "readSqlDdlSnapshotFromNode.options",
        "readSqlDdlSnapshotFromNode.options.now must be a function clock when provided",
      );
    }
    clockOptions.now = now as () => number;
  }
  if (useCustomClock !== undefined) {
    clockOptions.useCustomClock = useCustomClock as boolean;
  }
  const clockValidation = readParseSqlDdlOptions(clockOptions);
  if (!clockValidation.success) return clockValidation;

  const contents: string[] = [];
  const budget = { total: 0 };
  for (const filePath of filePaths) {
    const readResult = await readDdlFilePinned(filePath, budget);
    if (!readResult.success) return readResult;
    contents.push(readResult.value);
  }

  const tables: SchemaTable[] = [];
  const tableNames = new Set<string>();
  for (const content of contents) {
    const parsed = parseSqlDdlToSchemaSnapshot(
      resolvedSource,
      content,
      clockValidation.value,
    );
    if (!parsed.success) return parsed;
    for (const table of parsed.value.tables) {
      if (tableNames.has(table.name)) {
        return err(
          new OntologyCodecError(
            "DUPLICATE_NAME",
            "tables",
            `duplicate table name "${table.name}" across DDL files`,
          ),
        );
      }
      tableNames.add(table.name);
      tables.push(table);
      if (tables.length > MAX_DISCOVERY_TABLES) {
        return err(
          new OntologyCodecError(
            "BOUNDS_EXCEEDED",
            "MAX_DISCOVERY_TABLES",
            `merged snapshot exceeds MAX_DISCOVERY_TABLES (${MAX_DISCOVERY_TABLES})`,
          ),
        );
      }
    }
  }

  const snapshot: SchemaSnapshot = {
    source: resolvedSource,
    tables: [...tables].sort((a, b) => compareCodePoint(a.name, b.name)),
  };
  return ok(snapshot);
}
