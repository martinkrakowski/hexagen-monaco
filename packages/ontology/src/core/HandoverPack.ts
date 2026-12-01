// packages/ontology/src/core/HandoverPack.ts
//
// HXO29: deterministic handover-pack manifest building and restore
// verification. A `HandoverPack` binds a validated ontology document, the
// emitted target files, the embedded certification certificates, and the
// operations runbook into a single byte-stable manifest whose `pack_digest`
// covers every other field. `verifyHandoverRestore` compares a restored
// target (reported by a caller-supplied `RestoreCheckPort`) against the
// manifest and NEVER reports partial success: the status is `verified` only
// when the missing, extra, and changed lists are ALL empty.
//
// The engagement environment (`deploy/engagement`, HXO32) is the restore
// target conceptually but is outside this unit: no `fs`, SSH, or network
// code lives in `core/`.
//
// TRUST MODEL (binding): digests are computed with a caller-injected
// `DigestFn` and the restore port is caller-supplied, so a `verified` report
// means ONLY that the restored digest map matches the manifest byte-for-byte
// under those ports. It is not an authenticity or trust decision.
//
// Zero `node:*`, filesystem, or network imports: this module is pure domain
// logic. No exported function throws — every refusal is a
// `Result<T, OntologyCodecError>`.

import {
  err,
  isValidated,
  ok,
  OntologyCodecError,
  validatedBrand,
  type IsProxyDetector,
  type OntologyDocument,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import type { EmittedFile } from "./TargetEmitterPort.js";
import {
  compareCodePoint,
  normalizeOntologyAst,
  proxyGate,
  readBoundedString,
  readDenseArray,
  readOwnDataProperty,
  readPlainObject,
  safeEcho,
  serializeOntologyAst,
} from "./OntologyCodec.js";
import {
  buildClock,
  checkBudget,
  refusePollutingOwnKeys,
  type DecodeClock,
} from "./LinkProposals.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";
import {
  MAX_CERTIFICATE_CHECKS,
  MAX_DIGEST_LENGTH,
  type CertificationCertificate,
  type CertificateCheckRecord,
  type DigestFn,
} from "./CertificationCertificate.js";

// ---------------------------------------------------------------------------
// Constants & bounds
// ---------------------------------------------------------------------------

/** Hard cap on the number of emitted files a handover pack may carry. */
export const MAX_HANDOVER_FILES = 256;

/** Hard cap on the number of embedded certification certificates. */
export const MAX_HANDOVER_CERTIFICATES = 64;

/** Longest runbook string accepted in a handover pack. */
export const MAX_RUNBOOK_BYTES = 65_536;

/** Wall-clock budget for a handover-pack operation (build or verify). */
export const MAX_HANDOVER_BUDGET_MS = 2_000;

/** Longest single emitted-file content accepted (characters). */
export const MAX_HANDOVER_CONTENT_BYTES = 1_000_000;

// ---------------------------------------------------------------------------
// Types & ports
// ---------------------------------------------------------------------------

/** One manifest entry: an emitted file path and its content digest. */
export interface HandoverFileEntry {
  readonly path: string;
  readonly digest: string;
}

/**
 * The deterministic handover manifest. `pack_digest` covers the canonical
 * serialisation of every other field (the pack body WITHOUT `pack_digest`).
 */
export interface HandoverPack {
  readonly schema_version: "1.0";
  readonly ontology_digest: string;
  readonly runbook_digest: string;
  readonly runbook: string;
  readonly files: readonly HandoverFileEntry[];
  readonly certificates: readonly CertificationCertificate[];
  readonly pack_digest: string;
}

/** One restored-file digest reported by the restore check port. */
export interface RestoredFileDigest {
  readonly path: string;
  readonly digest: string;
}

/**
 * Caller-supplied restore check port: returns the `{ path, digest }` entries
 * observed on the restored target, either directly or as a `Result`. The
 * core never touches the filesystem itself.
 */
export type RestoreCheckPort = () =>
  | readonly RestoredFileDigest[]
  | Result<readonly RestoredFileDigest[], OntologyCodecError>;

/** One file whose restored digest differs from the manifest. */
export interface HandoverRestoreMismatch {
  readonly path: string;
  readonly expected_digest: string;
  readonly actual_digest: string;
}

/**
 * The restore report. `status` is `"verified"` ONLY when `missing`, `extra`,
 * and `changed` are ALL empty — never partial success.
 */
export interface HandoverRestoreReport {
  readonly schema_version: "1.0";
  readonly status: "verified" | "mismatch";
  readonly missing: readonly string[];
  readonly extra: readonly string[];
  readonly changed: readonly HandoverRestoreMismatch[];
}

export interface BuildHandoverPackOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
  /** Injected digest port; REQUIRED. */
  readonly digest: DigestFn;
  /** Injected monotone clock for the operation budget (optional). */
  readonly now?: () => number;
}

export interface VerifyHandoverRestoreOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
  /** Injected monotone clock for the operation budget (optional). */
  readonly now?: () => number;
}

export interface SerializeHandoverOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
}

// ---------------------------------------------------------------------------
// Options validation (mirrors CertificationCertificate.validateOptions)
// ---------------------------------------------------------------------------

interface ValidatedHandoverOptions {
  readonly isProxy: IsProxyDetector;
  readonly digest: DigestFn | undefined;
  readonly clock: DecodeClock | undefined;
}

/**
 * Validate the injected `options` bag of a handover entry point: the bag must
 * be a plain non-null object (never `undefined` — `isProxy` is REQUIRED), its
 * known fields are read through own descriptors only (accessors and throwing
 * reflection are refused), polluting keys are refused, `isProxy` must be a
 * function, `digest` must be a function when the entry point needs one, and
 * an optional `now` clock is wrapped and bounds-checked.
 */
function validateHandoverOptions(
  options: unknown,
  path: string,
  requireDigest: boolean,
): Result<ValidatedHandoverOptions> {
  // NOTE: `Array.isArray` can itself throw on a hostile input (a revoked
  // Proxy), so it runs inside try/catch and must never precede the error
  // return — the no-throw contract holds for every hostile input.
  if (
    options === null ||
    options === undefined ||
    typeof options !== "object"
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain object with a function isProxy detector, got ${
          options === null
            ? "null"
            : options === undefined
              ? "undefined"
              : typeof options
        }`,
      ),
    );
  }
  let optionsIsArray = false;
  try {
    optionsIsArray = Array.isArray(options);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} could not be inspected (array check threw on a hostile Proxy)`,
      ),
    );
  }
  if (optionsIsArray) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain object with a function isProxy detector, got an array`,
      ),
    );
  }
  const bag = options as object;
  const polluting = refusePollutingOwnKeys(bag, path);
  if (!polluting.success) return polluting;
  // Read the `isProxy` data descriptor FIRST (safely — reflection is wrapped),
  // so the detector itself can gate the bag before ANY further reflection: a
  // transparent Proxy carrying plausible own fields must never pass.
  let isProxy: unknown;
  {
    let isProxyDesc: PropertyDescriptor | undefined;
    try {
      isProxyDesc = Object.getOwnPropertyDescriptor(bag, "isProxy");
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while reading "isProxy" at ${path}`,
        ),
      );
    }
    if (isProxyDesc !== undefined) {
      if ("get" in isProxyDesc || "set" in isProxyDesc) {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            path,
            `field "isProxy" of ${path} is an accessor (getters are never invoked)`,
          ),
        );
      }
      isProxy = isProxyDesc.value;
    }
  }
  if (typeof isProxy !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.isProxy must be a function Proxy detector`,
      ),
    );
  }
  // Proxy gate on the options bag BEFORE reading any other field: the
  // detector (or a throwing detector, treated as a refusal) rejects a
  // transparent Proxy masquerading as a plain options object.
  const optionsGate = proxyGate(bag, path, isProxy as IsProxyDetector);
  if (optionsGate) return err(optionsGate);
  let digest: unknown;
  let now: unknown;
  for (const key of ["digest", "now"] as const) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while reading "${key}" at ${path}`,
        ),
      );
    }
    if (desc === undefined) continue;
    if ("get" in desc || "set" in desc) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `field "${key}" of ${path} is an accessor (getters are never invoked)`,
        ),
      );
    }
    if (key === "digest") digest = desc.value;
    else now = desc.value;
  }
  if (requireDigest && typeof digest !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.digest must be a function digest port`,
      ),
    );
  }
  if (now !== undefined && typeof now !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.now must be a function clock when provided`,
      ),
    );
  }
  let clock: DecodeClock | undefined;
  if (typeof now === "function") {
    const clockResult = buildClock(now as () => number);
    if (!clockResult.success) return clockResult;
    clock = clockResult.value;
  }
  return ok({
    isProxy: isProxy as IsProxyDetector,
    digest: typeof digest === "function" ? (digest as DigestFn) : undefined,
    clock,
  });
}

// ---------------------------------------------------------------------------
// Document validation (mirrors CertificationCertificate.validateDoc)
// ---------------------------------------------------------------------------

/**
 * Validate `doc` at the trust boundary: a Proxy gate BEFORE any reflection,
 * the module-private registry check (`isValidated` — the symbol brand alone
 * is forgeable), the wrapper's own data descriptors (an accessor `value` is
 * refused, so a getter is never invoked), and finally a pass through
 * `normalizeOntologyAst` to the canonical, byte-stable form.
 */
function validateDoc(
  doc: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<Validated<OntologyDocument>> {
  if (doc === null || typeof doc !== "object") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `expected a validated ontology document at ${path}, got ${
          doc === null ? "null" : typeof doc
        }`,
      ),
    );
  }
  // The Proxy gate runs BEFORE any reflection — `Array.isArray` itself can
  // throw on a revoked Proxy, so the injected detector must get the first
  // chance to refuse the input, and the array check runs inside try/catch.
  const gate = proxyGate(doc, path, isProxy);
  if (gate) return err(gate);
  let docIsArray = false;
  try {
    docIsArray = Array.isArray(doc);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} could not be inspected (array check threw on a hostile Proxy)`,
      ),
    );
  }
  if (docIsArray) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `expected a validated ontology document at ${path}, got an array`,
      ),
    );
  }
  if (!isValidated(doc)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} is not a validated ontology document (failed the registry check)`,
      ),
    );
  }
  let brandDesc: PropertyDescriptor | undefined;
  try {
    brandDesc = Object.getOwnPropertyDescriptor(doc, validatedBrand);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading the validated brand at ${path}`,
      ),
    );
  }
  if (!brandDesc || "get" in brandDesc || "set" in brandDesc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} is missing the validated brand (or it is an accessor)`,
      ),
    );
  }
  if (brandDesc.value !== "OntologyAst") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} carries a forged validated brand`,
      ),
    );
  }
  let valueDesc: PropertyDescriptor | undefined;
  try {
    valueDesc = Object.getOwnPropertyDescriptor(doc, "value");
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading the wrapper value at ${path}`,
      ),
    );
  }
  if (!valueDesc || "get" in valueDesc || "set" in valueDesc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.value is missing or an accessor (getters are never invoked)`,
      ),
    );
  }
  try {
    return ok(normalizeOntologyAst(doc as Validated<OntologyDocument>));
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `normalisation threw at ${path}: ${safeEcho(cause)}`,
      ),
    );
  }
}

/**
 * Read the `message` of an untrusted error value WITHOUT any property
 * access on the value itself. The error came out of a hostile port's
 * `Result`, so it may be a Proxy or carry a `message` getter whose side
 * effects would otherwise run the moment it is read — the surrounding
 * `try/catch` only stops a throw, not the side effect. Therefore:
 * fail-closed Proxy gate on the error value first, then read `message`
 * ONLY from an own string-valued data descriptor; accessor descriptors,
 * inherited getters, and hostile reflection all yield the fallback
 * `"unknown error"`.
 */
function readErrorMessage(
  error: unknown,
  isProxy: IsProxyDetector,
  path: string,
): string {
  if (error === null || typeof error !== "object") return "unknown error";
  const gate = proxyGate(error, path, isProxy);
  if (gate) return "unknown error";
  let desc: PropertyDescriptor | undefined;
  let reflectionThrew = false;
  try {
    desc = Object.getOwnPropertyDescriptor(error, "message");
  } catch {
    reflectionThrew = true;
  }
  if (reflectionThrew || desc === undefined) return "unknown error";
  if ("get" in desc || "set" in desc) return "unknown error";
  const value: unknown = desc.value;
  return typeof value === "string" ? value : "unknown error";
}

// ---------------------------------------------------------------------------
// Digest port
// ---------------------------------------------------------------------------

/** Invoke the injected digest port safely and validate its output. */
function runDigest(
  digest: DigestFn,
  canonicalInput: string,
  path: string,
  isProxy: IsProxyDetector,
): Result<string> {
  let out: unknown;
  try {
    out = digest(canonicalInput);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "digest",
        `the injected digest port threw on the canonical input at ${path}`,
      ),
    );
  }
  if (out !== null && typeof out === "object") {
    // Fail-closed Proxy gate on the port's returned object BEFORE any
    // descriptor inspection: a transparent Proxy shaped like a
    // `{ success: true, value }` Result must be refused, not accepted.
    const gate = proxyGate(out, "digest", isProxy);
    if (gate) return err(gate);
    // Inspect the Result-shaped return value with own data descriptors ONLY,
    // inside a try/catch: a throwing getter or a hostile proxy must never let
    // an exception escape runDigest (the no-throw contract of every exported
    // function).
    let success: unknown;
    let value: unknown;
    let error: unknown;
    let reflectionThrew = false;
    try {
      const successDesc = Object.getOwnPropertyDescriptor(out, "success");
      success =
        successDesc === undefined ||
        "get" in successDesc ||
        "set" in successDesc
          ? undefined
          : successDesc.value;
      const valueDesc = Object.getOwnPropertyDescriptor(out, "value");
      value =
        valueDesc === undefined || "get" in valueDesc || "set" in valueDesc
          ? undefined
          : valueDesc.value;
      const errorDesc = Object.getOwnPropertyDescriptor(out, "error");
      error =
        errorDesc === undefined || "get" in errorDesc || "set" in errorDesc
          ? undefined
          : errorDesc.value;
    } catch {
      reflectionThrew = true;
    }
    if (reflectionThrew) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "digest",
          `reflection threw while inspecting the digest port result at ${path}`,
        ),
      );
    }
    if (success === false) {
      const message = readErrorMessage(error, isProxy, path);
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          "digest",
          `the injected digest port refused the canonical input at ${path}: ${safeEcho(message)}`,
        ),
      );
    }
    if (success === true) {
      out = value;
    }
  }
  if (typeof out !== "string" || out.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "digest",
        `the injected digest port returned ${out === "" ? "an empty string" : typeof out} at ${path}`,
      ),
    );
  }
  if (out.length > MAX_DIGEST_LENGTH) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "digest",
        `digest at ${path} has ${out.length} characters, exceeding MAX_DIGEST_LENGTH (${MAX_DIGEST_LENGTH})`,
      ),
    );
  }
  return ok(out);
}

// ---------------------------------------------------------------------------
// Path, string, and entry decoding
// ---------------------------------------------------------------------------

/**
 * Validate one untrusted relative file path: a non-empty bounded string with
 * no NUL, no leading `/`, and no `..` segment (path traversal).
 */
function validateHandoverPath(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<string> {
  const str = readBoundedString(raw, path, isProxy);
  if (!str.success) return str;
  const value = str.value;
  if (value.includes("\0")) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `file path at ${path} contains a NUL character`,
      ),
    );
  }
  if (value.startsWith("/")) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `file path at ${path} is absolute (a leading "/" is refused)`,
      ),
    );
  }
  // Windows path semantics are refused platform-independently: a backslash
  // is a separator (and `..\` is traversal) for Windows consumers, a drive
  // prefix (`C:\` / `C:/`) and a UNC or double-slash prefix are absolute.
  if (value.includes("\\")) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `file path at ${path} contains a Windows separator "\\"`,
      ),
    );
  }
  if (/^[A-Za-z]:/.test(value)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `file path at ${path} is a Windows drive-absolute path`,
      ),
    );
  }
  if (value.startsWith("//")) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `file path at ${path} is a UNC absolute path (leading "//")`,
      ),
    );
  }
  for (const segment of value.split("/")) {
    if (segment === "..") {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          path,
          `file path at ${path} contains a ".." traversal segment`,
        ),
      );
    }
  }
  return ok(value);
}

/** Read a bounded string that may be empty (content / runbook). */
function readBoundedText(
  raw: unknown,
  maxLen: number,
  what: string,
  path: string,
): Result<string> {
  if (typeof raw !== "string") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `expected a string ${what} at ${path}, got ${raw === null ? "null" : typeof raw}`,
      ),
    );
  }
  if (raw.length > maxLen) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `${what} at ${path} has ${raw.length} characters, exceeding the bound ${maxLen}`,
      ),
    );
  }
  return ok(raw);
}

/** Read a bounded, non-empty digest string (<= MAX_DIGEST_LENGTH). */
function readBoundedDigest(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<string> {
  const str = readBoundedString(raw, path, isProxy);
  if (!str.success) return str;
  if (str.value.length > MAX_DIGEST_LENGTH) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `digest at ${path} has ${str.value.length} characters, exceeding MAX_DIGEST_LENGTH (${MAX_DIGEST_LENGTH})`,
      ),
    );
  }
  return ok(str.value);
}

/** Decode one untrusted `EmittedFile` through own descriptors only. */
function decodeEmittedFile(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<EmittedFile> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, path);
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 4, path, isProxy);
  if (!plain.success) return plain;
  const expected = ["content", "path"].sort(compareCodePoint);
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== expected.length ||
    keys.some((key, i) => key !== expected[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `emitted file at ${path} must carry exactly the keys ${expected.join(", ")}`,
      ),
    );
  }
  const pathRaw = readOwnDataProperty(raw, "path", `${path}.path`, isProxy);
  if (!pathRaw.success) return pathRaw;
  const filePath = validateHandoverPath(pathRaw.value, `${path}.path`, isProxy);
  if (!filePath.success) return filePath;
  const contentRaw = readOwnDataProperty(
    raw,
    "content",
    `${path}.content`,
    isProxy,
  );
  if (!contentRaw.success) return contentRaw;
  const content = readBoundedText(
    contentRaw.value,
    MAX_HANDOVER_CONTENT_BYTES,
    "file content",
    `${path}.content`,
  );
  if (!content.success) return content;
  return ok({ path: filePath.value, content: content.value });
}

/** Decode the untrusted `files` array, refusing duplicate paths. */
function decodeFiles(
  files: unknown,
  isProxy: IsProxyDetector,
): Result<readonly EmittedFile[]> {
  const arr = readDenseArray(files, MAX_HANDOVER_FILES, "files", isProxy);
  if (!arr.success) return arr;
  const seen = new Set<string>();
  const out: EmittedFile[] = [];
  for (let i = 0; i < arr.value.length; i++) {
    const decoded = decodeEmittedFile(arr.value[i], `files[${i}]`, isProxy);
    if (!decoded.success) return decoded;
    if (seen.has(decoded.value.path)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `files[${i}].path`,
          `duplicate file path at files[${i}].path`,
        ),
      );
    }
    seen.add(decoded.value.path);
    out.push(decoded.value);
  }
  return ok(out);
}

// ---------------------------------------------------------------------------
// Certificate decoding
// ---------------------------------------------------------------------------

/** Decode one untrusted embedded certificate through own descriptors only. */
function decodeCertificateEntry(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<CertificationCertificate> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, path);
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 8, path, isProxy);
  if (!plain.success) return plain;
  const expected = [
    "certificate_digest",
    "checks",
    "element",
    "element_digest",
    "ontology_digest",
    "schema_version",
  ].sort(compareCodePoint);
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== expected.length ||
    keys.some((key, i) => key !== expected[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `certificate at ${path} must carry exactly the keys ${expected.join(", ")}`,
      ),
    );
  }
  const versionRaw = readOwnDataProperty(
    raw,
    "schema_version",
    `${path}.schema_version`,
    isProxy,
  );
  if (!versionRaw.success) return versionRaw;
  const version = readBoundedString(
    versionRaw.value,
    `${path}.schema_version`,
    isProxy,
  );
  if (!version.success) return version;
  if (version.value !== "1.0") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.schema_version`,
        `unsupported certificate schema_version ${safeEcho(version.value)} at ${path}`,
      ),
    );
  }
  const digests: Record<string, string> = {};
  for (const field of [
    "ontology_digest",
    "element_digest",
    "certificate_digest",
  ] as const) {
    const rawDigest = readOwnDataProperty(
      raw,
      field,
      `${path}.${field}`,
      isProxy,
    );
    if (!rawDigest.success) return rawDigest;
    const digest = readBoundedDigest(
      rawDigest.value,
      `${path}.${field}`,
      isProxy,
    );
    if (!digest.success) return digest;
    digests[field] = digest.value;
  }
  const elementRaw = readOwnDataProperty(
    raw,
    "element",
    `${path}.element`,
    isProxy,
  );
  if (!elementRaw.success) return elementRaw;
  const element = decodeCertificateElement(
    elementRaw.value,
    `${path}.element`,
    isProxy,
  );
  if (!element.success) return element;
  const checksRaw = readOwnDataProperty(
    raw,
    "checks",
    `${path}.checks`,
    isProxy,
  );
  if (!checksRaw.success) return checksRaw;
  const checksArr = readDenseArray(
    checksRaw.value,
    MAX_CERTIFICATE_CHECKS,
    `${path}.checks`,
    isProxy,
  );
  if (!checksArr.success) return checksArr;
  const records: CertificateCheckRecord[] = [];
  for (let i = 0; i < checksArr.value.length; i++) {
    const recordPath = `${path}.checks[${i}]`;
    const recordPlain = readPlainObject(
      checksArr.value[i],
      4,
      recordPath,
      isProxy,
    );
    if (!recordPlain.success) return recordPlain;
    const recordExpected = ["input_digest", "name", "passed"].sort(
      compareCodePoint,
    );
    const recordKeys = [...recordPlain.value.keys].sort(compareCodePoint);
    if (
      recordKeys.length !== recordExpected.length ||
      recordKeys.some((key, j) => key !== recordExpected[j])
    ) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          recordPath,
          `check record at ${recordPath} must carry exactly the keys ${recordExpected.join(", ")}`,
        ),
      );
    }
    const nameRaw = readOwnDataProperty(
      checksArr.value[i],
      "name",
      `${recordPath}.name`,
      isProxy,
    );
    if (!nameRaw.success) return nameRaw;
    const name = readBoundedString(
      nameRaw.value,
      `${recordPath}.name`,
      isProxy,
    );
    if (!name.success) return name;
    const passedRaw = readOwnDataProperty(
      checksArr.value[i],
      "passed",
      `${recordPath}.passed`,
      isProxy,
    );
    if (!passedRaw.success) return passedRaw;
    if (typeof passedRaw.value !== "boolean") {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${recordPath}.passed`,
          `check record "passed" at ${recordPath} must be a boolean, got ${typeof passedRaw.value}`,
        ),
      );
    }
    const digestRaw = readOwnDataProperty(
      checksArr.value[i],
      "input_digest",
      `${recordPath}.input_digest`,
      isProxy,
    );
    if (!digestRaw.success) return digestRaw;
    const recordDigest = readBoundedDigest(
      digestRaw.value,
      `${recordPath}.input_digest`,
      isProxy,
    );
    if (!recordDigest.success) return recordDigest;
    records.push({
      name: name.value as CertificateCheckRecord["name"],
      passed: passedRaw.value,
      input_digest: recordDigest.value,
    });
  }
  return ok({
    schema_version: "1.0",
    ontology_digest: digests.ontology_digest,
    element: element.value,
    element_digest: digests.element_digest,
    checks: records,
    certificate_digest: digests.certificate_digest,
  } as CertificationCertificate);
}

/** Decode an untrusted certificate element reference. */
function decodeCertificateElement(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<CertificationCertificate["element"]> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, path);
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 4, path, isProxy);
  if (!plain.success) return plain;
  const kindRaw = readOwnDataProperty(raw, "kind", `${path}.kind`, isProxy);
  if (!kindRaw.success) return kindRaw;
  const kind = readBoundedString(kindRaw.value, `${path}.kind`, isProxy);
  if (!kind.success) return kind;
  const refFields: ReadonlyMap<string, readonly string[]> = new Map([
    ["entity", ["entity"]],
    ["property", ["entity", "property"]],
    ["link", ["link"]],
    ["action", ["action"]],
  ]);
  const fields = refFields.get(kind.value);
  if (fields === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.kind`,
        `unknown element kind ${safeEcho(kind.value)} at ${path}`,
      ),
    );
  }
  const expected = ["kind", ...fields].sort(compareCodePoint);
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== expected.length ||
    keys.some((key, i) => key !== expected[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `element at ${path} must carry exactly the keys ${expected.join(", ")}`,
      ),
    );
  }
  const out: Record<string, string> = { kind: kind.value };
  for (const field of fields) {
    const valueDesc = Object.getOwnPropertyDescriptor(raw, field);
    if (!valueDesc || "get" in valueDesc || "set" in valueDesc) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.${field}`,
          `element field "${field}" at ${path} is missing or an accessor`,
        ),
      );
    }
    const id = readBoundedString(valueDesc.value, `${path}.${field}`, isProxy);
    if (!id.success) return id;
    out[field] = id.value;
  }
  return ok(Object.freeze(out) as CertificationCertificate["element"]);
}

/** Decode the untrusted `certificates` array and sort it deterministically. */
function decodeCertificates(
  certificates: unknown,
  isProxy: IsProxyDetector,
): Result<readonly CertificationCertificate[]> {
  const arr = readDenseArray(
    certificates,
    MAX_HANDOVER_CERTIFICATES,
    "certificates",
    isProxy,
  );
  if (!arr.success) return arr;
  const out: CertificationCertificate[] = [];
  for (let i = 0; i < arr.value.length; i++) {
    const decoded = decodeCertificateEntry(
      arr.value[i],
      `certificates[${i}]`,
      isProxy,
    );
    if (!decoded.success) return decoded;
    out.push(decoded.value);
  }
  // Deterministic ordering even when two distinct certificate records share
  // a `certificate_digest`: the canonical serialisation of each record is
  // the secondary key, so reordering the input can never change the pack
  // (and therefore its `pack_digest`).
  out.sort((a, b) => {
    const byDigest = compareCodePoint(
      a.certificate_digest,
      b.certificate_digest,
    );
    if (byDigest !== 0) return byDigest;
    return compareCodePoint(serializeBriefJson(a), serializeBriefJson(b));
  });
  return ok(out);
}

// ---------------------------------------------------------------------------
// Pack decoding (verify + serialize entry points)
// ---------------------------------------------------------------------------

/** Strictly decode an untrusted `HandoverPack` via own descriptors only. */
function decodePack(
  raw: unknown,
  isProxy: IsProxyDetector,
): Result<HandoverPack> {
  const gate = proxyGate(raw, "pack", isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, "pack");
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 16, "pack", isProxy);
  if (!plain.success) return plain;
  const expected = [
    "certificates",
    "files",
    "ontology_digest",
    "pack_digest",
    "runbook",
    "runbook_digest",
    "schema_version",
  ].sort(compareCodePoint);
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== expected.length ||
    keys.some((key, i) => key !== expected[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "pack",
        `pack must carry exactly the keys ${expected.join(", ")}`,
      ),
    );
  }
  const versionRaw = readOwnDataProperty(
    raw,
    "schema_version",
    "pack.schema_version",
    isProxy,
  );
  if (!versionRaw.success) return versionRaw;
  const version = readBoundedString(
    versionRaw.value,
    "pack.schema_version",
    isProxy,
  );
  if (!version.success) return version;
  if (version.value !== "1.0") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "pack.schema_version",
        `unsupported pack schema_version ${safeEcho(version.value)}`,
      ),
    );
  }
  const digests: Record<string, string> = {};
  for (const field of [
    "ontology_digest",
    "runbook_digest",
    "pack_digest",
  ] as const) {
    const rawDigest = readOwnDataProperty(raw, field, `pack.${field}`, isProxy);
    if (!rawDigest.success) return rawDigest;
    const digest = readBoundedDigest(rawDigest.value, `pack.${field}`, isProxy);
    if (!digest.success) return digest;
    digests[field] = digest.value;
  }
  const runbookRaw = readOwnDataProperty(
    raw,
    "runbook",
    "pack.runbook",
    isProxy,
  );
  if (!runbookRaw.success) return runbookRaw;
  const runbook = readBoundedText(
    runbookRaw.value,
    MAX_RUNBOOK_BYTES,
    "runbook",
    "pack.runbook",
  );
  if (!runbook.success) return runbook;
  const filesRaw = readOwnDataProperty(raw, "files", "pack.files", isProxy);
  if (!filesRaw.success) return filesRaw;
  const filesArr = readDenseArray(
    filesRaw.value,
    MAX_HANDOVER_FILES,
    "pack.files",
    isProxy,
  );
  if (!filesArr.success) return filesArr;
  const fileEntries: HandoverFileEntry[] = [];
  const seenPaths = new Set<string>();
  for (let i = 0; i < filesArr.value.length; i++) {
    const entryPath = `pack.files[${i}]`;
    const entryPlain = readPlainObject(
      filesArr.value[i],
      4,
      entryPath,
      isProxy,
    );
    if (!entryPlain.success) return entryPlain;
    const entryExpected = ["digest", "path"].sort(compareCodePoint);
    const entryKeys = [...entryPlain.value.keys].sort(compareCodePoint);
    if (
      entryKeys.length !== entryExpected.length ||
      entryKeys.some((key, j) => key !== entryExpected[j])
    ) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          entryPath,
          `file entry at ${entryPath} must carry exactly the keys ${entryExpected.join(", ")}`,
        ),
      );
    }
    const pathRaw = readOwnDataProperty(
      filesArr.value[i],
      "path",
      `pack.files[${i}].path`,
      isProxy,
    );
    if (!pathRaw.success) return pathRaw;
    const filePath = validateHandoverPath(
      pathRaw.value,
      `pack.files[${i}].path`,
      isProxy,
    );
    if (!filePath.success) return filePath;
    if (seenPaths.has(filePath.value)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `pack.files[${i}].path`,
          `duplicate file path at pack.files[${i}].path`,
        ),
      );
    }
    seenPaths.add(filePath.value);
    const digestRaw = readOwnDataProperty(
      filesArr.value[i],
      "digest",
      `pack.files[${i}].digest`,
      isProxy,
    );
    if (!digestRaw.success) return digestRaw;
    const digest = readBoundedDigest(
      digestRaw.value,
      `pack.files[${i}].digest`,
      isProxy,
    );
    if (!digest.success) return digest;
    fileEntries.push({ path: filePath.value, digest: digest.value });
  }
  fileEntries.sort((a, b) => compareCodePoint(a.path, b.path));
  const certificatesRaw = readOwnDataProperty(
    raw,
    "certificates",
    "pack.certificates",
    isProxy,
  );
  if (!certificatesRaw.success) return certificatesRaw;
  const certificates = decodeCertificates(certificatesRaw.value, isProxy);
  if (!certificates.success) return certificates;
  return ok({
    schema_version: "1.0",
    ontology_digest: digests.ontology_digest,
    runbook_digest: digests.runbook_digest,
    runbook: runbook.value,
    files: fileEntries,
    certificates: certificates.value,
    pack_digest: digests.pack_digest,
  });
}

// ---------------------------------------------------------------------------
// Public: buildHandoverPack
// ---------------------------------------------------------------------------

/**
 * Build a deterministic, byte-stable handover pack from a validated ontology
 * document, the emitted target files, the embedded certification
 * certificates, and the runbook. Files are sorted by path and certificates by
 * certificate digest before any digest is computed, so reordered inputs
 * produce an identical manifest. Every digest goes through the injected
 * `DigestFn`; `pack_digest` covers the canonical serialisation of the pack
 * body WITHOUT `pack_digest` itself.
 */
export function buildHandoverPack(
  doc: Validated<OntologyDocument>,
  files: unknown,
  certificates: unknown,
  runbook: unknown,
  options: BuildHandoverPackOptions,
): Result<HandoverPack> {
  const opts = validateHandoverOptions(
    options,
    "buildHandoverPack.options",
    true,
  );
  if (!opts.success) return opts;
  const { isProxy, clock } = opts.value;
  const digestFn = opts.value.digest as DigestFn;
  const docResult = validateDoc(doc, "doc", isProxy);
  if (!docResult.success) return docResult;
  const normalized = docResult.value;
  const decodedFiles = decodeFiles(files, isProxy);
  if (!decodedFiles.success) return decodedFiles;
  const decodedCertificates = decodeCertificates(certificates, isProxy);
  if (!decodedCertificates.success) return decodedCertificates;
  const runbookText = readBoundedText(
    runbook,
    MAX_RUNBOOK_BYTES,
    "runbook",
    "runbook",
  );
  if (!runbookText.success) return runbookText;
  if (clock !== undefined) {
    const budget = checkBudget(clock, MAX_HANDOVER_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
  }
  const ontologyDigest = runDigest(
    digestFn,
    serializeOntologyAst(normalized),
    "ontology_digest",
    isProxy,
  );
  if (!ontologyDigest.success) return ontologyDigest;
  const runbookDigest = runDigest(
    digestFn,
    runbookText.value,
    "runbook_digest",
    isProxy,
  );
  if (!runbookDigest.success) return runbookDigest;
  if (clock !== undefined) {
    const budget = checkBudget(clock, MAX_HANDOVER_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
  }
  const sortedFiles = [...decodedFiles.value].sort((a, b) =>
    compareCodePoint(a.path, b.path),
  );
  const entries: HandoverFileEntry[] = [];
  for (let i = 0; i < sortedFiles.length; i++) {
    const contentDigest = runDigest(
      digestFn,
      sortedFiles[i].content,
      `files[${i}].content_digest`,
      isProxy,
    );
    if (!contentDigest.success) return contentDigest;
    entries.push({ path: sortedFiles[i].path, digest: contentDigest.value });
  }
  if (clock !== undefined) {
    const budget = checkBudget(clock, MAX_HANDOVER_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
  }
  const body = {
    schema_version: "1.0" as const,
    ontology_digest: ontologyDigest.value,
    runbook_digest: runbookDigest.value,
    runbook: runbookText.value,
    files: entries,
    certificates: decodedCertificates.value,
  };
  const packDigest = runDigest(
    digestFn,
    serializeBriefJson(body),
    "pack_digest",
    isProxy,
  );
  if (!packDigest.success) return packDigest;
  // Budget check AFTER the final digest: a slow digest port must not push the
  // operation over MAX_HANDOVER_BUDGET_MS and still return success.
  if (clock !== undefined) {
    const budget = checkBudget(clock, MAX_HANDOVER_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
  }
  return ok(
    Object.freeze({
      schema_version: "1.0",
      ontology_digest: ontologyDigest.value,
      runbook_digest: runbookDigest.value,
      runbook: runbookText.value,
      files: Object.freeze(entries.map((entry) => Object.freeze(entry))),
      // Deep-freeze the decoded certificates: a caller must not be able to
      // mutate a certificate's checks array or check record after pack_digest
      // is computed — the digest would go stale while serialisation emits the
      // mutated certificate.
      certificates: Object.freeze(
        decodedCertificates.value.map((cert) => {
          const frozenChecks = Object.freeze(
            cert.checks.map((record) => Object.freeze(record)),
          );
          return Object.freeze({ ...cert, checks: frozenChecks });
        }),
      ),
      pack_digest: packDigest.value,
    }) as HandoverPack,
  );
}

// ---------------------------------------------------------------------------
// Public: verifyHandoverRestore
// ---------------------------------------------------------------------------

/** Invoke the restore check port safely and unwrap a Result-shaped return. */
function runRestoreCheck(
  restoreCheck: RestoreCheckPort,
  isProxy: IsProxyDetector,
): Result<unknown> {
  let out: unknown;
  try {
    out = restoreCheck();
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "restoreCheck",
        "the injected restore check port threw",
      ),
    );
  }
  if (out !== null && typeof out === "object") {
    // Fail-closed Proxy gate on the port's returned object BEFORE any
    // reflection — a hostile Result proxy is refused at the port path.
    const gate = proxyGate(out, "restoreCheck", isProxy);
    if (gate) return err(gate);
    // Inspect the Result-shaped return value with own data descriptors ONLY,
    // inside a try/catch: a throwing getter or a hostile proxy must never let
    // an exception escape (the no-throw contract of every exported function).
    let success: unknown;
    let value: unknown;
    let error: unknown;
    let reflectionThrew = false;
    try {
      const successDesc = Object.getOwnPropertyDescriptor(out, "success");
      success =
        successDesc === undefined ||
        "get" in successDesc ||
        "set" in successDesc
          ? undefined
          : successDesc.value;
      const valueDesc = Object.getOwnPropertyDescriptor(out, "value");
      value =
        valueDesc === undefined || "get" in valueDesc || "set" in valueDesc
          ? undefined
          : valueDesc.value;
      const errorDesc = Object.getOwnPropertyDescriptor(out, "error");
      error =
        errorDesc === undefined || "get" in errorDesc || "set" in errorDesc
          ? undefined
          : errorDesc.value;
    } catch {
      reflectionThrew = true;
    }
    if (reflectionThrew) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "restoreCheck",
          "reflection threw while inspecting the restore check port result",
        ),
      );
    }
    if (success === false) {
      const message = readErrorMessage(error, isProxy, "restoreCheck");
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          "restoreCheck",
          `the injected restore check port refused: ${safeEcho(message)}`,
        ),
      );
    }
    if (success === true) {
      out = value;
    }
  }
  return ok(out);
}

/** Decode one untrusted restored-file digest entry. */
function decodeRestoredEntry(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<RestoredFileDigest> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, path);
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 4, path, isProxy);
  if (!plain.success) return plain;
  const expected = ["digest", "path"].sort(compareCodePoint);
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== expected.length ||
    keys.some((key, i) => key !== expected[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `restored entry at ${path} must carry exactly the keys ${expected.join(", ")}`,
      ),
    );
  }
  const pathRaw = readOwnDataProperty(raw, "path", `${path}.path`, isProxy);
  if (!pathRaw.success) return pathRaw;
  const restoredPath = validateHandoverPath(
    pathRaw.value,
    `${path}.path`,
    isProxy,
  );
  if (!restoredPath.success) return restoredPath;
  const digestRaw = readOwnDataProperty(
    raw,
    "digest",
    `${path}.digest`,
    isProxy,
  );
  if (!digestRaw.success) return digestRaw;
  const digest = readBoundedDigest(digestRaw.value, `${path}.digest`, isProxy);
  if (!digest.success) return digest;
  return ok({ path: restoredPath.value, digest: digest.value });
}

/**
 * Verify a restore: compare the restored digest map reported by the
 * caller-supplied `RestoreCheckPort` against the pack manifest. The report
 * status is `"verified"` ONLY when the missing, extra, and changed lists are
 * ALL empty — never partial success.
 */
export function verifyHandoverRestore(
  pack: unknown,
  restoreCheck: unknown,
  options: VerifyHandoverRestoreOptions,
): Result<HandoverRestoreReport> {
  const opts = validateHandoverOptions(
    options,
    "verifyHandoverRestore.options",
    false,
  );
  if (!opts.success) return opts;
  const { isProxy, clock } = opts.value;
  if (typeof restoreCheck !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "verifyHandoverRestore.options",
        `verifyHandoverRestore.options requires a function restoreCheck port, got ${typeof restoreCheck}`,
      ),
    );
  }
  const decoded = decodePack(pack, isProxy);
  if (!decoded.success) return decoded;
  if (clock !== undefined) {
    const budget = checkBudget(clock, MAX_HANDOVER_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
  }
  const portResult = runRestoreCheck(restoreCheck as RestoreCheckPort, isProxy);
  if (!portResult.success) return portResult;
  if (clock !== undefined) {
    const budget = checkBudget(clock, MAX_HANDOVER_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
  }
  const restoredArr = readDenseArray(
    portResult.value,
    MAX_HANDOVER_FILES,
    "restored",
    isProxy,
  );
  if (!restoredArr.success) return restoredArr;
  const restored: RestoredFileDigest[] = [];
  const seenRestored = new Set<string>();
  for (let i = 0; i < restoredArr.value.length; i++) {
    const entry = decodeRestoredEntry(
      restoredArr.value[i],
      `restored[${i}]`,
      isProxy,
    );
    if (!entry.success) return entry;
    if (seenRestored.has(entry.value.path)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `restored[${i}].path`,
          `duplicate restored path at restored[${i}].path`,
        ),
      );
    }
    seenRestored.add(entry.value.path);
    restored.push(entry.value);
  }
  if (clock !== undefined) {
    const budget = checkBudget(clock, MAX_HANDOVER_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
  }
  // Compare the restored map against the manifest map in `compareCodePoint`
  // order so every report list is deterministic.
  const manifest = new Map<string, string>();
  for (const entry of decoded.value.files)
    manifest.set(entry.path, entry.digest);
  const restoredMap = new Map<string, string>();
  for (const entry of restored) restoredMap.set(entry.path, entry.digest);
  const missing: string[] = [];
  for (const [path] of [...manifest.entries()].sort(([a], [b]) =>
    compareCodePoint(a, b),
  )) {
    if (!restoredMap.has(path)) missing.push(path);
  }
  const extra: string[] = [];
  for (const [path] of [...restoredMap.entries()].sort(([a], [b]) =>
    compareCodePoint(a, b),
  )) {
    if (!manifest.has(path)) extra.push(path);
  }
  const changed: HandoverRestoreMismatch[] = [];
  for (const [path, expectedDigest] of [...manifest.entries()].sort(
    ([a], [b]) => compareCodePoint(a, b),
  )) {
    const actual = restoredMap.get(path);
    if (actual !== undefined && actual !== expectedDigest) {
      changed.push({
        path,
        expected_digest: expectedDigest,
        actual_digest: actual,
      });
    }
  }
  const status: HandoverRestoreReport["status"] =
    missing.length === 0 && extra.length === 0 && changed.length === 0
      ? "verified"
      : "mismatch";
  return ok(
    Object.freeze({
      schema_version: "1.0",
      status,
      missing: Object.freeze(missing),
      extra: Object.freeze(extra),
      changed: Object.freeze(changed.map((entry) => Object.freeze(entry))),
    }) as HandoverRestoreReport,
  );
}

// ---------------------------------------------------------------------------
// Public: serializers
// ---------------------------------------------------------------------------

const RESTORE_REPORT_FIELDS = [
  "changed",
  "extra",
  "missing",
  "schema_version",
  "status",
].sort(compareCodePoint);

const RESTORE_MISMATCH_FIELDS = [
  "actual_digest",
  "expected_digest",
  "path",
].sort(compareCodePoint);

/**
 * Serialise a validated handover pack deterministically (sorted files and
 * certificates, code-point-sorted keys, trailing newline).
 */
export function serializeHandoverPack(
  pack: unknown,
  options: SerializeHandoverOptions,
): Result<string> {
  const opts = validateHandoverOptions(
    options,
    "serializeHandoverPack.options",
    false,
  );
  if (!opts.success) return opts;
  const decoded = decodePack(pack, opts.value.isProxy);
  if (!decoded.success) return decoded;
  return ok(
    `${serializeBriefJson({
      schema_version: decoded.value.schema_version,
      ontology_digest: decoded.value.ontology_digest,
      runbook_digest: decoded.value.runbook_digest,
      runbook: decoded.value.runbook,
      files: decoded.value.files,
      certificates: decoded.value.certificates,
      pack_digest: decoded.value.pack_digest,
    })}\n`,
  );
}

/** Strictly decode an untrusted restore report via own descriptors only. */
function decodeRestoreReport(
  raw: unknown,
  isProxy: IsProxyDetector,
): Result<HandoverRestoreReport> {
  const gate = proxyGate(raw, "report", isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, "report");
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 16, "report", isProxy);
  if (!plain.success) return plain;
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== RESTORE_REPORT_FIELDS.length ||
    keys.some((key, i) => key !== RESTORE_REPORT_FIELDS[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "report",
        `report must carry exactly the keys ${RESTORE_REPORT_FIELDS.join(", ")}`,
      ),
    );
  }
  const versionRaw = readOwnDataProperty(
    raw,
    "schema_version",
    "report.schema_version",
    isProxy,
  );
  if (!versionRaw.success) return versionRaw;
  const version = readBoundedString(
    versionRaw.value,
    "report.schema_version",
    isProxy,
  );
  if (!version.success) return version;
  if (version.value !== "1.0") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "report.schema_version",
        `unsupported report schema_version ${safeEcho(version.value)}`,
      ),
    );
  }
  const statusRaw = readOwnDataProperty(
    raw,
    "status",
    "report.status",
    isProxy,
  );
  if (!statusRaw.success) return statusRaw;
  const status = readBoundedString(statusRaw.value, "report.status", isProxy);
  if (!status.success) return status;
  if (status.value !== "verified" && status.value !== "mismatch") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "report.status",
        `unknown restore status ${safeEcho(status.value)}`,
      ),
    );
  }
  const pathLists: Record<string, string[]> = {};
  for (const field of ["missing", "extra"] as const) {
    const listRaw = readOwnDataProperty(raw, field, `report.${field}`, isProxy);
    if (!listRaw.success) return listRaw;
    const listArr = readDenseArray(
      listRaw.value,
      MAX_HANDOVER_FILES,
      `report.${field}`,
      isProxy,
    );
    if (!listArr.success) return listArr;
    const paths: string[] = [];
    for (let i = 0; i < listArr.value.length; i++) {
      const path = readBoundedString(
        listArr.value[i],
        `report.${field}[${i}]`,
        isProxy,
      );
      if (!path.success) return path;
      paths.push(path.value);
    }
    paths.sort(compareCodePoint);
    pathLists[field] = paths;
  }
  const changedRaw = readOwnDataProperty(
    raw,
    "changed",
    "report.changed",
    isProxy,
  );
  if (!changedRaw.success) return changedRaw;
  const changedArr = readDenseArray(
    changedRaw.value,
    MAX_HANDOVER_FILES,
    "report.changed",
    isProxy,
  );
  if (!changedArr.success) return changedArr;
  const changed: HandoverRestoreMismatch[] = [];
  for (let i = 0; i < changedArr.value.length; i++) {
    const entryPath = `report.changed[${i}]`;
    const entryPlain = readPlainObject(
      changedArr.value[i],
      4,
      entryPath,
      isProxy,
    );
    if (!entryPlain.success) return entryPlain;
    const entryKeys = [...entryPlain.value.keys].sort(compareCodePoint);
    if (
      entryKeys.length !== RESTORE_MISMATCH_FIELDS.length ||
      entryKeys.some((key, j) => key !== RESTORE_MISMATCH_FIELDS[j])
    ) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          entryPath,
          `mismatch entry at ${entryPath} must carry exactly the keys ${RESTORE_MISMATCH_FIELDS.join(", ")}`,
        ),
      );
    }
    const pathRaw = readOwnDataProperty(
      changedArr.value[i],
      "path",
      `${entryPath}.path`,
      isProxy,
    );
    if (!pathRaw.success) return pathRaw;
    const path = readBoundedString(pathRaw.value, `${entryPath}.path`, isProxy);
    if (!path.success) return path;
    const expectedRaw = readOwnDataProperty(
      changedArr.value[i],
      "expected_digest",
      `${entryPath}.expected_digest`,
      isProxy,
    );
    if (!expectedRaw.success) return expectedRaw;
    const expected = readBoundedDigest(
      expectedRaw.value,
      `${entryPath}.expected_digest`,
      isProxy,
    );
    if (!expected.success) return expected;
    const actualRaw = readOwnDataProperty(
      changedArr.value[i],
      "actual_digest",
      `${entryPath}.actual_digest`,
      isProxy,
    );
    if (!actualRaw.success) return actualRaw;
    const actual = readBoundedDigest(
      actualRaw.value,
      `${entryPath}.actual_digest`,
      isProxy,
    );
    if (!actual.success) return actual;
    changed.push({
      path: path.value,
      expected_digest: expected.value,
      actual_digest: actual.value,
    });
  }
  changed.sort((a, b) => compareCodePoint(a.path, b.path));
  // Status/list consistency: a report claiming "verified" must not carry any
  // restore mismatch, and a "mismatch" report must carry at least one.
  const hasMismatches =
    pathLists.missing.length > 0 ||
    pathLists.extra.length > 0 ||
    changed.length > 0;
  if (status.value === "verified" && hasMismatches) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "report.status",
        'a restore report with status "verified" must have empty missing, extra, and changed lists',
      ),
    );
  }
  if (status.value === "mismatch" && !hasMismatches) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "report.status",
        'a restore report with status "mismatch" must have a non-empty missing, extra, or changed list',
      ),
    );
  }
  return ok({
    schema_version: "1.0",
    status: status.value as HandoverRestoreReport["status"],
    missing: pathLists.missing,
    extra: pathLists.extra,
    changed,
  });
}

/** Serialise a validated restore report deterministically (trailing newline). */
export function serializeHandoverRestoreReport(
  report: unknown,
  options: SerializeHandoverOptions,
): Result<string> {
  const opts = validateHandoverOptions(
    options,
    "serializeHandoverRestoreReport.options",
    false,
  );
  if (!opts.success) return opts;
  const decoded = decodeRestoreReport(report, opts.value.isProxy);
  if (!decoded.success) return decoded;
  return ok(
    `${serializeBriefJson({
      schema_version: decoded.value.schema_version,
      status: decoded.value.status,
      missing: decoded.value.missing,
      extra: decoded.value.extra,
      changed: decoded.value.changed,
    })}\n`,
  );
}
