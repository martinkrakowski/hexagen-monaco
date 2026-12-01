// packages/ontology/src/adapters/node/storedProcedures.ts
//
// Node infrastructure adapter for the stored-procedure signature extractor:
// all filesystem access lives here. Files are pinned with `O_NOFOLLOW`,
// verified regular, size- and budget-checked BEFORE any buffer allocation,
// and read in bounded chunks so a file that grows after `fstat` still fails
// closed.

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { types as utilTypes } from "node:util";
import {
  err,
  ok,
  OntologyCodecError,
  type Result,
} from "../../core/OntologyAst.js";
import {
  MAX_STRING_LENGTH,
  compareCodePoint,
} from "../../core/OntologyCodec.js";
import {
  MAX_PARSE_BUDGET_MS,
  MAX_PROPOSALS,
  refusePollutingOwnKeys,
} from "../../core/LinkProposals.js";
import {
  MAX_DISCOVERY_FILES,
  MAX_DISCOVERY_SOURCE_BYTES,
} from "../../core/SqlDdlReader.js";
import {
  extractStoredProcedureProposals,
  readExtractStoredProcedureOptions,
  type StoredProcedureProposal,
} from "../../core/StoredProcedureExtractor.js";

/** Chunk size for bounded reads from a pinned descriptor. */
const READ_CHUNK_BYTES = 64 * 1024;

// Fail closed: if the platform does not expose `O_NOFOLLOW`, opening without
// it would follow symlinks, which the adapter refuses by contract.
const O_NOFOLLOW: number | undefined =
  typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : undefined;

/** Options for `readStoredProcedureProposalsFromNode`. */
export interface ReadStoredProcedureProposalsOptions {
  /** Paths of the SQL routine DDL files to read (bounded by MAX_DISCOVERY_FILES). */
  readonly files: readonly string[];
  /** Proposal source label; defaults to the fixed literal "stored-procedures". */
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
 * Read one routine DDL file's contents through an already-pinned descriptor,
 * refusing non-regular files and enforcing the cumulative byte budget both
 * via `fstat` before allocation and via the bounded chunked read itself.
 */
async function readFromPinnedHandle(
  handle: FileHandle,
  filePath: string,
  budget: { total: number },
): Promise<Result<string, OntologyCodecError>> {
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
        `cumulative routine DDL source bytes would exceed MAX_DISCOVERY_SOURCE_BYTES (${MAX_DISCOVERY_SOURCE_BYTES})`,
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

/**
 * Pin and read one routine DDL file through a descriptor opened with
 * `O_NOFOLLOW`. Closing the descriptor is itself a reflective operation on
 * hostile input: a rejecting `close()` is mapped to a typed `HOSTILE_INPUT`
 * refusal and never allowed to escape as a thrown rejection.
 */
async function readRoutineFilePinned(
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
 * Read SQL routine DDL files from a Node host and produce a deterministic,
 * merged list of signature-only proposals. Every validation and I/O failure
 * returns a typed `err(OntologyCodecError)` refusal.
 */
export async function readStoredProcedureProposalsFromNode(
  options: ReadStoredProcedureProposalsOptions,
): Promise<Result<readonly StoredProcedureProposal[], OntologyCodecError>> {
  // `Array.isArray` performs reflection that can THROW (e.g. on a revoked
  // Proxy): wrap it so a hostile options bag becomes a typed refusal, never
  // an escaping exception or rejected promise.
  let optionsIsArray: boolean;
  try {
    optionsIsArray = Array.isArray(options);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "readStoredProcedureProposalsFromNode.options",
        `Array.isArray(options) threw during reflection: ${detail}`,
      ),
    );
  }
  if (
    options === null ||
    options === undefined ||
    typeof options !== "object" ||
    optionsIsArray
  ) {
    return hostile(
      "readStoredProcedureProposalsFromNode.options",
      `readStoredProcedureProposalsFromNode.options must be a plain object, not ${
        options === null || options === undefined
          ? "null or undefined"
          : optionsIsArray
            ? "an array"
            : typeof options
      }`,
    );
  }
  // A transparent Proxy (traps forwarding ordinary descriptors) passes
  // descriptor-only validation, so the engine-level detector is consulted on
  // the options bag itself BEFORE any descriptor read (same contract as the
  // files array below).
  let optionsIsProxy: boolean;
  try {
    optionsIsProxy = utilTypes.isProxy(options);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "readStoredProcedureProposalsFromNode.options",
        `proxy detection for options threw during reflection: ${detail}`,
      ),
    );
  }
  if (optionsIsProxy) {
    return hostile(
      "readStoredProcedureProposalsFromNode.options",
      "readStoredProcedureProposalsFromNode.options must not be a Proxy (descriptor-only reads are required)",
    );
  }
  const polluting = refusePollutingOwnKeys(
    options,
    "readStoredProcedureProposalsFromNode.options",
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
        "readStoredProcedureProposalsFromNode.options",
        `reflection threw while reading "${key}" at readStoredProcedureProposalsFromNode.options`,
      );
    }
    if (desc === undefined) continue;
    if ("get" in desc || "set" in desc) {
      return hostile(
        "readStoredProcedureProposalsFromNode.options",
        `field "${key}" of readStoredProcedureProposalsFromNode.options is an accessor (getters are never invoked)`,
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
  // A Proxy around an array can trap ordinary property reads: reporting a
  // truncated `length` silently omits paths. Proxied arrays are therefore
  // refused outright, and `length` is read through its OWN property
  // descriptor inside try/catch, never by ordinary property access.
  let filesIsProxy: boolean;
  try {
    filesIsProxy = utilTypes.isProxy(files);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "files",
        `proxy detection for files threw during reflection: ${detail}`,
      ),
    );
  }
  if (filesIsProxy) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "files",
        "files must not be a Proxy (descriptor-only reads are required)",
      ),
    );
  }
  let lengthDesc: PropertyDescriptor | undefined;
  try {
    lengthDesc = Object.getOwnPropertyDescriptor(files, "length");
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "files",
        `reading the files length descriptor threw during reflection: ${detail}`,
      ),
    );
  }
  if (lengthDesc === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "files",
        "files must be a dense non-empty array with an own length",
      ),
    );
  }
  if (lengthDesc.get !== undefined || lengthDesc.set !== undefined) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "files",
        "files length must be a plain own value, not an accessor",
      ),
    );
  }
  const fileCount = lengthDesc.value;
  if (
    typeof fileCount !== "number" ||
    !Number.isInteger(fileCount) ||
    fileCount < 0
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "files",
        "files length must be a non-negative integer",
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
  let resolvedSource = "stored-procedures";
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
        "readStoredProcedureProposalsFromNode.options",
        "readStoredProcedureProposalsFromNode.options.now must be a function clock when provided",
      );
    }
    clockOptions.now = now as () => number;
  }
  if (useCustomClock !== undefined) {
    clockOptions.useCustomClock = useCustomClock as boolean;
  }
  const clockValidation = readExtractStoredProcedureOptions(clockOptions);
  if (!clockValidation.success) return clockValidation;

  // One wall-clock deadline governs the WHOLE adapter operation: file reads,
  // per-file parsing, and merging all share MAX_PARSE_BUDGET_MS measured
  // from this moment. (Per-file extractions must NOT each start a fresh
  // parse clock: that would let a multi-file request spend the full budget
  // per file and exceed the stated deadline.)
  const rawClock: () => number =
    typeof now === "function" ? (now as () => number) : Date.now;
  let startMs: number;
  try {
    startMs = rawClock();
  } catch {
    return hostile(
      "timeout",
      "the injected clock threw while reading the start time",
    );
  }
  if (!Number.isFinite(startMs)) {
    return hostile(
      "timeout",
      "the injected clock returned a non-finite start time",
    );
  }
  const deadlineCheck = (): Result<null, OntologyCodecError> => {
    let elapsedAt: number;
    try {
      elapsedAt = rawClock();
    } catch {
      return hostile(
        "timeout",
        "the injected clock threw while reading the time budget",
      );
    }
    if (
      !Number.isFinite(elapsedAt) ||
      elapsedAt - startMs > MAX_PARSE_BUDGET_MS
    ) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          "timeout",
          `the extraction operation exceeded the shared parse budget (${MAX_PARSE_BUDGET_MS} ms)`,
        ),
      );
    }
    return ok(null);
  };
  // Shared extraction clock: the core's `buildClock` calls `now()` once per
  // extraction to fix the budget origin, so the FIRST call of each
  // extraction returns the adapter's start time and every later call
  // returns the live shared time. Elapsed time therefore accumulates across
  // files instead of restarting per file.
  let clockPrimed = false;
  const sharedNow = (): number => {
    if (!clockPrimed) {
      clockPrimed = true;
      return startMs;
    }
    return rawClock();
  };

  const contents: string[] = [];
  const budget = { total: 0 };
  for (const filePath of filePaths) {
    const readDeadline = deadlineCheck();
    if (!readDeadline.success) return readDeadline;
    const readResult = await readRoutineFilePinned(filePath, budget);
    if (!readResult.success) return readResult;
    contents.push(readResult.value);
  }

  const proposals: StoredProcedureProposal[] = [];
  const routineNames = new Set<string>();
  for (const content of contents) {
    const parseDeadline = deadlineCheck();
    if (!parseDeadline.success) return parseDeadline;
    clockPrimed = false;
    const extracted = extractStoredProcedureProposals(resolvedSource, content, {
      now: sharedNow,
      useCustomClock: clockValidation.value.useCustomClock,
      // The core validator refuses a detected Proxy before reading any
      // descriptor; the engine detector is injected so the core side of the
      // hostile-input contract holds without importing node:* itself.
      isProxy: utilTypes.isProxy,
    });
    if (!extracted.success) return extracted;
    for (const proposal of extracted.value) {
      if (routineNames.has(proposal.name)) {
        return err(
          new OntologyCodecError(
            "DUPLICATE_NAME",
            "routines",
            `duplicate routine name across routine DDL files`,
          ),
        );
      }
      routineNames.add(proposal.name);
      proposals.push(proposal);
      if (proposals.length > MAX_PROPOSALS) {
        return err(
          new OntologyCodecError(
            "BOUNDS_EXCEEDED",
            "MAX_PROPOSALS",
            `merged proposals exceed MAX_PROPOSALS (${MAX_PROPOSALS})`,
          ),
        );
      }
    }
  }

  const finalDeadline = deadlineCheck();
  if (!finalDeadline.success) return finalDeadline;

  return ok([...proposals].sort((a, b) => compareCodePoint(a.name, b.name)));
}
