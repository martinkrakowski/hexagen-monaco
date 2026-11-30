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

export interface ExtractorSuccess {
  readonly collected: true;
  readonly readExtensions: ReadonlySet<string>;
  readonly edges: EdgeRow[];
  readonly unresolved: UnresolvedRow[];
}

export type ImportEdgeExtractorResult =
  | ExtractorSuccess
  | ExtractorRefusal;

export interface ImportEdgeExtractorInput {
  readonly root: string;
  /** Repo-relative walked files. */
  readonly files: readonly string[];
  readonly packages: readonly { readonly name: string; readonly root: string }[];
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
    if (isPlainObject(result) && "collected" in result) {
      return result as ImportEdgeExtractorResult;
    }
    return {
      collected: false,
      code: "UNSUPPORTED_TYPE",
      path: portId,
      reason: "port extract returned an unusable result",
    };
  } catch (e) {
    return {
      collected: false,
      code: "HOSTILE_INPUT",
      path: portId,
      reason: `port extract threw: ${safeThrowable(e)}`,
    };
  }
}

function safeThrowable(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
