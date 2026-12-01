/**
 * `ImportEdgeExtractorPort`: the hexagonal port in front of every import-edge
 * extraction pass (`hexagen observe`). The existing TypeScript lexical pass and
 * the offline Python SCIP adapter both plug in behind it, so `observe` never
 * knows which extractor produced the edges.
 *
 * Every failure path is a typed refusal. An unknown state is never treated as
 * success; nothing here throws across the port boundary.
 */

import type { EdgeRow, UnresolvedRow } from "./pass.js";
import { types } from "node:util";

export type ExtractorErrorCode =
  | "HOSTILE_INPUT"
  | "MALFORMED_SCIP"
  | "UNSUPPORTED_VERSION"
  | "BOUNDS_EXCEEDED"
  | "UNSUPPORTED_TYPE";

export interface ExtractorRefusal {
  /** Discriminant so `if (!x.ok)` narrows the result unions. */
  readonly ok?: false;
  readonly collected: false;
  readonly code: ExtractorErrorCode;
  readonly path: string;
  readonly reason: string;
}

/** Explicit per-extension coverage a extractor reports for its walked files. */
export type ExtractorCoverageStatus = "covered" | "partial" | "none";

/** Per-extension coverage map: extension ("py") -> status. */
export type ExtractorLanguageCoverage = Readonly<
  Record<string, ExtractorCoverageStatus>
>;

/** Hard cap on the number of entries in a `coverage` map. */
export const MAX_COVERAGE_ENTRIES = 64;

/**
 * Hard cap on the length of a single `coverage` key: a hostile extractor can
 * supply an arbitrarily long key, which must never reach an error message or
 * downstream report unbounded.
 */
export const MAX_COVERAGE_KEY_LENGTH = 128;

export interface ExtractorSuccess {
  readonly collected: true;
  readonly readExtensions: ReadonlySet<string>;
  readonly coverage: ExtractorLanguageCoverage;
  readonly edges: EdgeRow[];
  readonly unresolved: UnresolvedRow[];
}

export type ImportEdgeExtractorResult = ExtractorSuccess | ExtractorRefusal;

export interface ImportEdgeExtractorInput {
  readonly root: string;
  /** Repo-relative walked files. */
  readonly files: readonly string[];
  readonly packages: readonly {
    readonly name: string;
    readonly root: string;
  }[];
  readonly maxFiles: number;
  readonly maxBytes: number;
  readonly maxMs: number;
  readonly now: () => number;
  readonly start: number;
  readonly notes: string[];
  /** Per-file read limit; a test seam, not a flag. */
  readonly maxFileBytes?: number;
}

export interface ImportEdgeExtractorPort {
  readonly id: string;
  readonly readExtensions: ReadonlySet<string>;
  extract(input: ImportEdgeExtractorInput): Promise<ImportEdgeExtractorResult>;
  /** Optional health/preflight hook; if invoked when absent, return UNSUPPORTED_TYPE. */
  preflight?: () => Promise<{ ok: true } | ExtractorRefusal>;
}

/** Keys a hostile payload uses to reach prototype chains. */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Plain-object validation for untrusted option bags. Rejects null, non-objects,
 * arrays, forbidden own keys and accessor properties (a throwing getter must
 * never fire). Reads every expected own property through
 * `Object.getOwnPropertyDescriptor` inside `try/catch`.
 */
export function validatePlainOptions(
  raw: unknown,
  label: string,
): { ok: true; value: Record<string, unknown> } | ExtractorRefusal {
  const refuse = (reason: string): ExtractorRefusal => ({
    collected: false,
    code: "HOSTILE_INPUT",
    path: label,
    reason,
  });
  if (raw === null || raw === undefined) {
    return refuse(`expected an options object, got ${String(raw)}`);
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return refuse(
      `expected a plain options object, got ${Array.isArray(raw) ? "array" : typeof raw}`,
    );
  }
  const record = raw as Record<string, unknown>;
  let names: string[];
  try {
    names = Object.getOwnPropertyNames(record);
  } catch {
    return refuse("proxy trap threw while reading option keys");
  }
  for (const name of names) {
    if (FORBIDDEN_KEYS.has(name)) {
      return refuse(`forbidden option key: ${name}`);
    }
  }
  return { ok: true, value: record };
}

/**
 * Reads one own property safely: accessor descriptors (with a getter or
 * setter) and throwing getters are refused, everything else is returned.
 */
export function readOwnProperty(
  record: Record<string, unknown>,
  key: string,
  path: string,
): { ok: true; value: unknown } | ExtractorRefusal {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(record, key);
  } catch {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path,
      reason: `proxy trap threw while reading "${key}"`,
    };
  }
  if (descriptor === undefined) return { ok: true, value: undefined };
  if (descriptor.get !== undefined || descriptor.set !== undefined) {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path,
      reason: `accessor property "${key}" is not a plain value`,
    };
  }
  let value: unknown;
  try {
    value = record[key];
  } catch {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path,
      reason: `reading "${key}" threw`,
    };
  }
  return { ok: true, value };
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return (
    raw !== null &&
    raw !== undefined &&
    typeof raw === "object" &&
    !Array.isArray(raw)
  );
}

/**
 * Invoke a port through the port boundary: both sides validated, the optional
 * `preflight` honoured when present, and any thrown error converted into a
 * typed refusal. A port without `extract`, or with a non-function/throwing
 * `preflight`, is refused as `UNSUPPORTED_TYPE`.
 */
export async function extractEdgesWithPort(
  port: unknown,
  input: unknown,
): Promise<ImportEdgeExtractorResult> {
  if (!isPlainObject(port) && typeof port !== "function") {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path: "extractor-port",
      reason: "port is null, undefined, an array or not an object",
    };
  }
  const checkedInput = validatePlainOptions(input, "extractor-input");
  if (!checkedInput.ok) return checkedInput;
  const portRecord = port as Record<string, unknown>;
  const idRead = readOwnProperty(portRecord, "id", "extractor-port");
  if (!idRead.ok) return idRead;
  const portId = typeof idRead.value === "string" ? idRead.value : "port";
  const extractRead = readOwnProperty(portRecord, "extract", "extractor-port");
  if (!extractRead.ok) return extractRead;
  if (typeof extractRead.value !== "function") {
    return {
      collected: false,
      code: "UNSUPPORTED_TYPE",
      path: portId,
      reason: "port is missing the extract method",
    };
  }
  const preflightRead = readOwnProperty(
    portRecord,
    "preflight",
    "extractor-port",
  );
  if (!preflightRead.ok) return preflightRead;
  if (preflightRead.value !== undefined) {
    if (typeof preflightRead.value !== "function") {
      return {
        collected: false,
        code: "UNSUPPORTED_TYPE",
        path: portId,
        reason: "port preflight is present but not a function",
      };
    }
    const preflight = preflightRead.value as () => Promise<
      { ok: true } | ExtractorRefusal
    >;
    try {
      const health = await preflight.call(port);
      if (health && typeof health === "object" && "ok" in health) {
        if (!health.ok) return health;
      } else {
        return {
          collected: false,
          code: "UNSUPPORTED_TYPE",
          path: portId,
          reason: "port preflight returned an unusable result",
        };
      }
    } catch (e) {
      return {
        collected: false,
        code: "UNSUPPORTED_TYPE",
        path: portId,
        reason: `port preflight threw: ${safeThrowable(e)}`,
      };
    }
  }
  try {
    const extract = extractRead.value as (
      this: unknown,
      input: ImportEdgeExtractorInput,
    ) => Promise<ImportEdgeExtractorResult>;
    const result = await extract.call(port, checkedInput.value as never);
    const checked = validatePortResult(result, portId);
    if (checked.ok) return checked.value;
    return checked;
  } catch (e) {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path: portId,
      reason: `port extract threw: ${safeThrowable(e)}`,
    };
  }
}

/**
 * Validates a result returned through the port boundary. A success must be a
 * real `ExtractorSuccess`: a `true` discriminant, a `Set` of read extensions
 * and dense arrays of well-formed edge and unresolved rows. A refusal must
 * carry string `code`, `path` and `reason`. Anything else is refused as
 * `UNSUPPORTED_TYPE` — a malformed "success" must never reach `observe`.
 */
function validatePortResult(
  result: unknown,
  portId: string,
): { ok: true; value: ImportEdgeExtractorResult } | ExtractorRefusal {
  const unusable = (why: string): ExtractorRefusal => ({
    collected: false,
    code: "UNSUPPORTED_TYPE",
    path: portId,
    reason: `port extract returned an unusable result: ${why}`,
  });
  if (!isPlainObject(result)) {
    return unusable("not an object");
  }
  const collectedRead = readOwnProperty(
    result,
    "collected",
    "extractor-result",
  );
  if (!collectedRead.ok) return unusable("unreadable collected discriminant");
  if (collectedRead.value === false) {
    const codeRead = readOwnProperty(result, "code", "extractor-result");
    if (!codeRead.ok || typeof codeRead.value !== "string") {
      return unusable("refusal without a string code");
    }
    const pathRead = readOwnProperty(result, "path", "extractor-result");
    if (!pathRead.ok || typeof pathRead.value !== "string") {
      return unusable("refusal without a string path");
    }
    const reasonRead = readOwnProperty(result, "reason", "extractor-result");
    if (!reasonRead.ok || typeof reasonRead.value !== "string") {
      return unusable("refusal without a string reason");
    }
    return { ok: true, value: result as unknown as ExtractorRefusal };
  }
  if (collectedRead.value !== true) {
    return unusable("collected is neither true nor false");
  }
  const extensionsRead = readOwnProperty(
    result,
    "readExtensions",
    "extractor-result",
  );
  if (!extensionsRead.ok || !(extensionsRead.value instanceof Set)) {
    return unusable("readExtensions is not a Set");
  }
  const edgesRead = readOwnProperty(result, "edges", "extractor-result");
  if (
    !edgesRead.ok ||
    !isDenseArrayOfRows(edgesRead.value, ["from", "to", "specifier"])
  ) {
    return unusable("edges is not a dense array of edge rows");
  }
  const unresolvedRead = readOwnProperty(
    result,
    "unresolved",
    "extractor-result",
  );
  if (
    !unresolvedRead.ok ||
    !isDenseArrayOfRows(unresolvedRead.value, ["from", "specifier", "reason"])
  ) {
    return unusable("unresolved is not a dense array of unresolved rows");
  }
  // Coverage is REQUIRED on a success: an extractor must state, per walked
  // extension, whether every file was read — an absent map collapses the
  // unknown state into an empty edge set, which is exactly what the port
  // exists to prevent.
  const coverageRead = readOwnProperty(result, "coverage", "extractor-result");
  if (!coverageRead.ok) {
    return coverageRead.code === "HOSTILE_INPUT"
      ? coverageRead
      : unusable("coverage is unreadable");
  }
  const coverageValue = coverageRead.value;
  if (
    coverageValue === null ||
    typeof coverageValue !== "object" ||
    Array.isArray(coverageValue)
  ) {
    return unusable("coverage is not a plain object");
  }
  // Trusted Proxy detection first: a non-throwing Proxy must never reach the
  // key-enumeration step below, whose ownKeys and descriptor traps would run
  // on hostile code during validation.
  let proxyHit: boolean;
  try {
    proxyHit = types.isProxy(coverageValue);
  } catch {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path: portId,
      reason: "proxy detection threw while validating coverage",
    };
  }
  if (proxyHit) {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path: portId,
      reason: "coverage is a Proxy, not a plain object",
    };
  }
  // Only plain objects (prototype `Object.prototype` or `null`) are accepted:
  // a class instance or Date carries state the port never validated.
  let prototype: unknown;
  try {
    prototype = Object.getPrototypeOf(coverageValue);
  } catch {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path: portId,
      reason: "prototype inspection threw while validating coverage",
    };
  }
  if (prototype !== Object.prototype && prototype !== null) {
    return unusable("coverage is not a plain object");
  }
  const coverageRecord = coverageValue as Record<string, unknown>;
  let coverageNames: string[];
  try {
    coverageNames = Object.getOwnPropertyNames(coverageRecord);
  } catch {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path: portId,
      reason: "proxy trap threw while reading coverage keys",
    };
  }
  if (coverageNames.length > MAX_COVERAGE_ENTRIES) {
    return unusable(
      `coverage exceeds MAX_COVERAGE_ENTRIES (${MAX_COVERAGE_ENTRIES})`,
    );
  }
  const coverage: Record<string, ExtractorCoverageStatus> = {};
  for (const name of coverageNames) {
    // Bound the key before anything else: a hostile key must never reach
    // error text or downstream output unbounded.
    if (name.length > MAX_COVERAGE_KEY_LENGTH) {
      return {
        collected: false,
        code: "HOSTILE_INPUT",
        path: portId,
        reason: `coverage key exceeds MAX_COVERAGE_KEY_LENGTH (${MAX_COVERAGE_KEY_LENGTH})`,
      };
    }
    if (FORBIDDEN_KEYS.has(name)) {
      return {
        collected: false,
        code: "HOSTILE_INPUT",
        path: portId,
        reason: "coverage has a forbidden key",
      };
    }
    if (name === "") {
      return unusable("coverage has an empty extension key");
    }
    const statusRead = readOwnProperty(
      coverageRecord,
      name,
      "extractor-result.coverage",
    );
    if (!statusRead.ok) {
      return statusRead.code === "HOSTILE_INPUT"
        ? statusRead
        : unusable("coverage status is unreadable");
    }
    if (
      statusRead.value !== "covered" &&
      statusRead.value !== "partial" &&
      statusRead.value !== "none"
    ) {
      // The refusal names the field and the allowed statuses only — the
      // untrusted key is never echoed into the reason.
      return unusable('coverage status is not "covered", "partial" or "none"');
    }
    coverage[name] = statusRead.value;
  }
  // Reassemble the result explicitly from only the fields validated above:
  // object spread would invoke getters on any unvalidated extra property,
  // so hostile accessors must never be copied through.
  return {
    ok: true,
    value: {
      collected: collectedRead.value,
      readExtensions: extensionsRead.value,
      edges: edgesRead.value,
      unresolved: unresolvedRead.value,
      coverage,
    } as unknown as ExtractorSuccess,
  };
}

function isDenseArrayOfRows(
  value: unknown,
  fields: readonly string[],
): boolean {
  if (!Array.isArray(value)) return false;
  if (Object.keys(value).length !== value.length) return false;
  for (const row of value) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      return false;
    }
    for (const field of fields) {
      const read = readOwnProperty(
        row as Record<string, unknown>,
        field,
        "extractor-result",
      );
      if (!read.ok || typeof read.value !== "string") return false;
    }
  }
  return true;
}

function safeThrowable(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
