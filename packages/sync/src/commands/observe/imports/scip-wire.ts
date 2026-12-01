/**
 * A bounded, pure decoder for a minimal subset of the SCIP protobuf wire
 * format, plus the Python edge extraction on top of it.
 *
 * Zero `node:*` imports: this module never touches the filesystem or the
 * clock by itself. Every budget is checked before allocation or iteration and
 * every failure is a typed refusal — a hostile or malformed index is never
 * treated as an empty one.
 */

import { normalizeSlicePath } from "@hexagen/shared";
import type { EdgeRow, UnresolvedRow } from "./pass.js";
import {
  readOwnProperty,
  validatePlainOptions,
  type ExtractorRefusal,
} from "./port.js";

export const MAX_SCIP_BYTES = 16 * 1024 * 1024;
export const MAX_SCIP_DOCUMENTS = 20_000;
export const MAX_SCIP_OCCURRENCES = 200_000;
export const MAX_SCIP_SYMBOLS = 100_000;
export const MAX_WIRE_DEPTH = 16;
export const MAX_STRING_BYTES = 4096;
export const MAX_SCIP_MS = 10_000;
export const MAX_ECHO_LENGTH = 64;

/**
 * SCIP protocol version strings this decoder accepts. `Metadata.version` is a
 * UTF-8 string on the wire (not a varint); the set includes the version the
 * supported `scip-python` producer emits.
 */
export const SUPPORTED_SCIP_VERSIONS: ReadonlySet<string> = new Set([
  "0.2.0",
  "0.2.1",
  "0.3.0",
  "0.3.1",
  "0.3.2",
  "0.3.3",
  "0.4.0",
  "0.4.1",
  "0.4.2",
  "0.4.3",
  "0.4.4",
  "0.5.0",
  "0.5.1",
  "0.5.2",
  "0.5.3",
  "0.5.4",
]);

/** `a < b ? -1 : a > b ? 1 : 0` — the code-unit order used for byte-stable output. */
export function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Bounded, control-character-free echo of untrusted text (never file contents). */
export function safeEcho(value: unknown): string {
  let text: string;
  try {
    text = String(value);
  } catch {
    return "<unprintable>";
  }
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
    if (out.length >= MAX_ECHO_LENGTH) break;
  }
  return out.length > MAX_ECHO_LENGTH ? out.slice(0, MAX_ECHO_LENGTH) : out;
}

const refusal = (
  code: ExtractorRefusal["code"],
  path: string,
  reason: string,
): ExtractorRefusal => ({ collected: false, code, path, reason });

export interface ParsedOccurrence {
  readonly symbol: string;
  readonly symbolRoles: number;
}

export interface ParsedSymbolInformation {
  readonly symbol: string;
}

export interface ParsedDocument {
  readonly relativePath: string;
  readonly language: string;
  readonly occurrences: readonly ParsedOccurrence[];
  readonly symbols: readonly ParsedSymbolInformation[];
}

export interface ParsedIndex {
  readonly metadata: { readonly version: string };
  readonly documents: readonly ParsedDocument[];
  readonly externalSymbols: readonly ParsedSymbolInformation[];
}

export type ScipDecodeResult =
  | { readonly ok: true; readonly index: ParsedIndex }
  | ExtractorRefusal;

export interface DecodeScipOptions {
  readonly maxBytes?: number;
  readonly maxDocuments?: number;
  readonly maxOccurrences?: number;
  readonly maxSymbols?: number;
  readonly maxDepth?: number;
  readonly now?: () => number;
  readonly start?: number;
  readonly maxMs?: number;
}

interface Field {
  readonly no: number;
  readonly wire: number;
  readonly varint?: bigint;
  readonly bytes?: Uint8Array;
}

const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_LEN = 2;
const WIRE_32BIT = 5;

const textDecoder = new TextDecoder("utf-8", { fatal: false });

function outOfTime(
  options: Required<Pick<DecodeScipOptions, "now" | "start" | "maxMs">>,
): boolean {
  return options.now() - options.start > options.maxMs;
}

/** Reads one varint; refuses >10 bytes or values beyond the safe integer range. */
function readVarint(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { ok: true; value: bigint; next: number } | ExtractorRefusal {
  let value = 0n;
  for (let i = 0; i < 10; i++) {
    if (offset + i >= end) {
      return refusal("MALFORMED_SCIP", "scip-index", "truncated varint");
    }
    const byte = bytes[offset + i] as number;
    value |= BigInt(byte & 0x7f) << BigInt(7 * i);
    if ((byte & 0x80) === 0) {
      if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
        return refusal(
          "MALFORMED_SCIP",
          "scip-index",
          "varint outside the safe integer range",
        );
      }
      return { ok: true, value, next: offset + i + 1 };
    }
  }
  return refusal("MALFORMED_SCIP", "scip-index", "varint longer than 10 bytes");
}

function readFields(
  bytes: Uint8Array,
  offset: number,
  end: number,
  depth: number,
  maxDepth: number,
  path: string,
  maxFields: number,
): { ok: true; fields: Field[] } | ExtractorRefusal {
  if (depth > maxDepth) {
    return refusal("BOUNDS_EXCEEDED", path, `nesting deeper than ${maxDepth}`);
  }
  const fields: Field[] = [];
  let at = offset;
  while (at < end) {
    // Every field costs at least two bytes on the wire, but a hostile input
    // of tiny fields must not turn into unbounded allocation: the per-message
    // field count is capped before each field is pushed.
    if (fields.length >= maxFields) {
      return refusal(
        "BOUNDS_EXCEEDED",
        path,
        `more than ${maxFields} fields in one message`,
      );
    }
    const tag = readVarint(bytes, at, end);
    if (!tag.ok) return tag;
    at = tag.next;
    const no = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (no <= 0) {
      return refusal("MALFORMED_SCIP", path, "field number zero");
    }
    if (wire === WIRE_VARINT) {
      const value = readVarint(bytes, at, end);
      if (!value.ok) return value;
      at = value.next;
      fields.push({ no, wire, varint: value.value });
    } else if (wire === WIRE_64BIT) {
      if (at + 8 > end) {
        return refusal("MALFORMED_SCIP", path, "truncated 64-bit field");
      }
      fields.push({
        no,
        wire,
        bytes: bytes.subarray(at, at + 8),
      });
      at += 8;
    } else if (wire === WIRE_LEN) {
      const length = readVarint(bytes, at, end);
      if (!length.ok) return length;
      at = length.next;
      const size = Number(length.value);
      if (at + size > end) {
        return refusal(
          "MALFORMED_SCIP",
          path,
          "length-delimited field overruns its message",
        );
      }
      fields.push({ no, wire, bytes: bytes.subarray(at, at + size) });
      at += size;
    } else if (wire === WIRE_32BIT) {
      if (at + 4 > end) {
        return refusal("MALFORMED_SCIP", path, "truncated 32-bit field");
      }
      fields.push({
        no,
        wire,
        bytes: bytes.subarray(at, at + 4),
      });
      at += 4;
    } else {
      return refusal("MALFORMED_SCIP", path, `unsupported wire type ${wire}`);
    }
  }
  return { ok: true, fields };
}

function readString(
  field: Field | undefined,
  expectedWire: number,
  path: string,
): { ok: true; value: string | undefined } | ExtractorRefusal {
  if (field === undefined) return { ok: true, value: undefined };
  if (field.wire !== expectedWire || field.bytes === undefined) {
    return refusal("MALFORMED_SCIP", path, "field has the wrong wire type");
  }
  if (field.bytes.length > MAX_STRING_BYTES) {
    return refusal(
      "BOUNDS_EXCEEDED",
      path,
      `string longer than ${MAX_STRING_BYTES} bytes`,
    );
  }
  return { ok: true, value: textDecoder.decode(field.bytes) };
}

function messageBytes(
  field: Field | undefined,
  expectedWire: number,
  path: string,
): { ok: true; bytes: Uint8Array | undefined } | ExtractorRefusal {
  if (field === undefined) return { ok: true, bytes: undefined };
  if (field.wire !== expectedWire || field.bytes === undefined) {
    return refusal("MALFORMED_SCIP", path, "field has the wrong wire type");
  }
  return { ok: true, bytes: field.bytes };
}

/**
 * Decode a SCIP `Index` from exact protobuf bytes. Bounds are enforced before
 * allocation/iteration; malformed input is refused, never partially accepted.
 */
export function decodeScipIndex(
  bytes: Uint8Array,
  options?: DecodeScipOptions,
): ScipDecodeResult {
  if (!(bytes instanceof Uint8Array)) {
    return refusal(
      "HOSTILE_INPUT",
      "scip-index",
      "index bytes are not a Uint8Array",
    );
  }
  const checkedOptions =
    options === undefined
      ? { ok: true as const, value: {} as Record<string, unknown> }
      : validatePlainOptions(options, "scip-index-options");
  if (!checkedOptions.ok) return checkedOptions;
  const opts = checkedOptions.value;
  const readNum = (
    key: keyof DecodeScipOptions & string,
    fallback: number,
  ): number | ExtractorRefusal => {
    const read = readOwnProperty(opts, key, "scip-index-options");
    if (!read.ok) return read;
    if (read.value === undefined) return fallback;
    if (
      typeof read.value !== "number" ||
      !Number.isInteger(read.value) ||
      read.value <= 0
    ) {
      return refusal(
        "HOSTILE_INPUT",
        "scip-index-options",
        `option ${key} is not a positive integer`,
      );
    }
    return read.value;
  };
  const maxDocuments = readNum("maxDocuments", MAX_SCIP_DOCUMENTS);
  if (typeof maxDocuments !== "number") return maxDocuments;
  const maxOccurrences = readNum("maxOccurrences", MAX_SCIP_OCCURRENCES);
  if (typeof maxOccurrences !== "number") return maxOccurrences;
  const maxSymbols = readNum("maxSymbols", MAX_SCIP_SYMBOLS);
  if (typeof maxSymbols !== "number") return maxSymbols;
  const maxDepth = readNum("maxDepth", MAX_WIRE_DEPTH);
  if (typeof maxDepth !== "number") return maxDepth;
  const maxMs = readNum("maxMs", MAX_SCIP_MS);
  if (typeof maxMs !== "number") return maxMs;
  const maxBytes = readNum("maxBytes", MAX_SCIP_BYTES);
  if (typeof maxBytes !== "number") return maxBytes;
  const nowRead = readOwnProperty(opts, "now", "scip-index-options");
  if (!nowRead.ok) return nowRead;
  const startRead = readOwnProperty(opts, "start", "scip-index-options");
  if (!startRead.ok) return startRead;
  const now =
    typeof nowRead.value === "function"
      ? (nowRead.value as () => number)
      : Date.now;
  const start = typeof startRead.value === "number" ? startRead.value : now();
  const clock = { now, start, maxMs };
  if (outOfTime(clock)) {
    return refusal(
      "BOUNDS_EXCEEDED",
      "scip-index",
      "time budget exhausted before decoding",
    );
  }
  // The byte cap is enforced at the entry, before any field is scanned or
  // allocated: a caller without an fstat gate (a direct `decodeScipIndex`
  // call) is still bounded.
  if (bytes.length > maxBytes) {
    return refusal(
      "BOUNDS_EXCEEDED",
      "scip-index",
      `index larger than ${maxBytes} bytes`,
    );
  }

  const top = readFields(
    bytes,
    0,
    bytes.length,
    0,
    maxDepth,
    "scip-index",
    // One message cannot hold more fields than the budgets allow: every
    // document is one field, every external symbol one field, plus the
    // metadata message and a little slack for unknown fields.
    maxDocuments + maxSymbols + 16,
  );
  if (!top.ok) return top;

  let metadataField: Field | undefined;
  let documentCount = 0;
  let externalCount = 0;
  const documentFields: Field[] = [];
  const externalFields: Field[] = [];
  for (const field of top.fields) {
    if (field.no === 1 || field.no === 2 || field.no === 3) {
      // A known Index field with the wrong wire type is malformed, never an
      // unknown field: an `Index.documents` (field 2) carrying a non-
      // length-delimited type must not degrade into a silently empty index.
      if (field.wire !== WIRE_LEN || field.bytes === undefined) {
        return refusal(
          "MALFORMED_SCIP",
          "scip-index",
          `Index field ${field.no} has the wrong wire type`,
        );
      }
      if (field.no === 1) {
        if (metadataField !== undefined) {
          return refusal(
            "MALFORMED_SCIP",
            "scip-index",
            "more than one metadata message",
          );
        }
        metadataField = field;
      } else if (field.no === 2) {
        // Counted during scanning: stop before accumulating or decoding
        // past the document budget.
        documentCount += 1;
        if (documentCount > maxDocuments) {
          return refusal(
            "BOUNDS_EXCEEDED",
            "scip-index",
            `more than ${maxDocuments} documents`,
          );
        }
        documentFields.push(field);
      } else {
        externalCount += 1;
        if (externalCount > maxSymbols) {
          return refusal(
            "BOUNDS_EXCEEDED",
            "scip-index",
            `more than ${maxSymbols} external symbols`,
          );
        }
        externalFields.push(field);
      }
    }
    // Unknown fields are skipped; their shape was still validated above.
  }

  const metaBytes = messageBytes(
    metadataField,
    WIRE_LEN,
    "scip-index.metadata",
  );
  if (!metaBytes.ok) return metaBytes;
  if (metaBytes.bytes === undefined) {
    return refusal("MALFORMED_SCIP", "scip-index", "missing metadata message");
  }
  const metaFields = readFields(
    metaBytes.bytes,
    0,
    metaBytes.bytes.length,
    1,
    maxDepth,
    "scip-index.metadata",
    8,
  );
  if (!metaFields.ok) return metaFields;
  const versionRead = readString(
    metaFields.ok ? metaFields.fields.find((f) => f.no === 1) : undefined,
    WIRE_LEN,
    "scip-index.metadata.version",
  );
  if (!versionRead.ok) return versionRead;
  const version = versionRead.value ?? "";
  if (!SUPPORTED_SCIP_VERSIONS.has(version)) {
    return refusal(
      "UNSUPPORTED_VERSION",
      "scip-index.metadata.version",
      `unsupported SCIP protocol version ${JSON.stringify(safeEcho(version))}`,
    );
  }

  if (outOfTime(clock)) {
    return refusal(
      "BOUNDS_EXCEEDED",
      "scip-index",
      "time budget exhausted decoding documents",
    );
  }

  // Occurrence and symbol budgets are enforced during scanning: each decoded
  // document spends from the remaining budget before its occurrences and
  // symbols are allocated.
  const budget = {
    occurrences: maxOccurrences,
    symbols: maxSymbols,
    maxOccurrences,
    maxSymbols,
  };
  const documents: ParsedDocument[] = [];
  for (const docField of documentFields) {
    const docBytes = messageBytes(docField, WIRE_LEN, "scip-index.document");
    if (!docBytes.ok) return docBytes;
    if (docBytes.bytes === undefined) continue;
    const doc = decodeDocument(docBytes.bytes, maxDepth, clock, budget);
    if (!doc.ok) return doc;
    documents.push(doc.value);
  }

  const externalSymbols: ParsedSymbolInformation[] = [];
  for (const extField of externalFields) {
    const extBytes = messageBytes(
      extField,
      WIRE_LEN,
      "scip-index.external_symbol",
    );
    if (!extBytes.ok) return extBytes;
    if (extBytes.bytes === undefined) continue;
    const ext = decodeSymbolInformation(
      extBytes.bytes,
      maxDepth,
      "scip-index.external_symbol",
      4,
    );
    if (!ext.ok) return ext;
    externalSymbols.push(ext.value);
  }

  return {
    ok: true,
    index: { metadata: { version }, documents, externalSymbols },
  };
}

type Clock = { now: () => number; start: number; maxMs: number };

function decodeDocument(
  bytes: Uint8Array,
  maxDepth: number,
  clock: Clock,
  budget: {
    occurrences: number;
    symbols: number;
    maxOccurrences: number;
    maxSymbols: number;
  },
): { ok: true; value: ParsedDocument } | ExtractorRefusal {
  if (clock.now() - clock.start > clock.maxMs) {
    return refusal(
      "BOUNDS_EXCEEDED",
      "scip-index.document",
      "time budget exhausted",
    );
  }
  const fields = readFields(
    bytes,
    0,
    bytes.length,
    2,
    maxDepth,
    "scip-index.document",
    budget.occurrences + budget.symbols + 8,
  );
  if (!fields.ok) return fields;
  const pick = (no: number): Field[] =>
    fields.fields.filter((f) => f.no === no);
  const pathRead = readString(
    fields.fields.find((f) => f.no === 1),
    WIRE_LEN,
    "scip-index.document.relative_path",
  );
  if (!pathRead.ok) return pathRead;
  const relativePath = pathRead.value ?? "";
  const langRead = readString(
    fields.fields.find((f) => f.no === 4),
    WIRE_LEN,
    "scip-index.document.language",
  );
  if (!langRead.ok) return langRead;
  const occurrences: ParsedOccurrence[] = [];
  for (const occField of pick(2)) {
    // Spend the occurrence budget before decoding the next occurrence, so
    // the limit is hit before the allocation, not after.
    if (budget.occurrences <= 0) {
      return refusal(
        "BOUNDS_EXCEEDED",
        "scip-index",
        `more than ${budget.maxOccurrences} occurrences`,
      );
    }
    const occBytes = messageBytes(
      occField,
      WIRE_LEN,
      "scip-index.document.occurrence",
    );
    if (!occBytes.ok) return occBytes;
    if (occBytes.bytes === undefined) continue;
    const occ = decodeOccurrence(occBytes.bytes, maxDepth, 8);
    if (!occ.ok) return occ;
    budget.occurrences -= 1;
    occurrences.push(occ.value);
  }
  const symbols: ParsedSymbolInformation[] = [];
  for (const symField of pick(3)) {
    if (budget.symbols <= 0) {
      return refusal(
        "BOUNDS_EXCEEDED",
        "scip-index",
        `more than ${budget.maxSymbols} symbols`,
      );
    }
    const symBytes = messageBytes(
      symField,
      WIRE_LEN,
      "scip-index.document.symbol",
    );
    if (!symBytes.ok) return symBytes;
    if (symBytes.bytes === undefined) continue;
    const sym = decodeSymbolInformation(
      symBytes.bytes,
      maxDepth,
      "scip-index.document.symbol",
      4,
    );
    if (!sym.ok) return sym;
    budget.symbols -= 1;
    symbols.push(sym.value);
  }
  return {
    ok: true,
    value: {
      relativePath,
      language: langRead.value ?? "",
      occurrences,
      symbols,
    },
  };
}

function decodeOccurrence(
  bytes: Uint8Array,
  maxDepth: number,
  maxFields: number,
): { ok: true; value: ParsedOccurrence } | ExtractorRefusal {
  const fields = readFields(
    bytes,
    0,
    bytes.length,
    3,
    maxDepth,
    "scip-index.document.occurrence",
    maxFields,
  );
  if (!fields.ok) return fields;
  const symbolRead = readString(
    fields.fields.find((f) => f.no === 2),
    WIRE_LEN,
    "scip-index.document.occurrence.symbol",
  );
  if (!symbolRead.ok) return symbolRead;
  const rolesField = fields.fields.find((f) => f.no === 3);
  let symbolRoles = 0;
  if (rolesField !== undefined) {
    if (rolesField.wire !== WIRE_VARINT || rolesField.varint === undefined) {
      return refusal(
        "MALFORMED_SCIP",
        "scip-index.document.occurrence.symbol_roles",
        "symbol_roles has the wrong wire type",
      );
    }
    symbolRoles = Number(rolesField.varint);
  }
  return { ok: true, value: { symbol: symbolRead.value ?? "", symbolRoles } };
}

function decodeSymbolInformation(
  bytes: Uint8Array,
  maxDepth: number,
  path: string,
  maxFields: number,
): { ok: true; value: ParsedSymbolInformation } | ExtractorRefusal {
  const fields = readFields(
    bytes,
    0,
    bytes.length,
    3,
    maxDepth,
    path,
    maxFields,
  );
  if (!fields.ok) return fields;
  const symbolRead = readString(
    fields.fields.find((f) => f.no === 1),
    WIRE_LEN,
    `${path}.symbol`,
  );
  if (!symbolRead.ok) return symbolRead;
  return { ok: true, value: { symbol: symbolRead.value ?? "" } };
}

export type ScipEdgeResult =
  | {
      readonly collected: true;
      readonly edges: EdgeRow[];
      readonly unresolved: UnresolvedRow[];
    }
  | ExtractorRefusal;

export interface ExtractScipOptions {
  readonly now?: () => number;
  readonly start?: number;
  readonly maxMs?: number;
}

function isPythonPath(relativePath: string): boolean {
  const base = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = base.slice(dot + 1).toLowerCase();
  return ext === "py" || ext === "pyi";
}

function arrayOwn(
  record: Record<string, unknown>,
  key: string,
  path: string,
): { ok: true; value: readonly unknown[] } | ExtractorRefusal {
  const read = readOwnProperty(record, key, path);
  if (!read.ok) return read;
  // A proto3 repeated field may be absent; that is empty, not hostile.
  if (read.value === undefined)
    return { ok: true, value: [] as readonly unknown[] };
  if (!Array.isArray(read.value)) {
    return refusal("HOSTILE_INPUT", path, `${key} is not an array`);
  }
  const array = read.value as readonly unknown[];
  let ownCount: number;
  try {
    ownCount = Object.keys(array).length;
  } catch {
    return refusal(
      "HOSTILE_INPUT",
      path,
      `proxy trap threw while reading ${key}`,
    );
  }
  if (ownCount !== array.length) {
    return refusal("HOSTILE_INPUT", path, `${key} is a sparse array`);
  }
  return { ok: true, value: array };
}

/**
 * Extract Python import edges from a decoded SCIP index. A symbol counts as
 * external only when it is listed in `external_symbols`; everything else
 * without a local definition is `unresolved` with reason "not-found".
 */
export function extractScipPythonEdges(
  index: unknown,
  options?: ExtractScipOptions,
): ScipEdgeResult {
  const checkedIndex = validatePlainOptions(index, "scip-index");
  if (!checkedIndex.ok) return checkedIndex;
  const checkedOptions =
    options === undefined
      ? { ok: true as const, value: {} as Record<string, unknown> }
      : validatePlainOptions(options, "scip-edges-options");
  if (!checkedOptions.ok) return checkedOptions;

  // Optional deadline: when the caller injects a clock and a budget, every
  // document pass and the final sort stop at the deadline. Without them the
  // extraction is untimed (the decoder already bounds the index size).
  const optNow = readOwnProperty(
    checkedOptions.value,
    "now",
    "scip-edges-options",
  );
  if (!optNow.ok) return optNow;
  const optStart = readOwnProperty(
    checkedOptions.value,
    "start",
    "scip-edges-options",
  );
  if (!optStart.ok) return optStart;
  const optMaxMs = readOwnProperty(
    checkedOptions.value,
    "maxMs",
    "scip-edges-options",
  );
  if (!optMaxMs.ok) return optMaxMs;
  const clockNow =
    typeof optNow.value === "function"
      ? (optNow.value as () => number)
      : undefined;
  const clockMaxMs =
    typeof optMaxMs.value === "number" ? optMaxMs.value : undefined;
  let clockStart: number | undefined;
  try {
    clockStart =
      clockNow === undefined
        ? undefined
        : typeof optStart.value === "number"
          ? optStart.value
          : clockNow();
  } catch {
    return refusal(
      "HOSTILE_INPUT",
      "scip-edges-options",
      "injected clock threw",
    );
  }
  if (
    (clockMaxMs !== undefined && !Number.isFinite(clockMaxMs)) ||
    (clockStart !== undefined && !Number.isFinite(clockStart))
  ) {
    return refusal(
      "HOSTILE_INPUT",
      "scip-edges-options",
      "deadline options must be finite numbers",
    );
  }
  /** A refusal once the deadline has passed, otherwise undefined. */
  const deadlineRefusal = (): ExtractorRefusal | undefined => {
    if (
      clockNow === undefined ||
      clockMaxMs === undefined ||
      clockStart === undefined
    ) {
      return undefined;
    }
    try {
      if (clockNow() - clockStart > clockMaxMs) {
        return refusal(
          "BOUNDS_EXCEEDED",
          "scip-index",
          "time budget exhausted during edge extraction",
        );
      }
    } catch {
      return refusal(
        "HOSTILE_INPUT",
        "scip-edges-options",
        "injected clock threw",
      );
    }
    return undefined;
  };

  let occurrenceTicks = 0;
  const indexRecord = checkedIndex.value;
  const metadataRead = readOwnProperty(indexRecord, "metadata", "scip-index");
  if (!metadataRead.ok) return metadataRead;
  if (
    metadataRead.value === null ||
    typeof metadataRead.value !== "object" ||
    Array.isArray(metadataRead.value)
  ) {
    return refusal(
      "HOSTILE_INPUT",
      "scip-index.metadata",
      "metadata is not an object",
    );
  }
  const documentsRead = arrayOwn(
    indexRecord,
    "documents",
    "scip-index.documents",
  );
  if (!documentsRead.ok) return documentsRead;
  const externalRead = arrayOwn(
    indexRecord,
    "externalSymbols",
    "scip-index.external_symbols",
  );
  if (!externalRead.ok) return externalRead;

  const externalSymbols = new Set<string>();
  for (const ext of externalRead.value) {
    if (ext === null || typeof ext !== "object" || Array.isArray(ext)) {
      return refusal(
        "HOSTILE_INPUT",
        "scip-index.external_symbols",
        "external symbol is not an object",
      );
    }
    const symRead = readOwnProperty(
      ext as Record<string, unknown>,
      "symbol",
      "scip-index.external_symbols.symbol",
    );
    if (!symRead.ok) return symRead;
    if (typeof symRead.value === "string" && symRead.value !== "") {
      externalSymbols.add(symRead.value);
    }
  }

  const symbolToFile = new Map<string, string>();
  for (const doc of documentsRead.value) {
    const timeUp = deadlineRefusal();
    if (timeUp !== undefined) return timeUp;
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
      return refusal(
        "HOSTILE_INPUT",
        "scip-index.documents",
        "document is not an object",
      );
    }
    const docRecord = doc as Record<string, unknown>;
    const pathRead = readOwnProperty(
      docRecord,
      "relativePath",
      "scip-index.document.relative_path",
    );
    if (!pathRead.ok) return pathRead;
    if (typeof pathRead.value !== "string") {
      return refusal(
        "MALFORMED_SCIP",
        "scip-index.document.relative_path",
        "document relative_path is not a string",
      );
    }
    const check = normalizeSlicePath(pathRead.value);
    if (!check.ok) {
      return refusal(
        "MALFORMED_SCIP",
        "scip-index.document.relative_path",
        `unsafe document path: ${safeEcho(check.reason)}`,
      );
    }
    const occurrencesRead = arrayOwn(
      docRecord,
      "occurrences",
      "scip-index.document.occurrences",
    );
    if (!occurrencesRead.ok) return occurrencesRead;
    const symbolsRead = arrayOwn(
      docRecord,
      "symbols",
      "scip-index.document.symbols",
    );
    if (!symbolsRead.ok) return symbolsRead;
    for (const sym of symbolsRead.value) {
      if (sym === null || typeof sym !== "object" || Array.isArray(sym)) {
        return refusal(
          "HOSTILE_INPUT",
          "scip-index.document.symbols",
          "symbol information is not an object",
        );
      }
      const symRead = readOwnProperty(
        sym as Record<string, unknown>,
        "symbol",
        "scip-index.document.symbols.symbol",
      );
      if (!symRead.ok) return symRead;
      if (
        typeof symRead.value === "string" &&
        symRead.value !== "" &&
        !symbolToFile.has(symRead.value)
      ) {
        symbolToFile.set(symRead.value, pathRead.value);
      }
    }
    for (const occ of occurrencesRead.value) {
      if ((++occurrenceTicks & 0x3ff) === 0) {
        const timeUp = deadlineRefusal();
        if (timeUp !== undefined) return timeUp;
      }
      if (occ === null || typeof occ !== "object" || Array.isArray(occ)) {
        return refusal(
          "HOSTILE_INPUT",
          "scip-index.document.occurrences",
          "occurrence is not an object",
        );
      }
      const occRecord = occ as Record<string, unknown>;
      const symbolRead = readOwnProperty(
        occRecord,
        "symbol",
        "scip-index.document.occurrences.symbol",
      );
      if (!symbolRead.ok) return symbolRead;
      const rolesRead = readOwnProperty(
        occRecord,
        "symbolRoles",
        "scip-index.document.occurrences.symbol_roles",
      );
      if (!rolesRead.ok) return rolesRead;
      if (
        typeof symbolRead.value === "string" &&
        symbolRead.value !== "" &&
        typeof rolesRead.value === "number" &&
        (rolesRead.value & 1) !== 0 &&
        !symbolToFile.has(symbolRead.value)
      ) {
        symbolToFile.set(symbolRead.value, pathRead.value);
      }
    }
  }

  const cmp = compareCodePoint;
  const edgeSet = new Map<string, EdgeRow>();
  const unresolvedSet = new Map<string, UnresolvedRow>();
  for (const doc of documentsRead.value) {
    const timeUp = deadlineRefusal();
    if (timeUp !== undefined) return timeUp;
    const docRecord = doc as Record<string, unknown>;
    const languageRead = readOwnProperty(
      docRecord,
      "language",
      "scip-index.document.language",
    );
    if (!languageRead.ok) return languageRead;
    const pathRead = readOwnProperty(
      docRecord,
      "relativePath",
      "scip-index.document.relative_path",
    );
    if (!pathRead.ok) return pathRead;
    const relativePath = pathRead.value as string;
    const language =
      typeof languageRead.value === "string" ? languageRead.value : "";
    if (language.toLowerCase() !== "python" && !isPythonPath(relativePath)) {
      continue;
    }
    const occurrencesRead = arrayOwn(
      docRecord,
      "occurrences",
      "scip-index.document.occurrences",
    );
    if (!occurrencesRead.ok) return occurrencesRead;
    for (const occ of occurrencesRead.value) {
      if ((++occurrenceTicks & 0x3ff) === 0) {
        const timeUp = deadlineRefusal();
        if (timeUp !== undefined) return timeUp;
      }
      const occRecord = occ as Record<string, unknown>;
      const symbolRead = readOwnProperty(
        occRecord,
        "symbol",
        "scip-index.document.occurrences.symbol",
      );
      if (!symbolRead.ok) return symbolRead;
      const rolesRead = readOwnProperty(
        occRecord,
        "symbolRoles",
        "scip-index.document.occurrences.symbol_roles",
      );
      if (!rolesRead.ok) return rolesRead;
      const symbol = symbolRead.value;
      const roles = rolesRead.value;
      if (
        typeof symbol !== "string" ||
        symbol === "" ||
        symbol.startsWith("local ") ||
        typeof roles !== "number" ||
        (roles & 1) !== 0
      ) {
        continue;
      }
      const target = symbolToFile.get(symbol);
      if (target === relativePath) {
        // The symbol is defined in this same file: an ordinary local
        // reference is neither an edge nor a contract violation.
      } else if (target !== undefined) {
        const key = `${relativePath}\u0000${target}\u0000${symbol}`;
        if (!edgeSet.has(key)) {
          edgeSet.set(key, {
            from: relativePath,
            to: target,
            specifier: symbol,
          });
        }
      } else if (externalSymbols.has(symbol)) {
        // External by explicit listing: neither an edge nor unresolved.
      } else {
        const key = `${relativePath}\u0000${symbol}`;
        if (!unresolvedSet.has(key)) {
          unresolvedSet.set(key, {
            from: relativePath,
            specifier: symbol,
            reason: "not-found",
          });
        }
      }
    }
  }

  const lateRefusal = deadlineRefusal();
  if (lateRefusal !== undefined) return lateRefusal;
  const edges = [...edgeSet.values()].sort(
    (a, b) =>
      cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.specifier, b.specifier),
  );
  const unresolved = [...unresolvedSet.values()].sort(
    (a, b) =>
      cmp(a.from, b.from) ||
      cmp(a.specifier, b.specifier) ||
      cmp(a.reason, b.reason),
  );
  const sortedRefusal = deadlineRefusal();
  if (sortedRefusal !== undefined) return sortedRefusal;
  return { collected: true, edges, unresolved };
}
