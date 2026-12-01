// packages/ontology/src/core/OntologyCodec.ts
//
// Hostile-input boundary codec for ontology documents. Every function here
// reads UNTRUSTED ontology input; nothing downstream can be trusted. All
// inspection goes through own-property descriptors and dense-array checks
// with an explicit trust boundary (mirroring
// packages/sync/src/domain/services/codec-schema-builder.ts):
//
// - reflection / Proxy trap throws are caught and refused (HOSTILE_INPUT),
// - accessors are never invoked,
// - sparse holes and array-likes are refused,
// - prototype-polluting keys are rejected before any descriptor read,
// - a missing Proxy detector refuses every object (fail closed),
// - enormous lengths and key counts are refused BEFORE allocation or
//   iteration,
// - the codec NEVER throws: it returns a typed Result.
//
// Cost bounds (why each check is affordable):
// - decodeOntology: O(N) bounded by MAX_ENTITIES=64, MAX_FIELDS_PER_ENTITY=64,
//   MAX_ENUM_VALUES=64, MAX_LINKS=128, MAX_ACTIONS=64, MAX_INVARIANTS=32,
//   MAX_TOTAL_NODES=512 across the whole document, MAX_STRING_LENGTH=256 per
//   string; enormous lengths are refused before allocating or iterating.
// - normalizeOntologyAst: O(N log F), N <= 512 nodes, F <= 64 fields per
//   entity (deterministic code-point key sorting).
// - serializeOntologyAst: O(N) with code-point-sorted keys — byte-stable.

import type {
  IsProxyDetector,
  OntologyCardinality,
  OntologyCertificationStatus,
  OntologyClaimMapping,
  OntologyDocument,
  OntologyEntity,
  OntologyInvariant,
  OntologyInvariantOp,
  OntologyInvariantScope,
  OntologyJoin,
  OntologyKineticAction,
  OntologyLink,
  OntologyProperty,
  OntologyPropertyType,
  OntologyStructuredProvenance,
  Result,
  Validated,
} from "./OntologyAst.js";
import {
  OntologyCodecError,
  err,
  isValidated,
  markValidated,
  ok,
} from "./OntologyAst.js";

/** Longest fragment of an untrusted string an error message repeats. */
export const MAX_ECHO_LENGTH = 64;

/**
 * Hard cap on how many characters of an untrusted string `safeEcho` will
 * scan. Leading control characters produce no output, so without a scan cap
 * an overlong string of control characters would drive an unbounded loop
 * before the first visible character is reached.
 */
export const MAX_ECHO_SCAN = 1024;

/** Truncate and strip control characters from an untrusted string for a message. */
export function safeEcho(value: unknown): string {
  const text = typeof value === "string" ? value : String(typeof value);
  // Overlong inputs contribute no content at all: return a fixed,
  // content-free detail before copying any characters out.
  if (text.length > MAX_ECHO_SCAN) return "...";
  const scanLength = Math.min(text.length, MAX_ECHO_SCAN);
  let out = "";
  let i = 0;
  for (; i < scanLength && out.length < MAX_ECHO_LENGTH; i++) {
    const code = text.charCodeAt(i);
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      continue;
    }
    out += text[i];
  }
  return i < text.length ? `${out}...` : out;
}

/** Keys that must never be read from untrusted objects. */
const POLLUTING_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

// ---------------------------------------------------------------------------
// Cost bounds
// ---------------------------------------------------------------------------

export const MAX_ENTITIES = 64;
export const MAX_FIELDS_PER_ENTITY = 64;
export const MAX_ENUM_VALUES = 64;
export const MAX_LINKS = 128;
export const MAX_ACTIONS = 64;
export const MAX_INVARIANTS = 32;
export const MAX_TOTAL_NODES = 512;
export const MAX_STRING_LENGTH = 256;
export const MAX_ROLES = 32;
export const MAX_GROUPS_PER_ROLE = 32;
export const MAX_IDENTITY_KEYS = 8;
export const MAX_PROVENANCE = 16;
export const MAX_ALLOWED_ROLES = 32;
/**
 * Hard cap on the own-key count of any untrusted plain object, enumerable or
 * not. Non-enumerable own keys bypass the bounded `for...in` scan, so the
 * total own-key count is refused against this bound before any per-key work.
 */
export const MAX_OBJECT_FIELDS = 64;

/** Identifiers: ontology names must be safe in code, SQL and URLs. */
const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/**
 * Claim names: PostgreSQL GUC / JWT claim paths such as
 * `request.jwt.claim.tenant_id` or `app.tenant_id` contain dots, so the
 * claim grammar is wider than IDENTIFIER_RE but still refuses whitespace,
 * SQL metacharacters, path traversal (".."), and leading/trailing dots.
 */
const CLAIM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.]{0,62}$/;

const SUPPORTED_PROPERTY_TYPES: ReadonlySet<string> = new Set([
  "string",
  "uuid",
  "number",
  "boolean",
  "enum",
]);

const SUPPORTED_CARDINALITIES: ReadonlySet<string> = new Set([
  "one_to_one",
  "one_to_many",
  "many_to_one",
  "many_to_many",
]);

const SUPPORTED_INVARIANT_SCOPES: ReadonlySet<string> = new Set([
  "entity",
  "target",
]);

const SUPPORTED_INVARIANT_OPS: ReadonlySet<string> = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
]);

const SUPPORTED_CERTIFICATION_STATUSES: ReadonlySet<string> = new Set([
  "draft",
  "certified",
]);

const SCHEMA_VERSION = "1.0";

// ---------------------------------------------------------------------------
// Trust-boundary primitives
// ---------------------------------------------------------------------------

/** Mutable node counter threaded through the whole document tree. */
interface NodeCounter {
  count: number;
}

/**
 * Fail-closed Proxy gate. MUST be invoked BEFORE any reflection
 * (Object.getPrototypeOf, Object.getOwnPropertyDescriptor, `in`,
 * Array.isArray, `.length`) on a value that may be hostile. For a non-null
 * object or function value:
 *
 * - a missing / non-function detector is a refusal (FAIL CLOSED — without a
 *   detector we cannot distinguish a transparent Proxy from plain data, so
 *   every object is refused),
 * - a detector that returns true is a refusal,
 * - a detector that THROWS is a refusal too (never trusted as "not a Proxy").
 *
 * Primitives (including `null`) pass through untouched and keep the existing
 * checks. Returns `null` when traversal may proceed.
 */
export function proxyGate(
  value: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
): OntologyCodecError | null {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return null;
  }
  if (typeof isProxy !== "function") {
    return new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `no proxy detector supplied; refusing an object at ${path}`,
    );
  }
  let refused: boolean;
  try {
    refused = isProxy(value) === true;
  } catch {
    // A throwing detector is treated as a refusal — fail closed.
    refused = true;
  }
  if (refused) {
    return new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `refusing a Proxy at ${path}`,
    );
  }
  return null;
}

/**
 * Plainness check with the prototype read INSIDE the trap-catching boundary:
 * a Proxy whose `getPrototypeOf` trap throws must surface as HOSTILE_INPUT
 * (never escape as an exception).
 */
function isPlainObjectSafe(
  value: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
): Result<boolean> {
  // Fail-closed Proxy gate BEFORE the prototype read.
  const gate = proxyGate(value, path, isProxy);
  if (gate) return err(gate);
  let proto: unknown;
  try {
    proto =
      typeof value === "object" && value !== null
        ? Object.getPrototypeOf(value)
        : undefined;
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading the prototype at ${path} (hostile Proxy trap)`,
      ),
    );
  }
  return ok(
    typeof value === "object" &&
      value !== null &&
      (proto === Object.prototype || proto === null),
  );
}

/**
 * Read ONE own data property from untrusted input without ever invoking
 * accessors. Cost: O(1).
 */
export function readOwnDataProperty(
  obj: unknown,
  key: string,
  path: string,
  isProxy?: IsProxyDetector,
): Result<unknown> {
  // Fail-closed Proxy gate BEFORE the plainness check / descriptor read.
  const gate = proxyGate(obj, path, isProxy);
  if (gate) return err(gate);
  const plain = isPlainObjectSafe(obj, path, isProxy);
  if (!plain.success) return plain;
  if (!plain.value) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `expected a plain object at ${path}, got non-plain or non-object value`,
      ),
    );
  }
  if (POLLUTING_KEYS.has(key)) {
    return err(
      new OntologyCodecError(
        "PROTOTYPE_POLLUTION",
        path,
        `refusing prototype-polluting key "${safeEcho(key)}" at ${path}`,
      ),
    );
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading "${safeEcho(key)}" at ${path} (hostile Proxy trap)`,
      ),
    );
  }
  if (desc && ("get" in desc || "set" in desc)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `refusing accessor property "${safeEcho(key)}" at ${path} (getters are never invoked)`,
      ),
    );
  }
  return ok(desc?.value);
}

/**
 * Distinguish an ABSENT own property from an own DATA property whose value is
 * `undefined`. Cost: O(1).
 */
export function hasOwnDataProperty(
  obj: unknown,
  key: string,
  path: string,
  isProxy?: IsProxyDetector,
): Result<boolean> {
  // Fail-closed Proxy gate BEFORE the plainness check / descriptor read.
  const gate = proxyGate(obj, path, isProxy);
  if (gate) return err(gate);
  const plain = isPlainObjectSafe(obj, path, isProxy);
  if (!plain.success) return plain;
  if (!plain.value) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `expected a plain object at ${path}, got non-plain or non-object value`,
      ),
    );
  }
  if (POLLUTING_KEYS.has(key)) {
    return err(
      new OntologyCodecError(
        "PROTOTYPE_POLLUTION",
        path,
        `refusing prototype-polluting key "${safeEcho(key)}" at ${path}`,
      ),
    );
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading "${safeEcho(key)}" at ${path} (hostile Proxy trap)`,
      ),
    );
  }
  return ok(desc !== undefined);
}

/**
 * Read an untrusted value as a DENSE array. Never touches `val.length` via an
 * ordinary property read; the length comes from its own data descriptor.
 * Cost: O(len) with `len <= maxLen` enforced BEFORE any per-index work.
 */
export function readDenseArray(
  val: unknown,
  maxLen: number,
  path: string,
  isProxy?: IsProxyDetector,
  counter?: NodeCounter,
): Result<readonly unknown[]> {
  // Fail-closed Proxy gate BEFORE Array.isArray / prototype / length reads.
  const gate = proxyGate(val, path, isProxy);
  if (gate) return err(gate);
  let isArray: boolean;
  let proto: unknown;
  let lenDesc: PropertyDescriptor | undefined;
  try {
    isArray = Array.isArray(val);
    proto = isArray ? Object.getPrototypeOf(val) : undefined;
    lenDesc = isArray
      ? Object.getOwnPropertyDescriptor(val, "length")
      : undefined;
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while inspecting array at ${path} (hostile Proxy trap)`,
      ),
    );
  }
  if (!isArray) {
    // Also covers array-likes (`{ length: N }`) — they are not arrays.
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `expected a dense array at ${path}, got a non-array (or array-like) value`,
      ),
    );
  }
  if (proto !== Array.prototype && proto !== null) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `array at ${path} has a non-plain prototype`,
      ),
    );
  }
  if (!lenDesc || "get" in lenDesc || "set" in lenDesc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `array "length" at ${path} is missing or an accessor`,
      ),
    );
  }
  const len = lenDesc.value;
  if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `array "length" at ${path} is not a non-negative safe integer`,
      ),
    );
  }
  if (len > maxLen) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `array at ${path} has ${len} items, exceeding the bound ${maxLen}`,
      ),
    );
  }
  if (counter !== undefined) {
    counter.count += 1;
    if (counter.count > MAX_TOTAL_NODES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          path,
          `document exceeds MAX_TOTAL_NODES (${MAX_TOTAL_NODES}) at ${path}`,
        ),
      );
    }
  }
  // GUARD (break-and-restore target): only the indices and "length" may be
  // own keys of a dense array. Prototype-polluting names are refused with
  // PROTOTYPE_POLLUTION before any descriptor read; ANY other extra own key
  // (enumerable or not) is refused with HOSTILE_INPUT. The own-key count is
  // bounded first (a dense array of length <= maxLen can legitimately carry
  // at most maxLen + 1 own keys), so an attacker-sized key list is refused
  // before the walk.
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(val as Record<string, unknown>);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while enumerating the own keys of the array at ${path}`,
      ),
    );
  }
  if (ownKeys.length > maxLen + 1) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `array at ${path} has ${ownKeys.length} own keys, exceeding the bound ${maxLen + 1}`,
      ),
    );
  }
  for (const key of ownKeys) {
    if (key === "length") continue;
    const index = Number(key);
    if (
      Number.isSafeInteger(index) &&
      index >= 0 &&
      index < len &&
      String(index) === key
    ) {
      continue;
    }
    if (POLLUTING_KEYS.has(key)) {
      return err(
        new OntologyCodecError(
          "PROTOTYPE_POLLUTION",
          path,
          `refusing prototype-polluting key "${safeEcho(key)}" on the array at ${path}`,
        ),
      );
    }
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `array at ${path} carries an extra own key "${safeEcho(key)}" (only indices and "length" are permitted)`,
      ),
    );
  }
  const items: unknown[] = [];
  for (let i = 0; i < len; i++) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(val, String(i));
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while reading index ${i} at ${path}`,
        ),
      );
    }
    if (!desc) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `sparse array hole at index ${i} of ${path}`,
        ),
      );
    }
    if ("get" in desc || "set" in desc) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `accessor at index ${i} of ${path} (getters are never invoked)`,
        ),
      );
    }
    items.push(desc.value);
  }
  return ok(items);
}

export interface PlainObjectRead {
  readonly record: Readonly<Record<string, unknown>>;
  readonly keys: readonly string[];
}

/**
 * Read an untrusted plain object with a BOUNDED own-key enumeration: a
 * `for...in` scan counts own enumerable keys with an early return, refusing an
 * enormous key count BEFORE any key list is materialized. Non-enumerable own
 * keys are refused via a getOwnPropertyNames count comparison, and
 * prototype-polluting keys are rejected BEFORE any descriptor read.
 */
export function readPlainObject(
  raw: unknown,
  maxKeys: number,
  path: string,
  isProxy?: IsProxyDetector,
  counter?: NodeCounter,
): Result<PlainObjectRead> {
  const plain = isPlainObjectSafe(raw, path, isProxy);
  if (!plain.success) return plain;
  if (!plain.value) {
    if (typeof raw === "object" && raw !== null) {
      // A non-null object with a non-plain prototype (class instance, exotic
      // object) at the trust boundary is HOSTILE input.
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `expected a plain object at ${path}, got a non-plain object`,
        ),
      );
    }
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `expected a plain object at ${path}, got ${raw === null ? "null" : typeof raw}`,
      ),
    );
  }
  if (counter !== undefined) {
    counter.count += 1;
    if (counter.count > MAX_TOTAL_NODES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          path,
          `document exceeds MAX_TOTAL_NODES (${MAX_TOTAL_NODES}) at ${path}`,
        ),
      );
    }
  }
  const enumerableKeys: string[] = [];
  try {
    for (const key in raw as Record<string, unknown>) {
      if (Object.prototype.hasOwnProperty.call(raw, key)) {
        if (POLLUTING_KEYS.has(key)) {
          return err(
            new OntologyCodecError(
              "PROTOTYPE_POLLUTION",
              path,
              `refusing prototype-polluting key "${safeEcho(key)}" at ${path}`,
            ),
          );
        }
        enumerableKeys.push(key);
        if (enumerableKeys.length > maxKeys) {
          return err(
            new OntologyCodecError(
              "BOUNDS_EXCEEDED",
              path,
              `object at ${path} exceeds ${maxKeys} keys before key materialization`,
            ),
          );
        }
      }
    }
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while enumerating keys at ${path}`,
      ),
    );
  }
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(raw as Record<string, unknown>);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while enumerating keys at ${path}`,
      ),
    );
  }
  // GUARD (break-and-restore target): the own-key count bound is enforced
  // BEFORE any per-key descriptor read or record allocation. Non-enumerable
  // own keys bypass the bounded `for...in` scan above (it counts enumerable
  // keys only), so an object carrying many non-enumerable own keys is refused
  // here against min(maxKeys, MAX_OBJECT_FIELDS) instead of slipping through
  // to an attacker-sized key walk.
  const keyBound = Math.min(maxKeys, MAX_OBJECT_FIELDS);
  if (keys.length > keyBound) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `object at ${path} has ${keys.length} own keys, exceeding the bound ${keyBound}`,
      ),
    );
  }
  const enumerableSet = new Set(enumerableKeys);
  const record: Record<string, unknown> = {};
  for (const key of keys) {
    if (!enumerableSet.has(key)) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `object at ${path} carries the non-enumerable own key "${safeEcho(key)}"`,
        ),
      );
    }
    const valueResult = readOwnDataProperty(raw, key, path, isProxy);
    if (!valueResult.success) return valueResult;
    record[key] = valueResult.value;
  }
  return ok({ record, keys });
}

/** Read a bounded, non-empty string. */
export function readBoundedString(
  raw: unknown,
  path: string,
  isProxy?: IsProxyDetector,
): Result<string> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  if (typeof raw !== "string" || raw.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `expected a non-empty string at ${path}, got ${raw === null ? "null" : typeof raw}`,
      ),
    );
  }
  if (raw.length > MAX_STRING_LENGTH) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `string at ${path} has ${raw.length} characters, exceeding MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
      ),
    );
  }
  return ok(raw);
}

/** Read an ontology identifier (validated against IDENTIFIER_RE). */
export function readIdentifier(
  raw: unknown,
  path: string,
  isProxy?: IsProxyDetector,
): Result<string> {
  const strResult = readBoundedString(raw, path, isProxy);
  if (!strResult.success) return strResult;
  const value = strResult.value;
  if (!IDENTIFIER_RE.test(value)) {
    return err(
      new OntologyCodecError(
        "INVALID_IDENTIFIER",
        path,
        `identifier "${safeEcho(value)}" at ${path} fails ^[A-Za-z][A-Za-z0-9_]{0,62}$`,
      ),
    );
  }
  return ok(value);
}

/**
 * Read a JWT / PostgreSQL GUC claim name: a bounded non-empty string that
 * matches CLAIM_NAME_RE and carries no path traversal. Fails closed with the
 * same error taxonomy as `readIdentifier`.
 */
function readClaimName(
  raw: unknown,
  path: string,
  isProxy?: IsProxyDetector,
): Result<string> {
  const strResult = readBoundedString(raw, path, isProxy);
  if (!strResult.success) return strResult;
  const value = strResult.value;
  if (
    !CLAIM_NAME_RE.test(value) ||
    value.includes("..") ||
    value.endsWith(".")
  ) {
    return err(
      new OntologyCodecError(
        "INVALID_IDENTIFIER",
        path,
        `claim name "${safeEcho(value)}" at ${path} fails ^[A-Za-z_][A-Za-z0-9_.]{0,62}$ (no "..", no trailing ".")`,
      ),
    );
  }
  return ok(value);
}

/** Read a finite, safe-integer-or-float number (NaN and Infinity are refused). */
export function readFiniteNumber(
  raw: unknown,
  path: string,
  isProxy?: IsProxyDetector,
): Result<number> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `expected a finite number at ${path}, got ${raw === null ? "null" : typeof raw}`,
      ),
    );
  }
  return ok(raw);
}

// ---------------------------------------------------------------------------
// Semantic validation
// ---------------------------------------------------------------------------

export interface OntologyDecodeOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED at runtime. */
  isProxy?: IsProxyDetector;
  /** Bounded contexts declared in the workspace manifest. */
  knownBoundedContexts: ReadonlySet<string>;
}

interface SemanticEnv {
  /**
   * The membership function captured from a data descriptor during options
   * validation — never re-read from `knownBoundedContexts` at query time, so
   * an inherited getter cannot run per membership check.
   */
  readonly has: (value: string) => boolean;
}

function registerUniqueName(
  seen: Set<string>,
  name: string,
  path: string,
): Result<void> {
  if (seen.has(name)) {
    return err(
      new OntologyCodecError(
        "DUPLICATE_NAME",
        path,
        `duplicate name "${safeEcho(name)}" at ${path}`,
      ),
    );
  }
  seen.add(name);
  return ok(undefined);
}

/**
 * Validate that every entity (and kinetic action) bounded_context is a member
 * of the manifest-declared set. GUARD (break-and-restore target): the
 * `!knownBoundedContexts.has(boundedContext)` check in
 * `validateOntologySemantics`.
 */
function validateBoundedContexts(
  doc: OntologyDocument,
  env: SemanticEnv,
): Result<void> {
  for (const entity of doc.entities) {
    if (entity.bounded_context !== undefined) {
      let known = true;
      try {
        known = env.has(entity.bounded_context);
      } catch {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            `entities[${entity.name}].bounded_context`,
            "membership check threw while reading knownBoundedContexts",
          ),
        );
      }
      if (!known) {
        return err(
          new OntologyCodecError(
            "UNKNOWN_BOUNDED_CONTEXT",
            `entities[${entity.name}].bounded_context`,
            `bounded_context "${safeEcho(entity.bounded_context)}" is not a known bounded context`,
          ),
        );
      }
    }
  }
  for (const action of doc.kinetic_actions) {
    // GUARD (break-and-restore target): knownBoundedContexts membership.
    let known = true;
    try {
      known = env.has(action.bounded_context);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          `kinetic_actions[${action.name}].bounded_context`,
          "membership check threw while reading knownBoundedContexts",
        ),
      );
    }
    if (!known) {
      return err(
        new OntologyCodecError(
          "UNKNOWN_BOUNDED_CONTEXT",
          `kinetic_actions[${action.name}].bounded_context`,
          `bounded_context "${safeEcho(action.bounded_context)}" is not a known bounded context`,
        ),
      );
    }
  }
  return ok(undefined);
}

/**
 * Validate that every role named by a kinetic action is declared in
 * `access.roles`. GUARD (break-and-restore target): the `false`
 * check in `validateActionRoles`.
 */
function validateActionRoles(
  doc: OntologyDocument,
  roleMap: ReadonlySet<string>,
): Result<void> {
  for (const action of doc.kinetic_actions) {
    for (const role of action.allowed_roles) {
      if (!roleMap.has(role)) {
        return err(
          new OntologyCodecError(
            "UNKNOWN_ROLE",
            `kinetic_actions[${action.name}].allowed_roles`,
            `role "${safeEcho(role)}" is not declared in access.roles`,
          ),
        );
      }
    }
  }
  return ok(undefined);
}

/**
 * Validate that every entity sensitivity_group is readable by at least one
 * role. GUARD (break-and-restore target): the `!readableGroups.has(...)`
 * check in `validateSensitivityGroups`.
 */
function validateSensitivityGroups(
  doc: OntologyDocument,
  readableGroups: ReadonlySet<string>,
): Result<void> {
  for (const entity of doc.entities) {
    if (!readableGroups.has(entity.sensitivity_group)) {
      return err(
        new OntologyCodecError(
          "UNREADABLE_SENSITIVITY_GROUP",
          `entities[${entity.name}].sensitivity_group`,
          `sensitivity_group "${safeEcho(entity.sensitivity_group)}" is readable by no role in access.roles`,
        ),
      );
    }
  }
  return ok(undefined);
}

/**
 * Validate entity references. GUARD (break-and-restore target): the
 * `!entityMap.has(entityName)` check in `validateEntityRef`.
 */
function validateEntityRef(
  ref: string,
  path: string,
  entityMap: ReadonlyMap<string, OntologyEntity>,
  what: string,
): Result<OntologyEntity> {
  const entity = entityMap.get(ref);
  if (entity === undefined) {
    return err(
      new OntologyCodecError(
        "UNKNOWN_ENTITY",
        path,
        `${what} names the undeclared entity "${safeEcho(ref)}"`,
      ),
    );
  }
  return ok(entity);
}

/**
 * Validate a field reference on an entity. GUARD (break-and-restore target):
 * the `!fieldMap.has(fieldName)` check in `validateFieldRef`.
 */
function validateFieldRef(
  entity: OntologyEntity,
  fieldName: string,
  path: string,
): Result<OntologyProperty> {
  const prop = entity.properties[fieldName];
  if (prop === undefined) {
    return err(
      new OntologyCodecError(
        "UNKNOWN_FIELD",
        path,
        `field "${safeEcho(fieldName)}" is not declared on entity "${safeEcho(entity.name)}"`,
      ),
    );
  }
  return ok(prop);
}

/** Operator/type compatibility for invariants. */
export function isOperatorCompatible(
  type: OntologyPropertyType,
  op: string,
): boolean {
  switch (op) {
    case "eq":
    case "neq":
      return true;
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return type === "number";
    case "in":
      return (
        type === "string" ||
        type === "uuid" ||
        type === "number" ||
        type === "enum"
      );
    default:
      return false;
  }
}

/** Value/type/enum compatibility for invariants. */
export function isValueCompatible(
  prop: OntologyProperty,
  op: string,
  value: OntologyInvariant["value"],
): boolean {
  const scalarOk = (v: string | number | boolean): boolean => {
    switch (prop.type) {
      case "number":
        return typeof v === "number" && Number.isFinite(v);
      case "boolean":
        return typeof v === "boolean";
      case "enum":
        return (
          typeof v === "string" &&
          prop.enum_values !== undefined &&
          prop.enum_values.includes(v)
        );
      case "uuid":
      case "string":
        return typeof v === "string";
    }
  };
  if (op === "in") {
    return Array.isArray(value) && value.every((v) => scalarOk(v));
  }
  return scalarOk(value as string | number | boolean);
}

/**
 * Validate one invariant: field existence (payload for `entity` scope, target
 * entity for `target` scope), operator/type compatibility and
 * value/type/enum compatibility. GUARD (break-and-restore targets): the
 * `!isOperatorCompatible(...)` and `!isValueCompatible(...)` checks in
 * `validateInvariant`.
 */
function validateInvariant(
  action: OntologyKineticAction,
  invariant: OntologyInvariant,
  index: number,
  targetEntity: OntologyEntity,
): Result<void> {
  const path = `kinetic_actions[${action.name}].invariants[${index}]`;
  const fieldEntity =
    invariant.scope === "entity"
      ? ({
          name: action.name,
          properties: action.payload,
        } as unknown as OntologyEntity)
      : targetEntity;
  const fieldLabel =
    invariant.scope === "entity"
      ? "payload"
      : `target entity ${targetEntity.name}`;
  const propResult = validateFieldRef(
    fieldEntity,
    invariant.field,
    `${path}.field`,
  );
  if (!propResult.success) {
    return err(
      new OntologyCodecError(
        "UNKNOWN_FIELD",
        `${path}.field`,
        `invariant field "${safeEcho(invariant.field)}" is not declared on the action ${fieldLabel}`,
      ),
    );
  }
  const prop = propResult.value;
  if (!isOperatorCompatible(prop.type, invariant.op)) {
    return err(
      new OntologyCodecError(
        "INCOMPATIBLE_OPERATOR",
        `${path}.op`,
        `operator "${safeEcho(invariant.op)}" is not compatible with field type "${prop.type}"`,
      ),
    );
  }
  // GUARD (break-and-restore target): `in` without a list is an operator/
  // shape mismatch (brief §4) — refused with INCOMPATIBLE_OPERATOR, not
  // deferred to the value check's INVALID_VALUE_TYPE.
  if (invariant.op === "in" && !Array.isArray(invariant.value)) {
    return err(
      new OntologyCodecError(
        "INCOMPATIBLE_OPERATOR",
        `${path}.op`,
        `operator "in" requires a list value, got a scalar at ${path}`,
      ),
    );
  }
  if (!isValueCompatible(prop, invariant.op, invariant.value)) {
    return err(
      new OntologyCodecError(
        "INVALID_VALUE_TYPE",
        `${path}.value`,
        `invariant value is not compatible with field type "${prop.type}"${prop.type === "enum" ? ` (enum of ${prop.enum_values?.length ?? 0} values)` : ""}`,
      ),
    );
  }
  return ok(undefined);
}

/**
 * Validate links: existence of both endpoints and both join fields, plus
 * cardinality/join consistency. GUARD (break-and-restore targets): the
 * `!entityMap.has(link.from) || !entityMap.has(link.to)` check in
 * `validateLinks` and the `!isCardinalityConsistent(...)` check.
 */
function validateLinks(
  doc: OntologyDocument,
  entityMap: ReadonlyMap<string, OntologyEntity>,
): Result<void> {
  for (const link of doc.links) {
    const path = `links[${link.name}]`;
    const fromResult = validateEntityRef(
      link.from,
      `${path}.from`,
      entityMap,
      `link`,
    );
    if (!fromResult.success) {
      return err(
        new OntologyCodecError(
          "DANGLING_LINK",
          `${path}.from`,
          `link endpoint names the undeclared entity "${safeEcho(link.from)}"`,
        ),
      );
    }
    const toResult = validateEntityRef(
      link.to,
      `${path}.to`,
      entityMap,
      `link`,
    );
    if (!toResult.success) {
      return err(
        new OntologyCodecError(
          "DANGLING_LINK",
          `${path}.to`,
          `link endpoint names the undeclared entity "${safeEcho(link.to)}"`,
        ),
      );
    }
    const from = fromResult.value;
    const to = toResult.value;
    const fromField = validateFieldRef(
      from,
      link.join.from_field,
      `${path}.join.from_field`,
    );
    if (!fromField.success) {
      return err(
        new OntologyCodecError(
          "UNKNOWN_FIELD",
          `${path}.join.from_field`,
          `join field "${safeEcho(link.join.from_field)}" is not declared on entity "${safeEcho(link.from)}"`,
        ),
      );
    }
    const toField = validateFieldRef(
      to,
      link.join.to_field,
      `${path}.join.to_field`,
    );
    if (!toField.success) {
      return err(
        new OntologyCodecError(
          "UNKNOWN_FIELD",
          `${path}.join.to_field`,
          `join field "${safeEcho(link.join.to_field)}" is not declared on entity "${safeEcho(link.to)}"`,
        ),
      );
    }
    if (!isCardinalityConsistent(link.cardinality, link.join, from, to)) {
      return err(
        new OntologyCodecError(
          "CARDINALITY_MISMATCH",
          path,
          `cardinality "${link.cardinality}" contradicts the join specification`,
        ),
      );
    }
  }
  return ok(undefined);
}

/**
 * Cardinality/join consistency:
 * - `one_to_one` requires BOTH join fields to be identity keys (unique-to-unique),
 * - `one_to_many` / `many_to_one` require the two join fields to have the SAME
 *   property type (the equality must be well-typed on both sides),
 * - `many_to_many` accepts any declared join fields (junction handled later).
 */
export function isCardinalityConsistent(
  cardinality: OntologyCardinality,
  join: { readonly from_field: string; readonly to_field: string },
  from: OntologyEntity,
  to: OntologyEntity,
): boolean {
  const fromKey = from.identity_keys.includes(join.from_field);
  const toKey = to.identity_keys.includes(join.to_field);
  switch (cardinality) {
    case "one_to_one":
      return fromKey && toKey;
    case "one_to_many":
    case "many_to_one":
      return (
        from.properties[join.from_field]?.type ===
        to.properties[join.to_field]?.type
      );
    case "many_to_many":
      return true;
  }
}

/**
 * Semantic validation over the decoded document. Entity cycles are ALLOWED —
 * entity references here are validated, not traversed.
 */
function validateOntologySemantics(
  doc: OntologyDocument,
  env: SemanticEnv,
): Result<void> {
  const roleMap = new Set<string>(Object.keys(doc.access.roles));
  const readableGroups = new Set<string>();
  for (const groups of Object.values(doc.access.roles)) {
    for (const group of groups) readableGroups.add(group);
  }
  const entityMap = new Map<string, OntologyEntity>();
  for (const entity of doc.entities) entityMap.set(entity.name, entity);

  const bounded = validateBoundedContexts(doc, env);
  if (!bounded.success) return bounded;
  const groups = validateSensitivityGroups(doc, readableGroups);
  if (!groups.success) return groups;
  const roles = validateActionRoles(doc, roleMap);
  if (!roles.success) return roles;
  const links = validateLinks(doc, entityMap);
  if (!links.success) return links;
  for (const action of doc.kinetic_actions) {
    const targetResult = validateEntityRef(
      action.target,
      `kinetic_actions[${action.name}].target`,
      entityMap,
      `kinetic action target`,
    );
    if (!targetResult.success) {
      return err(
        new OntologyCodecError(
          "UNKNOWN_ENTITY",
          `kinetic_actions[${action.name}].target`,
          `kinetic action target names the undeclared entity "${safeEcho(action.target)}"`,
        ),
      );
    }
    for (let i = 0; i < action.invariants.length; i++) {
      const invariant = validateInvariant(
        action,
        action.invariants[i],
        i,
        targetResult.value,
      );
      if (!invariant.success) return invariant;
    }
  }
  return ok(undefined);
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

/**
 * Read the OPTIONAL `certification_status` field of an entity / property /
 * link / kinetic action at the trust boundary. Absent means `"draft"` and is
 * omitted from the AST so existing snapshots stay byte-identical.
 */
function readOptionalCertificationStatus(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
): Result<OntologyCertificationStatus | undefined> {
  if (raw === undefined) return ok(undefined);
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  if (typeof raw !== "string" || !SUPPORTED_CERTIFICATION_STATUSES.has(raw)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `certification_status "${safeEcho(raw)}" is not a supported certification status`,
      ),
    );
  }
  return ok(raw as OntologyCertificationStatus);
}

function readProperties(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
  counter: NodeCounter,
): Result<Readonly<Record<string, OntologyProperty>>> {
  const objResult = readPlainObject(
    raw,
    MAX_FIELDS_PER_ENTITY,
    path,
    isProxy,
    counter,
  );
  if (!objResult.success) return objResult;
  const props: Record<string, OntologyProperty> = {};
  for (const key of objResult.value.keys) {
    const keyResult = readIdentifier(key, `${path}.${safeEcho(key)}`);
    if (!keyResult.success) return keyResult;
    const propPath = `${path}.${key}`;
    const propResult = readPlainObject(
      objResult.value.record[key],
      8,
      propPath,
      isProxy,
      counter,
    );
    if (!propResult.success) return propResult;
    const record = propResult.value.record;
    const typeResult = readOwnDataProperty(
      propResult.value.record,
      "type",
      propPath,
      isProxy,
    );
    if (!typeResult.success) return typeResult;
    const type = typeResult.value;
    if (typeof type !== "string" || !SUPPORTED_PROPERTY_TYPES.has(type)) {
      return err(
        new OntologyCodecError(
          "UNSUPPORTED_TYPE",
          `${propPath}.type`,
          `property type "${safeEcho(type)}" is not a supported property type`,
        ),
      );
    }
    let enumValues: readonly string[] | undefined;
    if (type === "enum") {
      const valuesRaw = record["enum_values"];
      if (valuesRaw === undefined) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `${propPath}.enum_values`,
            `enum property at ${propPath} is missing "enum_values"`,
          ),
        );
      }
      const dense = readDenseArray(
        valuesRaw,
        MAX_ENUM_VALUES,
        `${propPath}.enum_values`,
        isProxy,
        counter,
      );
      if (!dense.success) return dense;
      if (dense.value.length < 1) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `${propPath}.enum_values`,
            `enum property at ${propPath} has an empty "enum_values" array`,
          ),
        );
      }
      const strs: string[] = [];
      for (const v of dense.value) {
        if (typeof v !== "string" || v.length === 0) {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${propPath}.enum_values`,
              `enum at ${propPath} contains a non-string value`,
            ),
          );
        }
        if (v.length > MAX_STRING_LENGTH) {
          return err(
            new OntologyCodecError(
              "BOUNDS_EXCEEDED",
              `${propPath}.enum_values`,
              `enum value at ${propPath} exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
            ),
          );
        }
        strs.push(v);
      }
      enumValues = strs;
    } else {
      const hasEnum = hasOwnDataProperty(
        record,
        "enum_values",
        propPath,
        isProxy,
      );
      if (!hasEnum.success) return hasEnum;
      if (hasEnum.value) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `${propPath}.enum_values`,
            `non-enum property at ${propPath} must not carry "enum_values"`,
          ),
        );
      }
    }
    const prop: {
      type: OntologyPropertyType;
      enum_values?: readonly string[];
      description?: string;
      certification_status?: OntologyCertificationStatus;
    } = {
      type: type as OntologyPropertyType,
    };
    if (enumValues !== undefined) prop.enum_values = enumValues;
    const descRaw = record["description"];
    if (descRaw !== undefined) {
      const descResult = readBoundedString(
        descRaw,
        `${propPath}.description`,
        isProxy,
      );
      if (!descResult.success) return descResult;
      prop.description = descResult.value;
    }
    const certResult = readOptionalCertificationStatus(
      record["certification_status"],
      `${propPath}.certification_status`,
      isProxy,
    );
    if (!certResult.success) return certResult;
    if (certResult.value !== undefined) {
      prop.certification_status = certResult.value;
    }
    props[key] = prop;
  }
  return ok(props);
}

function readInvariant(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
  counter: NodeCounter,
): Result<OntologyInvariant> {
  const objResult = readPlainObject(raw, 8, path, isProxy, counter);
  if (!objResult.success) return objResult;
  const record = objResult.value.record;
  const required = ["scope", "field", "op", "value"] as const;
  for (const key of required) {
    const valueResult = readOwnDataProperty(
      record,
      key,
      `${path}.${key}`,
      isProxy,
    );
    if (!valueResult.success) return valueResult;
    if (valueResult.value === undefined) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.${key}`,
          `invariant at ${path} is missing the required key "${key}"`,
        ),
      );
    }
  }
  const scope = record["scope"];
  if (typeof scope !== "string" || !SUPPORTED_INVARIANT_SCOPES.has(scope)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.scope`,
        `invariant scope "${safeEcho(scope)}" is not a supported scope`,
      ),
    );
  }
  const field = readIdentifier(record["field"], `${path}.field`, isProxy);
  if (!field.success) return field;
  const op = record["op"];
  if (typeof op !== "string" || !SUPPORTED_INVARIANT_OPS.has(op)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.op`,
        `invariant op "${safeEcho(op)}" is not a supported op`,
      ),
    );
  }
  const value = record["value"];
  let parsedValue: OntologyInvariant["value"];
  // GUARD (break-and-restore target): the fail-closed Proxy gate runs BEFORE
  // ANY reflection on the invariant value — including Array.isArray. A revoked
  // Proxy passes the detector but throws on every reflection, so the
  // Array.isArray read is also wrapped: a revoked Proxy must surface as
  // HOSTILE_INPUT, never escape decodeOntology as a throw.
  const valueGate = proxyGate(value, `${path}.value`, isProxy);
  if (valueGate) return err(valueGate);
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        `${path}.value`,
        `reflection threw while inspecting the invariant value at ${path} (revoked Proxy)`,
      ),
    );
  }
  if (isArray) {
    const dense = readDenseArray(
      value,
      MAX_ENUM_VALUES,
      `${path}.value`,
      isProxy,
      counter,
    );
    if (!dense.success) return dense;
    const parts: (string | number)[] = [];
    for (const v of dense.value) {
      if (typeof v === "string") {
        if (v.length > MAX_STRING_LENGTH) {
          return err(
            new OntologyCodecError(
              "BOUNDS_EXCEEDED",
              `${path}.value`,
              `list value at ${path} exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
            ),
          );
        }
        parts.push(v);
      } else if (typeof v === "number" && Number.isFinite(v)) {
        parts.push(v);
      } else {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `${path}.value`,
            `list value at ${path} contains a non-string/non-finite-number item`,
          ),
        );
      }
    }
    parsedValue = parts;
  } else if (typeof value === "string") {
    if (value.length > MAX_STRING_LENGTH) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          `${path}.value`,
          `string value at ${path} exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
        ),
      );
    }
    parsedValue = value;
  } else if (typeof value === "number" && Number.isFinite(value)) {
    parsedValue = value;
  } else if (typeof value === "boolean") {
    parsedValue = value;
  } else {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.value`,
        `invariant value at ${path} is not a string, finite number, boolean, or dense list`,
      ),
    );
  }
  return ok({
    scope: scope as OntologyInvariant["scope"],
    field: field.value,
    op: op as OntologyInvariant["op"],
    value: parsedValue,
  });
}

function readKineticAction(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
  counter: NodeCounter,
  seenNames: Set<string>,
): Result<OntologyKineticAction> {
  const objResult = readPlainObject(raw, 16, path, isProxy, counter);
  if (!objResult.success) return objResult;
  const record = objResult.value.record;
  const name = readIdentifier(record["name"], `${path}.name`, isProxy);
  if (!name.success) return name;
  const nameResult = registerUniqueName(seenNames, name.value, `${path}.name`);
  if (!nameResult.success) return nameResult;
  const boundedContext = readIdentifier(
    record["bounded_context"],
    `${path}.bounded_context`,
    isProxy,
  );
  if (!boundedContext.success) return boundedContext;
  const target = readIdentifier(record["target"], `${path}.target`, isProxy);
  if (!target.success) return target;
  const rolesRaw = record["allowed_roles"];
  if (rolesRaw === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.allowed_roles`,
        `kinetic action at ${path} is missing "allowed_roles"`,
      ),
    );
  }
  const rolesDense = readDenseArray(
    rolesRaw,
    MAX_ALLOWED_ROLES,
    `${path}.allowed_roles`,
    isProxy,
    counter,
  );
  if (!rolesDense.success) return rolesDense;
  const allowedRoles: string[] = [];
  for (const role of rolesDense.value) {
    const roleResult = readIdentifier(role, `${path}.allowed_roles`, isProxy);
    if (!roleResult.success) return roleResult;
    allowedRoles.push(roleResult.value);
  }
  if (record["payload"] === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.payload`,
        `kinetic action at ${path} is missing "payload"`,
      ),
    );
  }
  const payload = readProperties(
    record["payload"],
    `${path}.payload`,
    isProxy,
    counter,
  );
  if (!payload.success) return payload;
  const invariantsRaw = record["invariants"];
  if (invariantsRaw === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.invariants`,
        `kinetic action at ${path} is missing "invariants"`,
      ),
    );
  }
  const invariantsDense = readDenseArray(
    invariantsRaw,
    MAX_INVARIANTS,
    `${path}.invariants`,
    isProxy,
    counter,
  );
  if (!invariantsDense.success) return invariantsDense;
  const invariants: OntologyInvariant[] = [];
  for (let i = 0; i < invariantsDense.value.length; i++) {
    const invariant = readInvariant(
      invariantsDense.value[i],
      `${path}.invariants[${i}]`,
      isProxy,
      counter,
    );
    if (!invariant.success) return invariant;
    invariants.push(invariant.value);
  }
  const certResult = readOptionalCertificationStatus(
    record["certification_status"],
    `${path}.certification_status`,
    isProxy,
  );
  if (!certResult.success) return certResult;
  const approvalRaw = record["requires_approval"];
  if (approvalRaw !== undefined && typeof approvalRaw !== "boolean") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.requires_approval`,
        `"requires_approval" at ${path}.requires_approval must be a boolean when present`,
      ),
    );
  }
  return ok({
    name: name.value,
    bounded_context: boundedContext.value,
    target: target.value,
    allowed_roles: allowedRoles,
    payload: payload.value,
    invariants,
    ...(certResult.value !== undefined
      ? { certification_status: certResult.value }
      : {}),
    ...(approvalRaw !== undefined ? { requires_approval: approvalRaw } : {}),
  });
}

/**
 * Read ONE structured provenance entry: a plain object carrying `connector`,
 * `key_column`, and exactly one of `table` / `document_set` — all validated
 * identifiers. Presence is distinguished from an `undefined` value via
 * `hasOwnDataProperty` so a present-but-undefined key is treated as absent.
 */
function readStructuredProvenanceEntry(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
  counter: NodeCounter,
): Result<OntologyStructuredProvenance> {
  const objResult = readPlainObject(raw, 8, path, isProxy, counter);
  if (!objResult.success) return objResult;
  const record = objResult.value.record;
  const connector = readIdentifier(
    record["connector"],
    `${path}.connector`,
    isProxy,
  );
  if (!connector.success) return connector;
  const keyColumn = readIdentifier(
    record["key_column"],
    `${path}.key_column`,
    isProxy,
  );
  if (!keyColumn.success) return keyColumn;
  const tableHas = hasOwnDataProperty(
    record,
    "table",
    `${path}.table`,
    isProxy,
  );
  if (!tableHas.success) return tableHas;
  const documentSetHas = hasOwnDataProperty(
    record,
    "document_set",
    `${path}.document_set`,
    isProxy,
  );
  if (!documentSetHas.success) return documentSetHas;
  const tableDefined = tableHas.value && record["table"] !== undefined;
  const documentSetDefined =
    documentSetHas.value && record["document_set"] !== undefined;
  if (tableDefined && documentSetDefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `structured provenance entry at ${path} declares both "table" and "document_set"`,
      ),
    );
  }
  if (!tableDefined && !documentSetDefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `structured provenance entry at ${path} declares neither "table" nor "document_set"`,
      ),
    );
  }
  if (tableDefined) {
    const table = readIdentifier(record["table"], `${path}.table`, isProxy);
    if (!table.success) return table;
    return ok({
      connector: connector.value,
      table: table.value,
      key_column: keyColumn.value,
    });
  }
  const documentSet = readIdentifier(
    record["document_set"],
    `${path}.document_set`,
    isProxy,
  );
  if (!documentSet.success) return documentSet;
  return ok({
    connector: connector.value,
    document_set: documentSet.value,
    key_column: keyColumn.value,
  });
}

function readEntity(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
  counter: NodeCounter,
  seenNames: Set<string>,
): Result<OntologyEntity> {
  const objResult = readPlainObject(raw, 16, path, isProxy, counter);
  if (!objResult.success) return objResult;
  const record = objResult.value.record;
  const name = readIdentifier(record["name"], `${path}.name`, isProxy);
  if (!name.success) return name;
  const nameResult = registerUniqueName(seenNames, name.value, `${path}.name`);
  if (!nameResult.success) return nameResult;
  const sensitivity = readBoundedString(
    record["sensitivity_group"],
    `${path}.sensitivity_group`,
    isProxy,
  );
  if (!sensitivity.success) return sensitivity;
  const identityRaw = record["identity_keys"];
  if (identityRaw === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.identity_keys`,
        `entity at ${path} is missing "identity_keys"`,
      ),
    );
  }
  const identityDense = readDenseArray(
    identityRaw,
    MAX_IDENTITY_KEYS,
    `${path}.identity_keys`,
    isProxy,
    counter,
  );
  if (!identityDense.success) return identityDense;
  const identityKeys: string[] = [];
  for (const key of identityDense.value) {
    const keyResult = readIdentifier(key, `${path}.identity_keys`, isProxy);
    if (!keyResult.success) return keyResult;
    identityKeys.push(keyResult.value);
  }
  if (record["properties"] === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.properties`,
        `entity at ${path} is missing "properties"`,
      ),
    );
  }
  const properties = readProperties(
    record["properties"],
    `${path}.properties`,
    isProxy,
    counter,
  );
  if (!properties.success) return properties;
  let provenance: readonly string[] | undefined;
  const provRaw = record["provenance"];
  if (provRaw !== undefined) {
    const provDense = readDenseArray(
      provRaw,
      MAX_PROVENANCE,
      `${path}.provenance`,
      isProxy,
      counter,
    );
    if (!provDense.success) return provDense;
    const entries: string[] = [];
    for (const entry of provDense.value) {
      const entryResult = readBoundedString(
        entry,
        `${path}.provenance`,
        isProxy,
      );
      if (!entryResult.success) return entryResult;
      entries.push(entryResult.value);
    }
    provenance = entries;
  }
  let boundedContext: string | undefined;
  const bcRaw = record["bounded_context"];
  if (bcRaw !== undefined) {
    // GUARD (break-and-restore target): bounded_context is an identifier, not
    // merely a bounded string — the identifier regex applies BEFORE the
    // knownBoundedContexts membership check in validateBoundedContexts, so an
    // invalid name cannot reach downstream emitters even when it is declared.
    const bcResult = readIdentifier(bcRaw, `${path}.bounded_context`, isProxy);
    if (!bcResult.success) return bcResult;
    boundedContext = bcResult.value;
  }
  let structuredProvenance: readonly OntologyStructuredProvenance[] | undefined;
  const spRaw = record["structured_provenance"];
  if (spRaw !== undefined) {
    const spDense = readDenseArray(
      spRaw,
      MAX_PROVENANCE,
      `${path}.structured_provenance`,
      isProxy,
      counter,
    );
    if (!spDense.success) return spDense;
    const entries: OntologyStructuredProvenance[] = [];
    for (let i = 0; i < spDense.value.length; i++) {
      const entryResult = readStructuredProvenanceEntry(
        spDense.value[i],
        `${path}.structured_provenance[${i}]`,
        isProxy,
        counter,
      );
      if (!entryResult.success) return entryResult;
      entries.push(entryResult.value);
    }
    structuredProvenance = entries;
  }
  const certResult = readOptionalCertificationStatus(
    record["certification_status"],
    `${path}.certification_status`,
    isProxy,
  );
  if (!certResult.success) return certResult;
  return ok({
    name: name.value,
    sensitivity_group: sensitivity.value,
    identity_keys: identityKeys,
    properties: properties.value,
    ...(provenance !== undefined ? { provenance } : {}),
    ...(structuredProvenance !== undefined
      ? { structured_provenance: structuredProvenance }
      : {}),
    ...(boundedContext !== undefined
      ? { bounded_context: boundedContext }
      : {}),
    ...(certResult.value !== undefined
      ? { certification_status: certResult.value }
      : {}),
  });
}

function readLink(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
  counter: NodeCounter,
  seenNames: Set<string>,
): Result<OntologyLink> {
  const objResult = readPlainObject(raw, 8, path, isProxy, counter);
  if (!objResult.success) return objResult;
  const record = objResult.value.record;
  const name = readIdentifier(record["name"], `${path}.name`, isProxy);
  if (!name.success) return name;
  const nameResult = registerUniqueName(seenNames, name.value, `${path}.name`);
  if (!nameResult.success) return nameResult;
  const from = readIdentifier(record["from"], `${path}.from`, isProxy);
  if (!from.success) return from;
  const to = readIdentifier(record["to"], `${path}.to`, isProxy);
  if (!to.success) return to;
  const cardinality = record["cardinality"];
  if (
    typeof cardinality !== "string" ||
    !SUPPORTED_CARDINALITIES.has(cardinality)
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.cardinality`,
        `link cardinality "${safeEcho(cardinality)}" is not a supported cardinality`,
      ),
    );
  }
  const joinRaw = record["join"];
  if (joinRaw === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.join`,
        `link at ${path} is missing "join"`,
      ),
    );
  }
  const joinResult = readPlainObject(
    joinRaw,
    4,
    `${path}.join`,
    isProxy,
    counter,
  );
  if (!joinResult.success) return joinResult;
  const joinRecord = joinResult.value.record;
  const fromField = readIdentifier(
    joinRecord["from_field"],
    `${path}.join.from_field`,
    isProxy,
  );
  if (!fromField.success) return fromField;
  const toField = readIdentifier(
    joinRecord["to_field"],
    `${path}.join.to_field`,
    isProxy,
  );
  if (!toField.success) return toField;
  const certResult = readOptionalCertificationStatus(
    record["certification_status"],
    `${path}.certification_status`,
    isProxy,
  );
  if (!certResult.success) return certResult;
  return ok({
    name: name.value,
    from: from.value,
    to: to.value,
    cardinality: cardinality as OntologyCardinality,
    join: { from_field: fromField.value, to_field: toField.value },
    ...(certResult.value !== undefined
      ? { certification_status: certResult.value }
      : {}),
  });
}

/**
 * Descriptor-only validation of the `options` bag of the public decode entry
 * points. The bag must be a plain non-null object; `isProxy`,
 * `knownBoundedContexts` and `parse` are read through their own data
 * descriptors only (accessors are refused, getters are never invoked), any
 * own prototype-polluting key is refused by direct descriptor lookup, and
 * `knownBoundedContexts` must be a non-null object whose `has` is a function
 * (checked inside a trap-catching guard). Every refusal is a typed Result.
 */
export interface ValidatedDecodeOptions {
  readonly isProxy: IsProxyDetector | undefined;
  readonly knownBoundedContexts: ReadonlySet<string>;
  /**
   * The membership function captured from a DATA descriptor along the
   * `knownBoundedContexts` lookup chain. The membership check calls this
   * captured function, never `knownBoundedContexts.has(...)` — re-reading the
   * property per query could re-run an inherited getter.
   */
  readonly has: (value: string) => boolean;
  readonly parse: ((text: string) => unknown) | undefined;
}

export function validateDecodeOptions(
  options: unknown,
  path: string,
  requireParse: boolean,
  trustedIsProxy?: IsProxyDetector,
): Result<ValidatedDecodeOptions> {
  // Out-of-band Proxy gate: a trusted detector supplied by the host adapter
  // runs BEFORE any reflection on the bag (Array.isArray, the prototype read,
  // any descriptor read), so a Proxy that reports Object.prototype and
  // ordinary-looking descriptors is refused before its traps can run. The
  // detector carried inside the bag cannot provide this gate — reading it is
  // itself reflection.
  if (trustedIsProxy !== undefined) {
    const gate = proxyGate(options, path, trustedIsProxy);
    if (gate) return err(gate);
  }
  let isArray = false;
  try {
    isArray =
      options !== null && typeof options === "object" && Array.isArray(options);
  } catch {
    // A revoked Proxy makes even `Array.isArray` throw; refuse it as a typed
    // Result instead of letting the exception escape.
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while inspecting ${path}`,
      ),
    );
  }
  if (options === null || typeof options !== "object" || isArray) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain object, not ${
          options === null ? "null" : isArray ? "an array" : typeof options
        }`,
      ),
    );
  }
  const bag = options as object;
  // Plainness check with the prototype read inside a trap-catching guard: a
  // non-plain prototype (class instance, exotic object, throwing Proxy) is
  // refused before any descriptor read.
  let plain = false;
  try {
    const proto = Object.getPrototypeOf(bag);
    plain = proto === Object.prototype || proto === null;
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading the prototype of ${path}`,
      ),
    );
  }
  if (!plain) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain object (non-plain prototype)`,
      ),
    );
  }
  for (const key of POLLUTING_KEYS) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while probing "${key}" at ${path} (hostile Proxy trap)`,
        ),
      );
    }
    if (desc !== undefined) {
      return err(
        new OntologyCodecError(
          "PROTOTYPE_POLLUTION",
          path,
          `refusing own key "${key}" at ${path}`,
        ),
      );
    }
  }
  const values: Record<string, unknown> = {};
  for (const key of ["isProxy", "knownBoundedContexts", "parse"] as const) {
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
    values[key] = desc.value;
  }
  // With no trusted detector supplied out of band, the detector carried in
  // the bag itself gates the bag before any further reflection on it: a
  // transparent Proxy options bag (an ordinary-looking prototype and
  // ordinary-looking descriptors) is refused before the
  // `knownBoundedContexts` walk and any other nested read.
  if (trustedIsProxy === undefined && typeof values["isProxy"] === "function") {
    const bagGate = proxyGate(bag, path, values["isProxy"] as IsProxyDetector);
    if (bagGate) return err(bagGate);
  }
  if (
    values["isProxy"] !== undefined &&
    typeof values["isProxy"] !== "function"
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.isProxy must be a function Proxy detector when provided`,
      ),
    );
  }
  if (requireParse && typeof values["parse"] !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.parse must be a function parser`,
      ),
    );
  }
  const known = values["knownBoundedContexts"];
  if (known === undefined || known === null || typeof known !== "object") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.knownBoundedContexts is required and must be a non-null object`,
      ),
    );
  }
  // A trusted Proxy gate (when a detector was supplied out of band) runs
  // BEFORE the set is inspected at all. Without a trusted detector, the
  // detector carried in the bag itself — read above through its own data
  // descriptor — gates the set instead. `has` is then resolved through DATA
  // descriptors along the WHOLE lookup chain — own first, then every
  // prototype level: an accessor at any level is refused without invoking
  // the getter (an inherited getter returning a permissive function must not
  // satisfy the check), and the resolved function value is captured once so
  // the membership check never re-reads the property. The walk is bounded: a
  // chain that repeats a level or exceeds the depth limit is refused instead
  // of never terminating.
  const knownDetector: IsProxyDetector | undefined =
    trustedIsProxy ??
    (typeof values["isProxy"] === "function"
      ? (values["isProxy"] as IsProxyDetector)
      : undefined);
  if (knownDetector !== undefined) {
    const knownGate = proxyGate(
      known,
      `${path}.knownBoundedContexts`,
      knownDetector,
    );
    if (knownGate) return err(knownGate);
  }
  let has: unknown;
  try {
    let resolved: PropertyDescriptor | undefined;
    const seenLevels = new Set<object>();
    let depth = 0;
    for (
      let level: object | null = known as object;
      level !== null;
      level = Object.getPrototypeOf(level)
    ) {
      if (seenLevels.has(level) || ++depth > 32) {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            path,
            `${path}.knownBoundedContexts prototype chain is cyclic or exceeds the depth limit`,
          ),
        );
      }
      seenLevels.add(level);
      const desc = Object.getOwnPropertyDescriptor(level, "has");
      if (desc === undefined) continue;
      if ("get" in desc || "set" in desc) {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            path,
            `field "has" of ${path}.knownBoundedContexts is an accessor along the lookup chain (getters are never invoked)`,
          ),
        );
      }
      resolved = desc;
      break;
    }
    has = resolved === undefined ? undefined : resolved.value;
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading "has" of ${path}.knownBoundedContexts`,
      ),
    );
  }
  if (typeof has !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.knownBoundedContexts.has must be a function`,
      ),
    );
  }
  return ok({
    isProxy: values["isProxy"] as IsProxyDetector | undefined,
    knownBoundedContexts: known as ReadonlySet<string>,
    // The captured function is invoked with `known` as its receiver: a
    // prototype-level method such as `Set.prototype.has` requires `this` to
    // be the set, and a detached call would throw on every membership check.
    has: (value: string): boolean =>
      Boolean(
        (has as (this: unknown, value: string) => unknown).call(known, value),
      ),
    parse: values["parse"] as ((text: string) => unknown) | undefined,
  });
}

/**
 * Decode UNTRUSTED ontology input at the trust boundary. Never throws;
 * returns a typed Result with a validated, semantically-checked document.
 */
export function decodeOntology(
  raw: unknown,
  options: OntologyDecodeOptions,
): Result<Validated<OntologyDocument>> {
  // Source-size budget: an oversized string input is refused BEFORE any
  // reflection or parse work. `utf8ByteLength` exits early above the cap.
  if (
    typeof raw === "string" &&
    utf8ByteLength(raw) > MAX_ONTOLOGY_SOURCE_BYTES
  ) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "ontology",
        `ontology input exceeds MAX_ONTOLOGY_SOURCE_BYTES (${MAX_ONTOLOGY_SOURCE_BYTES})`,
      ),
    );
  }
  const validatedOptions = validateDecodeOptions(
    options,
    "decodeOntology.options",
    false,
  );
  if (!validatedOptions.success) return validatedOptions;
  const isProxy = validatedOptions.value.isProxy;
  const counter: NodeCounter = { count: 0 };

  const rootResult = readPlainObject(raw, 8, "ontology", isProxy, counter);
  if (!rootResult.success) return rootResult;
  const root = rootResult.value.record;

  const versionResult = readOwnDataProperty(
    root,
    "schema_version",
    "ontology.schema_version",
    isProxy,
  );
  if (!versionResult.success) return versionResult;
  if (versionResult.value !== SCHEMA_VERSION) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology.schema_version",
        `schema_version must be "${SCHEMA_VERSION}", got ${safeEcho(versionResult.value)}`,
      ),
    );
  }

  const accessRaw = root["access"];
  if (accessRaw === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology.access",
        `ontology document is missing the required key "access"`,
      ),
    );
  }
  const accessResult = readPlainObject(
    accessRaw,
    2,
    "ontology.access",
    isProxy,
    counter,
  );
  if (!accessResult.success) return accessResult;
  const rolesRaw = accessResult.value.record["roles"];
  if (rolesRaw === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology.access.roles",
        `ontology document is missing the required key "access.roles"`,
      ),
    );
  }
  const rolesResult = readPlainObject(
    rolesRaw,
    MAX_ROLES,
    "ontology.access.roles",
    isProxy,
    counter,
  );
  if (!rolesResult.success) return rolesResult;
  const roles: Record<string, readonly string[]> = {};
  for (const roleKey of rolesResult.value.keys) {
    const roleResult = readIdentifier(
      roleKey,
      `ontology.access.roles.${safeEcho(roleKey)}`,
    );
    if (!roleResult.success) return roleResult;
    const groupsDense = readDenseArray(
      rolesResult.value.record[roleKey],
      MAX_GROUPS_PER_ROLE,
      `ontology.access.roles.${roleKey}`,
      isProxy,
      counter,
    );
    if (!groupsDense.success) return groupsDense;
    const groups: string[] = [];
    for (const group of groupsDense.value) {
      const groupResult = readBoundedString(
        group,
        `ontology.access.roles.${roleKey}`,
        isProxy,
      );
      if (!groupResult.success) return groupResult;
      groups.push(groupResult.value);
    }
    roles[roleKey] = groups;
  }

  const claimMappingPresent = hasOwnDataProperty(
    accessResult.value.record,
    "claim_mapping",
    "ontology.access.claim_mapping",
    isProxy,
  );
  if (!claimMappingPresent.success) return claimMappingPresent;
  let claimMapping: { tenant_claim: string; role_claim: string } | undefined;
  if (claimMappingPresent.value) {
    const claimMappingRaw = accessResult.value.record["claim_mapping"];
    const claimMappingResult = readPlainObject(
      claimMappingRaw,
      2,
      "ontology.access.claim_mapping",
      isProxy,
      counter,
    );
    if (!claimMappingResult.success) return claimMappingResult;
    const claimRecord = claimMappingResult.value.record;
    if (
      !Object.prototype.hasOwnProperty.call(claimRecord, "tenant_claim") ||
      claimRecord["tenant_claim"] === undefined
    ) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          "ontology.access.claim_mapping.tenant_claim",
          `claim mapping at ontology.access.claim_mapping is missing "tenant_claim"`,
        ),
      );
    }
    if (
      !Object.prototype.hasOwnProperty.call(claimRecord, "role_claim") ||
      claimRecord["role_claim"] === undefined
    ) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          "ontology.access.claim_mapping.role_claim",
          `claim mapping at ontology.access.claim_mapping is missing "role_claim"`,
        ),
      );
    }
    const tenantClaim = readClaimName(
      claimRecord["tenant_claim"],
      "ontology.access.claim_mapping.tenant_claim",
      isProxy,
    );
    if (!tenantClaim.success) return tenantClaim;
    const roleClaim = readClaimName(
      claimRecord["role_claim"],
      "ontology.access.claim_mapping.role_claim",
      isProxy,
    );
    if (!roleClaim.success) return roleClaim;
    if (tenantClaim.value === roleClaim.value) {
      return err(
        new OntologyCodecError(
          "DUPLICATE_NAME",
          "ontology.access.claim_mapping.role_claim",
          "tenant_claim and role_claim must be distinct",
        ),
      );
    }
    claimMapping = {
      tenant_claim: tenantClaim.value,
      role_claim: roleClaim.value,
    };
  }

  const entitiesRaw = root["entities"];
  if (entitiesRaw === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology.entities",
        `ontology document is missing the required key "entities"`,
      ),
    );
  }
  const entitiesDense = readDenseArray(
    entitiesRaw,
    MAX_ENTITIES,
    "ontology.entities",
    isProxy,
    counter,
  );
  if (!entitiesDense.success) return entitiesDense;
  const seenEntityNames = new Set<string>();
  const entities: OntologyEntity[] = [];
  for (let i = 0; i < entitiesDense.value.length; i++) {
    const entity = readEntity(
      entitiesDense.value[i],
      `ontology.entities[${i}]`,
      isProxy,
      counter,
      seenEntityNames,
    );
    if (!entity.success) return entity;
    entities.push(entity.value);
  }

  const linksRaw = root["links"];
  if (linksRaw === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology.links",
        `ontology document is missing the required key "links"`,
      ),
    );
  }
  const linksDense = readDenseArray(
    linksRaw,
    MAX_LINKS,
    "ontology.links",
    isProxy,
    counter,
  );
  if (!linksDense.success) return linksDense;
  const seenLinkNames = new Set<string>();
  const links: OntologyLink[] = [];
  for (let i = 0; i < linksDense.value.length; i++) {
    const link = readLink(
      linksDense.value[i],
      `ontology.links[${i}]`,
      isProxy,
      counter,
      seenLinkNames,
    );
    if (!link.success) return link;
    links.push(link.value);
  }

  const actionsRaw = root["kinetic_actions"];
  if (actionsRaw === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology.kinetic_actions",
        `ontology document is missing the required key "kinetic_actions"`,
      ),
    );
  }
  const actionsDense = readDenseArray(
    actionsRaw,
    MAX_ACTIONS,
    "ontology.kinetic_actions",
    isProxy,
    counter,
  );
  if (!actionsDense.success) return actionsDense;
  const seenActionNames = new Set<string>();
  const actions: OntologyKineticAction[] = [];
  for (let i = 0; i < actionsDense.value.length; i++) {
    const action = readKineticAction(
      actionsDense.value[i],
      `ontology.kinetic_actions[${i}]`,
      isProxy,
      counter,
      seenActionNames,
    );
    if (!action.success) return action;
    actions.push(action.value);
  }

  const doc: OntologyDocument = {
    schema_version: SCHEMA_VERSION as "1.0",
    access: {
      roles,
      ...(claimMapping !== undefined ? { claim_mapping: claimMapping } : {}),
    },
    entities,
    links,
    kinetic_actions: actions,
  };

  const semantics = validateOntologySemantics(doc, {
    has: validatedOptions.value.has,
  });
  if (!semantics.success) return semantics;

  return ok(markValidated(doc));
}

/**
 * Byte-stable normalisation & serialisation
 * ---------------------------------------------------------------------------
 */

/**
 * Own-key bound note (trust boundary): own-key enumeration on an in-memory
 * object is O(keys) and cannot be bounded before allocation in pure JS —
 * counting the own keys of an object requires materializing them
 * (getOwnPropertyNames) or iterating them (for-in), so any per-object key
 * bound is necessarily applied at or after that materialization. The bound
 * for PARSED input is therefore moved to the source boundary:
 * `decodeOntologySource` refuses source text larger than
 * MAX_ONTOLOGY_SOURCE_BYTES (256 KiB) BEFORE any parse, so no untrusted
 * byte ever reaches the object layer uncapped. The post-materialization
 * per-object count checks below remain as defense in depth.
 */

/**
 * Hard cap on ontology SOURCE size, enforced at the text boundary before
 * parsing (see the own-key bound note above).
 */
export const MAX_ONTOLOGY_SOURCE_BYTES = 256 * 1024;

/**
 * UTF-8 byte length of a string, computed without materializing bytes.
 * Counting stops as soon as the running total passes `limit`, so an overlong
 * string is refused in bounded time regardless of its declared length.
 */
function utf8ByteLength(
  text: string,
  limit: number = MAX_ONTOLOGY_SOURCE_BYTES,
): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      // Surrogate pair (counted as one code point, four UTF-8 bytes).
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
    if (bytes > limit) return bytes;
  }
  return bytes;
}

export interface OntologySourceDecodeOptions extends OntologyDecodeOptions {
  /** Injected parser (e.g. `JSON.parse`); no parser ships inside the package. */
  parse: (text: string) => unknown;
}

/**
 * Decode UNTRUSTED ontology source text at the trust boundary. The source is
 * size-checked against MAX_ONTOLOGY_SOURCE_BYTES BEFORE the parser runs, so
 * an oversized document is refused with BOUNDS_EXCEEDED and the injected
 * parser is never invoked. The parsed value is then decoded through
 * `decodeOntology` (which keeps every post-materialization count check).
 * Never throws; returns a typed Result.
 */
export function decodeOntologySource(
  text: string,
  options: OntologySourceDecodeOptions,
): Result<Validated<OntologyDocument>> {
  const validatedOptions = validateDecodeOptions(
    options,
    "decodeOntologySource.options",
    true,
  );
  if (!validatedOptions.success) return validatedOptions;
  if (typeof text !== "string") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology",
        `expected ontology source text, got ${typeof text}`,
      ),
    );
  }
  const bytes = utf8ByteLength(text);
  if (bytes > MAX_ONTOLOGY_SOURCE_BYTES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "ontology",
        `ontology source is ${bytes} bytes, exceeding MAX_ONTOLOGY_SOURCE_BYTES (${MAX_ONTOLOGY_SOURCE_BYTES})`,
      ),
    );
  }
  const parse = validatedOptions.value.parse as (text: string) => unknown;
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch (cause) {
    // The caught value is untrusted: `instanceof` reads the prototype chain
    // (a Proxy whose getPrototypeOf trap throws must not escape) and
    // `Error.message` itself can be a throwing getter. Every check runs
    // inside a nested guard that falls back to a fixed, content-free detail.
    let detail: string;
    try {
      const message = cause instanceof Error ? cause.message : undefined;
      detail =
        typeof message === "string"
          ? safeEcho(message)
          : "an unreadable thrown value";
    } catch {
      detail = "an unreadable thrown value";
    }
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology",
        `the injected parser threw: ${detail}`,
      ),
    );
  }
  return decodeOntology(parsed, options);
}

/** Code-point comparison — locale-independent, byte-deterministic. */
export function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Own-field read through the descriptor (getters are NEVER invoked): a
 * missing own key or an accessor is refused with HOSTILE_INPUT instead of
 * being read. Every shaped walk below goes through this — there is no
 * Object.keys / Object.entries / for-in anywhere on the input.
 */
function ownFieldValue(container: object, key: string, path: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(container, key);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while reading "${safeEcho(key)}" of ${path}`,
    );
  }
  if (!desc) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `${path} is missing the required field "${safeEcho(key)}"`,
    );
  }
  if ("get" in desc || "set" in desc) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `field "${safeEcho(key)}" of ${path} is an accessor (getters are never invoked)`,
    );
  }
  return desc.value;
}

/** Optional own-field read: `undefined` when the own key is absent. */
function optionalFieldValue(
  container: object,
  key: string,
  path: string,
): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(container, key);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while reading "${safeEcho(key)}" of ${path}`,
    );
  }
  if (!desc) return undefined;
  if ("get" in desc || "set" in desc) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `field "${safeEcho(key)}" of ${path} is an accessor (getters are never invoked)`,
    );
  }
  return desc.value;
}

/**
 * Sorted own keys of a DATA record (roles / properties / payload — the keys
 * are domain data, not shape). getOwnPropertyNames is wrapped so a revoked
 * Proxy or hostile reflection target is refused, and every value is still
 * read back through ownFieldValue.
 */
function dataRecordKeys(container: object, path: string): string[] {
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(container);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while enumerating the own keys of ${path}`,
    );
  }
  return keys.sort(compareCodePoint);
}

/** Copy a leaf array reading every index through its own descriptor.
 *
 * Mirrors `writeLeafArray`: the budget is charged ONCE for the array itself
 * and ONCE PER ELEMENT, so oversized total leaf counts fail with
 * BOUNDS_EXCEEDED against MAX_SERIALIZE_NODES even when every individual
 * array stays inside its per-array bound. */
function copyLeafArray(
  value: unknown,
  path: string,
  bound: number,
  budget: SerializeBudget,
): string[] {
  if (typeof value !== "object" || value === null || !Array.isArray(value)) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `expected an array at ${path}`,
    );
  }
  const arr = value as unknown[];
  // Refuse an oversized array via its length BEFORE any per-element work.
  if (arr.length > bound) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `array at ${path} has ${arr.length} items, exceeding the per-array item bound (${bound})`,
    );
  }
  bumpBudget(budget, path);
  const out: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    // Every element is a node: charge the budget per element, not per array.
    bumpBudget(budget, `${path}[${i}]`);
    out.push(ownFieldValue(value, String(i), `${path}[${i}]`) as string);
  }
  return out;
}

/** Unwrap the branded wrapper through its descriptor — never `doc.value`. */
function validatedValue(doc: Validated<OntologyDocument>): OntologyDocument {
  if (!isValidated(doc)) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "ontology",
      "the validated wrapper is not registered",
    );
  }
  return ownFieldValue(doc, "value", "ontology") as OntologyDocument;
}

/**
 * Deep-copy the validated AST before walking it: a transparent Proxy
 * (e.g. one answering a false `length` descriptor) can hide data from
 * `Array.isArray` and descriptor reads, so a forged document could be
 * silently truncated. `structuredClone` sees through such a Proxy only by
 * failing — it throws a DataCloneError — so on any throw the input is
 * refused as HOSTILE_INPUT. The original error is never echoed.
 */
function cloneValidatedAst(
  ast: OntologyDocument,
  path: string,
  isProxy?: IsProxyDetector,
): OntologyDocument {
  try {
    // Getters are never invoked: an accessor anywhere in the tree is refused
    // before the clone, so structuredClone cannot reach one. This scan is
    // itself untrusted input — any throw (a hostile Proxy trap) is refused
    // below with the same HOSTILE_INPUT.
    assertPlainData(ast, path, new Set(), 0, { nodes: 0 }, isProxy);
    return structuredClone(ast);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      "document is not plain data",
    );
  }
}

function assertPlainData(
  value: unknown,
  path: string,
  seen: Set<object>,
  depth: number,
  counts: { nodes: number },
  isProxy?: IsProxyDetector,
): void {
  // Bounds are checked BEFORE any descent, so a forged deep / wide tree is
  // refused instead of exhausting the stack or the clock.
  counts.nodes += 1;
  if (counts.nodes > MAX_CLONE_NODES) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      "document is not plain data",
    );
  }
  if (depth > MAX_CLONE_DEPTH) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      "document is not plain data",
    );
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  // Fail-closed Proxy gate BEFORE any reflection on the value (the prototype
  // read, Reflect.ownKeys, every descriptor read — including on the array
  // path, whose `length` / index checks are reached only through ownKeys): a
  // trusted detector supplied by the normalisation entry point refuses a
  // hostile Proxy before its traps can run.
  if (isProxy !== undefined) {
    const gate = proxyGate(value, path, isProxy);
    if (gate) throw gate;
  }
  // structuredClone would copy Map, Set, ArrayBuffer, typed arrays, Date and
  // class instances without the walk seeing their contents, so anything whose
  // prototype is not exactly a plain (or array) prototype is refused.
  const proto = Object.getPrototypeOf(value);
  if (
    proto !== Object.prototype &&
    proto !== Array.prototype &&
    proto !== null
  ) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      "document is not plain data",
    );
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  // Array `length` is validated by descriptor BEFORE the own-key enumeration
  // below: the enumeration materialises the full key list, so a forged
  // length (missing, accessor, non-safe-integer, or one that would exceed
  // the remaining node budget) is refused first.
  if (Array.isArray(value)) {
    let lenDesc: PropertyDescriptor | undefined;
    try {
      lenDesc = Reflect.getOwnPropertyDescriptor(value, "length");
    } catch {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        "document is not plain data",
      );
    }
    if (lenDesc === undefined || "get" in lenDesc || "set" in lenDesc) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        "document is not plain data",
      );
    }
    const len = lenDesc.value;
    if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        "document is not plain data",
      );
    }
    if (counts.nodes + len > MAX_CLONE_NODES) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        "document is not plain data",
      );
    }
  }
  for (const key of Reflect.ownKeys(value)) {
    // Array `length` is a non-enumerable own key BY DESIGN; skipping the
    // generic handling below does not weaken the refusal — the length itself
    // is validated here by descriptor BEFORE the clone: a missing or accessor
    // length, a non-safe-integer length, a length that would exceed the
    // remaining node budget, or a sparse (holed) array is refused, so
    // structuredClone can never see a forged array shape.
    if (Array.isArray(value) && key === "length") {
      let lenDesc: PropertyDescriptor | undefined;
      try {
        lenDesc = Reflect.getOwnPropertyDescriptor(value, "length");
      } catch {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          "document is not plain data",
        );
      }
      if (lenDesc === undefined || "get" in lenDesc || "set" in lenDesc) {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          "document is not plain data",
        );
      }
      const len = lenDesc.value;
      if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0) {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          "document is not plain data",
        );
      }
      if (counts.nodes + len > MAX_CLONE_NODES) {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          "document is not plain data",
        );
      }
      for (let i = 0; i < len; i++) {
        let indexDesc: PropertyDescriptor | undefined;
        try {
          indexDesc = Reflect.getOwnPropertyDescriptor(value, String(i));
        } catch {
          throw new OntologyCodecError(
            "HOSTILE_INPUT",
            path,
            "document is not plain data",
          );
        }
        if (
          indexDesc === undefined ||
          "get" in indexDesc ||
          "set" in indexDesc
        ) {
          throw new OntologyCodecError(
            "HOSTILE_INPUT",
            path,
            "document is not plain data",
          );
        }
      }
      continue;
    }
    // structuredClone silently drops symbol-keyed properties, so they must
    // be refused before the clone.
    if (typeof key === "symbol") {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        "document is not plain data",
      );
    }
    // An own prototype-polluting key on a plain object is refused outright:
    // normalisation (and any later property assignment onto the clone) would
    // hit the `__proto__` prototype setter, silently dropping the forged
    // entry instead of propagating it. Reject before any descriptor read.
    if (!Array.isArray(value) && POLLUTING_KEYS.has(key)) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        "document is not plain data",
      );
    }
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined) {
      if ("get" in descriptor || "set" in descriptor) {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          "document is not plain data",
        );
      }
      // structuredClone silently drops non-enumerable properties, so they
      // must be refused before the clone.
      if (descriptor.enumerable === false) {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          "document is not plain data",
        );
      }
      assertPlainData(descriptor.value, path, seen, depth + 1, counts, isProxy);
    }
  }
}

function normalizeProperty(
  prop: object,
  path: string,
  budget: SerializeBudget,
): OntologyProperty {
  const out: {
    type: OntologyPropertyType;
    enum_values?: readonly string[];
    description?: string;
    certification_status?: OntologyCertificationStatus;
  } = {
    type: ownFieldValue(prop, "type", path) as OntologyPropertyType,
  };
  const enumValues = optionalFieldValue(prop, "enum_values", path);
  if (enumValues !== undefined) {
    out.enum_values = copyLeafArray(
      enumValues,
      `${path}.enum_values`,
      MAX_ENUM_VALUES,
      budget,
    ).sort(compareCodePoint);
  }
  const description = optionalFieldValue(prop, "description", path);
  if (description !== undefined) {
    out.description = description as string;
  }
  const certificationStatus = optionalFieldValue(
    prop,
    "certification_status",
    path,
  );
  if (certificationStatus !== undefined) {
    if (
      typeof certificationStatus !== "string" ||
      !SUPPORTED_CERTIFICATION_STATUSES.has(certificationStatus)
    ) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.certification_status`,
        `certification_status "${safeEcho(certificationStatus)}" is not a supported certification status`,
      );
    }
    out.certification_status =
      certificationStatus as OntologyCertificationStatus;
  }
  return out;
}

/** Deterministic sort key of a structured provenance entry. */
function structuredProvenanceSortKey(
  item: OntologyStructuredProvenance,
): string {
  return `${item.connector}\u0000${item.table ?? ""}\u0000${item.document_set ?? ""}\u0000${item.key_column}`;
}

/**
 * Normalise a structured provenance list: bounded copy reading every field
 * through its own data descriptor, sorted with the code-point order of
 * `structuredProvenanceSortKey`. The shape is flat — no depth tracking; the
 * budget is charged once for the array and once per element.
 */
/**
 * Inspect an untrusted array's shape without tripping hostile traps.
 * `Array.isArray` and the read of the own `length` data descriptor are both
 * wrapped: a revoked Proxy makes `Array.isArray` throw a native TypeError,
 * and a Proxy can throw on the `length` descriptor read. Returns the
 * length, or refuses with HOSTILE_INPUT when reflection throws, the value
 * is not an array, or the `length` descriptor is not a data property
 * holding a non-negative safe integer.
 */
function inspectArrayShape(value: unknown, path: string): number {
  let isArray: boolean;
  let length: unknown;
  try {
    isArray = Array.isArray(value);
    if (isArray) {
      length = Object.getOwnPropertyDescriptor(value, "length")?.value;
    }
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while inspecting the array at ${path}`,
    );
  }
  if (!isArray) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `expected an array at ${path}`,
    );
  }
  if (
    typeof length !== "number" ||
    !Number.isSafeInteger(length) ||
    length < 0
  ) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `array at ${path} does not carry a plain numeric length`,
    );
  }
  return length;
}

function normalizeStructuredProvenance(
  raw: unknown,
  path: string,
  budget: SerializeBudget,
): OntologyStructuredProvenance[] {
  const length = inspectArrayShape(raw, path);
  // Refuse an oversized array via its length BEFORE any per-element work.
  if (length > MAX_PROVENANCE) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `array at ${path} has ${length} items, exceeding the per-array item bound (${MAX_PROVENANCE})`,
    );
  }
  bumpBudget(budget, path);
  const out: OntologyStructuredProvenance[] = [];
  for (let i = 0; i < length; i++) {
    // Every element is a node: charge the budget per element, not per array.
    bumpBudget(budget, `${path}[${i}]`);
    const item = ownFieldValue(
      raw as object,
      String(i),
      `${path}[${i}]`,
    ) as object;
    const table = optionalFieldValue(item, "table", `${path}[${i}].table`);
    const documentSet = optionalFieldValue(
      item,
      "document_set",
      `${path}[${i}].document_set`,
    );
    out.push({
      connector: ownFieldValue(
        item,
        "connector",
        `${path}[${i}].connector`,
      ) as string,
      ...(table !== undefined ? { table: table as string } : {}),
      ...(documentSet !== undefined
        ? { document_set: documentSet as string }
        : {}),
      key_column: ownFieldValue(
        item,
        "key_column",
        `${path}[${i}].key_column`,
      ) as string,
    });
  }
  out.sort((a, b) =>
    compareCodePoint(
      structuredProvenanceSortKey(a),
      structuredProvenanceSortKey(b),
    ),
  );
  return out;
}

function normalizeEntity(
  entity: object,
  path: string,
  budget: SerializeBudget,
): OntologyEntity {
  const properties: Record<string, OntologyProperty> = {};
  const propertiesRaw = ownFieldValue(
    entity,
    "properties",
    `${path}.properties`,
  ) as object;
  for (const key of dataRecordKeys(propertiesRaw, `${path}.properties`)) {
    properties[key] = normalizeProperty(
      ownFieldValue(
        propertiesRaw,
        key,
        `${path}.properties.${safeEcho(key)}`,
      ) as object,
      `${path}.properties.${safeEcho(key)}`,
      budget,
    );
  }
  const out: {
    name: string;
    sensitivity_group: string;
    identity_keys: readonly string[];
    properties: Record<string, OntologyProperty>;
    provenance?: readonly string[];
    structured_provenance?: readonly OntologyStructuredProvenance[];
    bounded_context?: string;
    certification_status?: OntologyCertificationStatus;
  } = {
    name: ownFieldValue(entity, "name", path) as string,
    sensitivity_group: ownFieldValue(
      entity,
      "sensitivity_group",
      `${path}.sensitivity_group`,
    ) as string,
    identity_keys: copyLeafArray(
      ownFieldValue(entity, "identity_keys", `${path}.identity_keys`),
      `${path}.identity_keys`,
      MAX_IDENTITY_KEYS,
      budget,
    ).sort(compareCodePoint),
    properties,
  };
  const provenance = optionalFieldValue(entity, "provenance", path);
  if (provenance !== undefined) {
    out.provenance = copyLeafArray(
      provenance,
      `${path}.provenance`,
      MAX_PROVENANCE,
      budget,
    ).sort(compareCodePoint);
  }
  const structuredProvenance = optionalFieldValue(
    entity,
    "structured_provenance",
    path,
  );
  if (structuredProvenance !== undefined) {
    out.structured_provenance = normalizeStructuredProvenance(
      structuredProvenance,
      `${path}.structured_provenance`,
      budget,
    );
  }
  const boundedContext = optionalFieldValue(entity, "bounded_context", path);
  if (boundedContext !== undefined) {
    out.bounded_context = boundedContext as string;
  }
  const certificationStatus = optionalFieldValue(
    entity,
    "certification_status",
    path,
  );
  if (certificationStatus !== undefined) {
    if (
      typeof certificationStatus !== "string" ||
      !SUPPORTED_CERTIFICATION_STATUSES.has(certificationStatus)
    ) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.certification_status`,
        `certification_status "${safeEcho(certificationStatus)}" is not a supported certification status`,
      );
    }
    out.certification_status =
      certificationStatus as OntologyCertificationStatus;
  }
  return out;
}

function normalizeLink(link: object, path: string): OntologyLink {
  const joinRaw = ownFieldValue(link, "join", `${path}.join`) as object;
  const join: OntologyJoin = {
    from_field: ownFieldValue(
      joinRaw,
      "from_field",
      `${path}.join.from_field`,
    ) as string,
    to_field: ownFieldValue(
      joinRaw,
      "to_field",
      `${path}.join.to_field`,
    ) as string,
  };
  const certificationStatus = optionalFieldValue(
    link,
    "certification_status",
    path,
  );
  if (certificationStatus !== undefined) {
    if (
      typeof certificationStatus !== "string" ||
      !SUPPORTED_CERTIFICATION_STATUSES.has(certificationStatus)
    ) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.certification_status`,
        `certification_status "${safeEcho(certificationStatus)}" is not a supported certification status`,
      );
    }
  }
  return {
    name: ownFieldValue(link, "name", path) as string,
    from: ownFieldValue(link, "from", `${path}.from`) as string,
    to: ownFieldValue(link, "to", `${path}.to`) as string,
    cardinality: ownFieldValue(
      link,
      "cardinality",
      `${path}.cardinality`,
    ) as OntologyCardinality,
    join,
    ...(certificationStatus !== undefined
      ? {
          certification_status:
            certificationStatus as OntologyCertificationStatus,
        }
      : {}),
  };
}

function normalizeInvariant(
  invariant: object,
  path: string,
): OntologyInvariant {
  return {
    scope: ownFieldValue(invariant, "scope", path) as OntologyInvariantScope,
    field: ownFieldValue(invariant, "field", `${path}.field`) as string,
    op: ownFieldValue(invariant, "op", `${path}.op`) as OntologyInvariantOp,
    value: sortInvariantValue(
      ownFieldValue(
        invariant,
        "value",
        `${path}.value`,
      ) as OntologyInvariant["value"],
      path,
    ),
  };
}

/**
 * Membership lists (`in` values) are order-insensitive sets, so their array
 * form is sorted deterministically to keep the canonical AST byte-stable
 * regardless of declaration order. Scalars are returned unchanged.
 *
 * Hardening: `null`, plain objects, and array-likes are refused through
 * `inspectArrayShape` before any index read; every element is read through
 * `ownFieldValue` (getters are never invoked) and must be a string or a
 * finite number — nested arrays, objects, cyclic references, and non-finite
 * numbers are refused with HOSTILE_INPUT at the exact element path.
 */
function sortInvariantValue(
  value: OntologyInvariant["value"],
  path: string,
): OntologyInvariant["value"] {
  if (value === null || typeof value === "object") {
    const length = inspectArrayShape(value, `${path}.value`);
    const sorted: (string | number)[] = [];
    for (let i = 0; i < length; i++) {
      const leaf = ownFieldValue(
        value as object,
        String(i),
        `${path}.value[${i}]`,
      );
      if (
        typeof leaf === "string" ||
        (typeof leaf === "number" && Number.isFinite(leaf))
      ) {
        sorted.push(leaf);
      } else {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          `${path}.value[${i}]`,
          `invariant value element ${i} is not a string or finite number`,
        );
      }
    }
    return sorted.sort((a, b) => {
      if (typeof a === "number" && typeof b === "number") return a - b;
      return compareCodePoint(String(a), String(b));
    });
  }
  if (
    !(
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    )
  ) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      `${path}.value`,
      "invariant value must be a string, boolean, finite number, or an array of them",
    );
  }
  return value;
}

function invariantSortKey(invariant: OntologyInvariant): string {
  return `${invariant.scope}\u0000${invariant.field}\u0000${invariant.op}\u0000${JSON.stringify(invariant.value)}`;
}

function normalizeKineticAction(
  action: object,
  path: string,
  budget: SerializeBudget,
): OntologyKineticAction {
  const payload: Record<string, OntologyProperty> = {};
  const payloadRaw = ownFieldValue(
    action,
    "payload",
    `${path}.payload`,
  ) as object;
  for (const key of dataRecordKeys(payloadRaw, `${path}.payload`)) {
    payload[key] = normalizeProperty(
      ownFieldValue(
        payloadRaw,
        key,
        `${path}.payload.${safeEcho(key)}`,
      ) as object,
      `${path}.payload.${safeEcho(key)}`,
      budget,
    );
  }
  const invariantsRaw = ownFieldValue(
    action,
    "invariants",
    `${path}.invariants`,
  ) as unknown[];
  inspectArrayShape(invariantsRaw, `${path}.invariants`);
  const invariants: OntologyInvariant[] = [];
  for (let i = 0; i < invariantsRaw.length; i++) {
    invariants.push(
      normalizeInvariant(
        ownFieldValue(
          invariantsRaw,
          String(i),
          `${path}.invariants[${i}]`,
        ) as object,
        `${path}.invariants[${i}]`,
      ),
    );
  }
  const certificationStatus = optionalFieldValue(
    action,
    "certification_status",
    path,
  );
  if (certificationStatus !== undefined) {
    if (
      typeof certificationStatus !== "string" ||
      !SUPPORTED_CERTIFICATION_STATUSES.has(certificationStatus)
    ) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.certification_status`,
        `certification_status "${safeEcho(certificationStatus)}" is not a supported certification status`,
      );
    }
  }
  const requiresApproval = optionalFieldValue(
    action,
    "requires_approval",
    `${path}.requires_approval`,
  );
  if (requiresApproval !== undefined && typeof requiresApproval !== "boolean") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      `${path}.requires_approval`,
      `"requires_approval" at ${path}.requires_approval must be a boolean when present`,
    );
  }
  return {
    name: ownFieldValue(action, "name", path) as string,
    bounded_context: ownFieldValue(
      action,
      "bounded_context",
      `${path}.bounded_context`,
    ) as string,
    target: ownFieldValue(action, "target", `${path}.target`) as string,
    allowed_roles: copyLeafArray(
      ownFieldValue(action, "allowed_roles", `${path}.allowed_roles`),
      `${path}.allowed_roles`,
      MAX_ALLOWED_ROLES,
      budget,
    ).sort(compareCodePoint),
    payload,
    invariants: invariants.sort((a, b) =>
      compareCodePoint(invariantSortKey(a), invariantSortKey(b)),
    ),
    ...(certificationStatus !== undefined
      ? {
          certification_status:
            certificationStatus as OntologyCertificationStatus,
        }
      : {}),
    ...(requiresApproval !== undefined
      ? { requires_approval: requiresApproval }
      : {}),
  };
}

/**
 * Normalise a VALIDATED AST to its canonical, byte-stable form: every list is
 * sorted by code point (entities/links/actions by name, properties/payload by
 * key, roles by key, identity keys / enum values / provenance / allowed_roles
 * as sorted lists, invariants by a deterministic composite key, and `in`
 * membership value arrays as sorted lists). Pure — the
 * input is never mutated.
 *
 * GUARD (break-and-restore target): the shaped walk below. The walker knows
 * ONLY the explicit field list of each node type (document, access, entity,
 * property, link, join, action, invariant, provenance) and never enumerates
 * the shape of its input — no Object.keys / Object.entries / for-in on the
 * input; data records (roles, properties, payload) enumerate their DATA keys
 * via getOwnPropertyNames with every value read through ownFieldValue. The
 * branded wrapper's `value` is read through Object.getOwnPropertyDescriptor
 * and an accessor is refused, so a getter is never invoked. An extra unknown
 * key in any node is dropped, never normalised. The input is the decoder's
 * `Validated<OntologyDocument>` brand at the type level — a raw
 * `OntologyDocument` is a compile error, so unvalidated input cannot be
 * smuggled in without a cast.
 */
export function normalizeOntologyAst(
  doc: Validated<OntologyDocument>,
  options?: { isProxy?: IsProxyDetector },
): Validated<OntologyDocument> {
  const ast = cloneValidatedAst(
    validatedValue(doc),
    "ontology",
    options?.isProxy,
  );
  // Node budget for the normalisation walk: mirrored from writeLeafArray so
  // an oversized leaf-array total is refused with BOUNDS_EXCEEDED here too.
  const budget: SerializeBudget = { nodes: 0 };
  const accessRaw = ownFieldValue(ast, "access", "ontology.access") as object;
  const rolesRaw = ownFieldValue(
    accessRaw,
    "roles",
    "ontology.access.roles",
  ) as object;
  const roles: Record<string, readonly string[]> = {};
  for (const role of dataRecordKeys(rolesRaw, "ontology.access.roles")) {
    roles[role] = copyLeafArray(
      ownFieldValue(rolesRaw, role, `ontology.access.roles.${safeEcho(role)}`),
      `ontology.access.roles.${safeEcho(role)}`,
      MAX_GROUPS_PER_ROLE,
      budget,
    ).sort(compareCodePoint);
  }
  const claimMappingRaw = optionalFieldValue(
    accessRaw,
    "claim_mapping",
    "ontology.access.claim_mapping",
  );
  let claimMapping: OntologyClaimMapping | undefined;
  if (claimMappingRaw !== undefined) {
    if (
      typeof claimMappingRaw !== "object" ||
      claimMappingRaw === null ||
      Array.isArray(claimMappingRaw)
    ) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology.access.claim_mapping",
        `expected a plain object at ontology.access.claim_mapping`,
      );
    }
    bumpBudget(budget, "ontology.access.claim_mapping");
    const tenantClaim = ownFieldValue(
      claimMappingRaw,
      "tenant_claim",
      "ontology.access.claim_mapping.tenant_claim",
    );
    const roleClaim = ownFieldValue(
      claimMappingRaw,
      "role_claim",
      "ontology.access.claim_mapping.role_claim",
    );
    if (typeof tenantClaim !== "string" || typeof roleClaim !== "string") {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology.access.claim_mapping",
        "claim mapping fields must be strings",
      );
    }
    claimMapping = { tenant_claim: tenantClaim, role_claim: roleClaim };
  }
  const entitiesRaw = ownFieldValue(
    ast,
    "entities",
    "ontology.entities",
  ) as unknown[];
  inspectArrayShape(entitiesRaw, "ontology.entities");
  const entities: OntologyEntity[] = [];
  for (let i = 0; i < entitiesRaw.length; i++) {
    entities.push(
      normalizeEntity(
        ownFieldValue(
          entitiesRaw,
          String(i),
          `ontology.entities[${i}]`,
        ) as object,
        `ontology.entities[${i}]`,
        budget,
      ),
    );
  }
  entities.sort((a, b) => compareCodePoint(a.name, b.name));
  const linksRaw = ownFieldValue(ast, "links", "ontology.links") as unknown[];
  inspectArrayShape(linksRaw, "ontology.links");
  const links: OntologyLink[] = [];
  for (let i = 0; i < linksRaw.length; i++) {
    links.push(
      normalizeLink(
        ownFieldValue(linksRaw, String(i), `ontology.links[${i}]`) as object,
        `ontology.links[${i}]`,
      ),
    );
  }
  links.sort((a, b) => compareCodePoint(a.name, b.name));
  const actionsRaw = ownFieldValue(
    ast,
    "kinetic_actions",
    "ontology.kinetic_actions",
  ) as unknown[];
  inspectArrayShape(actionsRaw, "ontology.kinetic_actions");
  const kineticActions: OntologyKineticAction[] = [];
  for (let i = 0; i < actionsRaw.length; i++) {
    kineticActions.push(
      normalizeKineticAction(
        ownFieldValue(
          actionsRaw,
          String(i),
          `ontology.kinetic_actions[${i}]`,
        ) as object,
        `ontology.kinetic_actions[${i}]`,
        budget,
      ),
    );
  }
  kineticActions.sort((a, b) => compareCodePoint(a.name, b.name));
  return markValidated({
    schema_version: ownFieldValue(
      ast,
      "schema_version",
      "ontology.schema_version",
    ) as "1.0",
    access: {
      roles,
      ...(claimMapping !== undefined ? { claim_mapping: claimMapping } : {}),
    },
    entities,
    links,
    kinetic_actions: kineticActions,
  });
}

/**
 * Serialization bounds: the walker refuses a value tree deeper than
 * MAX_SERIALIZE_DEPTH (cyclic or adversarially nested casts) or larger than
 * MAX_SERIALIZE_NODES before it can cause unbounded work or a stack overflow.
 * A decoder-produced AST stays far below both.
 */
export const MAX_SERIALIZE_DEPTH = 32;
export const MAX_SERIALIZE_NODES = 2048;

/**
 * Preflight (pre-clone) walk bounds. MAX_SERIALIZE_NODES is NOT reusable
 * here: the walk below counts every visited node (containers AND leaves) of
 * the whole document, including ignored extra fields the serializer never
 * touches, so a serializer-legal document can exceed 2048 nodes. These
 * bounds only cap the preflight against runaway work / stack overflow on a
 * forged tree; a decoder-produced document stays far below both.
 */
export const MAX_CLONE_DEPTH = 64;
export const MAX_CLONE_NODES = 200000;

interface SerializeBudget {
  nodes: number;
}

/**
 * Stable JSON stringify — shape-aware. The walk knows ONLY the explicit
 * field list of each node type (document, access, entity, property, link,
 * join, action, invariant, provenance); an extra unknown key in a node is
 * never serialized. The walk is BOUNDED (depth + node budget) and NEVER
 * invokes getters: every field and array index is read through its own data
 * descriptor, and an accessor or absent own key is refused instead of read.
 * Data records (roles, properties, payload) enumerate their DATA keys via
 * getOwnPropertyNames (never Object.keys / entries / for-in on the input).
 */
function checkDepth(depth: number, path: string): void {
  if (depth > MAX_SERIALIZE_DEPTH) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `serialization depth exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH})`,
    );
  }
}

function bumpBudget(budget: SerializeBudget, path: string): void {
  budget.nodes += 1;
  if (budget.nodes > MAX_SERIALIZE_NODES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `serialization exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES})`,
    );
  }
}

function wrapObject(entries: string[], indent: string): string {
  if (entries.length === 0) return "{}";
  return `{\n${entries.join(",\n")}\n${indent}}`;
}

function writeLeaf(value: unknown, path: string): string {
  const t = typeof value;
  if (t === "string" || t === "boolean") return JSON.stringify(value);
  if (t === "number") {
    if (!Number.isFinite(value as number)) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `non-finite number at ${path}`,
      );
    }
    return JSON.stringify(value);
  }
  throw new OntologyCodecError(
    "HOSTILE_INPUT",
    path,
    `unexpected ${t} leaf at ${path} (the shaped walk only emits string/number/boolean leaves)`,
  );
}

function writeLeafArray(
  value: unknown,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
  bound: number,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  if (typeof value !== "object" || value === null || !Array.isArray(value)) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `expected an array at ${path}`,
    );
  }
  const inner = `${indent}  `;
  const arr = value as unknown[];
  // Refuse an oversized array via its length BEFORE any per-element work.
  if (arr.length > bound) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `array at ${path} has ${arr.length} items, exceeding the per-array item bound (${bound})`,
    );
  }
  if (arr.length === 0) return "[]";
  const items: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    // Every element is a node: charge the budget per element, not per array.
    bumpBudget(budget, `${path}[${i}]`);
    items.push(
      writeLeaf(
        ownFieldValue(value, String(i), `${path}[${i}]`),
        `${path}[${i}]`,
      ),
    );
  }
  return `[\n${items.map((item) => `${inner}${item}`).join(",\n")}\n${indent}]`;
}

function writeList(
  value: unknown,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
  writeItem: (
    item: object,
    inner: string,
    childDepth: number,
    itemBudget: SerializeBudget,
    itemPath: string,
  ) => string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  if (typeof value !== "object" || value === null || !Array.isArray(value)) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `expected an array at ${path}`,
    );
  }
  const inner = `${indent}  `;
  const arr = value as unknown[];
  if (arr.length === 0) return "[]";
  const items: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    items.push(
      `${inner}${writeItem(
        ownFieldValue(value, String(i), `${path}[${i}]`) as object,
        inner,
        depth + 1,
        budget,
        `${path}[${i}]`,
      )}`,
    );
  }
  return `[\n${items.join(",\n")}\n${indent}]`;
}

function writeProperty(
  value: object,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const inner = `${indent}  `;
  const entries: string[] = [];
  // Sorted field order: certification_status, description, enum_values, type.
  const certificationStatus = optionalFieldValue(
    value,
    "certification_status",
    path,
  );
  if (certificationStatus !== undefined) {
    if (
      typeof certificationStatus !== "string" ||
      !SUPPORTED_CERTIFICATION_STATUSES.has(certificationStatus)
    ) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.certification_status`,
        `certification_status "${safeEcho(certificationStatus)}" is not a supported certification status`,
      );
    }
    entries.push(
      `${inner}"certification_status": ${writeLeaf(certificationStatus, `${path}.certification_status`)}`,
    );
  }
  const description = optionalFieldValue(value, "description", path);
  if (description !== undefined) {
    entries.push(
      `${inner}"description": ${writeLeaf(description, `${path}.description`)}`,
    );
  }
  const enumValues = optionalFieldValue(value, "enum_values", path);
  if (enumValues !== undefined) {
    entries.push(
      `${inner}"enum_values": ${writeLeafArray(enumValues, inner, depth + 1, budget, `${path}.enum_values`, MAX_ENUM_VALUES)}`,
    );
  }
  entries.push(
    `${inner}"type": ${writeLeaf(ownFieldValue(value, "type", path), path)}`,
  );
  return wrapObject(entries, indent);
}

function writePropertyRecord(
  value: unknown,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  if (typeof value !== "object" || value === null) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `expected a record at ${path}`,
    );
  }
  const inner = `${indent}  `;
  const entries: string[] = [];
  for (const key of dataRecordKeys(value, path)) {
    entries.push(
      `${inner}${JSON.stringify(key)}: ${writeProperty(
        ownFieldValue(value, key, `${path}.${safeEcho(key)}`) as object,
        inner,
        depth + 1,
        budget,
        `${path}.${safeEcho(key)}`,
      )}`,
    );
  }
  return wrapObject(entries, indent);
}

function writeInvariant(
  value: object,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const inner = `${indent}  `;
  // Sorted field order: field, op, scope, value.
  const entries = [
    `${inner}"field": ${writeLeaf(ownFieldValue(value, "field", path), `${path}.field`)}`,
    `${inner}"op": ${writeLeaf(ownFieldValue(value, "op", `${path}.op`), `${path}.op`)}`,
    `${inner}"scope": ${writeLeaf(ownFieldValue(value, "scope", `${path}.scope`), `${path}.scope`)}`,
  ];
  const invValue = ownFieldValue(value, "value", `${path}.value`);
  entries.push(
    typeof invValue === "object" && invValue !== null
      ? `${inner}"value": ${writeLeafArray(invValue, inner, depth + 1, budget, `${path}.value`, MAX_ENUM_VALUES)}`
      : `${inner}"value": ${writeLeaf(invValue, `${path}.value`)}`,
  );
  return wrapObject(entries, indent);
}

function writeJoin(
  value: object,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const inner = `${indent}  `;
  return wrapObject(
    [
      `${inner}"from_field": ${writeLeaf(ownFieldValue(value, "from_field", path), `${path}.from_field`)}`,
      `${inner}"to_field": ${writeLeaf(ownFieldValue(value, "to_field", `${path}.to_field`), `${path}.to_field`)}`,
    ],
    indent,
  );
}

function writeLink(
  value: object,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const inner = `${indent}  `;
  // Sorted field order: cardinality, certification_status, from, join, name,
  // to.
  const certificationStatus = optionalFieldValue(
    value,
    "certification_status",
    path,
  );
  if (certificationStatus !== undefined) {
    if (
      typeof certificationStatus !== "string" ||
      !SUPPORTED_CERTIFICATION_STATUSES.has(certificationStatus)
    ) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.certification_status`,
        `certification_status "${safeEcho(certificationStatus)}" is not a supported certification status`,
      );
    }
  }
  return wrapObject(
    [
      `${inner}"cardinality": ${writeLeaf(ownFieldValue(value, "cardinality", path), `${path}.cardinality`)}`,
      ...(certificationStatus !== undefined
        ? [
            `${inner}"certification_status": ${writeLeaf(certificationStatus, `${path}.certification_status`)}`,
          ]
        : []),
      `${inner}"from": ${writeLeaf(ownFieldValue(value, "from", `${path}.from`), `${path}.from`)}`,
      `${inner}"join": ${writeJoin(ownFieldValue(value, "join", `${path}.join`) as object, inner, depth + 1, budget, `${path}.join`)}`,
      `${inner}"name": ${writeLeaf(ownFieldValue(value, "name", `${path}.name`), `${path}.name`)}`,
      `${inner}"to": ${writeLeaf(ownFieldValue(value, "to", `${path}.to`), `${path}.to`)}`,
    ],
    indent,
  );
}

function writeStructuredProvenanceItem(
  value: object,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const inner = `${indent}  `;
  // Sorted key order: connector, document_set, key_column, table.
  const documentSet = optionalFieldValue(
    value,
    "document_set",
    `${path}.document_set`,
  );
  const table = optionalFieldValue(value, "table", `${path}.table`);
  return wrapObject(
    [
      `${inner}"connector": ${writeLeaf(ownFieldValue(value, "connector", `${path}.connector`), `${path}.connector`)}`,
      ...(documentSet !== undefined
        ? [
            `${inner}"document_set": ${writeLeaf(documentSet, `${path}.document_set`)}`,
          ]
        : []),
      `${inner}"key_column": ${writeLeaf(ownFieldValue(value, "key_column", `${path}.key_column`), `${path}.key_column`)}`,
      ...(table !== undefined
        ? [`${inner}"table": ${writeLeaf(table, `${path}.table`)}`]
        : []),
    ],
    indent,
  );
}

function writeStructuredProvenanceList(
  value: unknown,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const length = inspectArrayShape(value, path);
  // Refuse an oversized array via its length BEFORE any per-element work.
  if (length > MAX_PROVENANCE) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `array at ${path} has ${length} items, exceeding the per-array item bound (${MAX_PROVENANCE})`,
    );
  }
  if (length === 0) return "[]";
  const inner = `${indent}  `;
  const items: string[] = [];
  for (let i = 0; i < length; i++) {
    // Each element is charged once by its item writer, as in `writeList`.
    items.push(
      `${inner}${writeStructuredProvenanceItem(
        ownFieldValue(value as object, String(i), `${path}[${i}]`) as object,
        inner,
        depth + 1,
        budget,
        `${path}[${i}]`,
      )}`,
    );
  }
  return `[\n${items.join(",\n")}\n${indent}]`;
}

function writeEntity(
  value: object,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const inner = `${indent}  `;
  const entries: string[] = [];
  // Sorted field order: bounded_context, certification_status, identity_keys,
  // name, properties, provenance, sensitivity_group, structured_provenance.
  const boundedContext = optionalFieldValue(value, "bounded_context", path);
  if (boundedContext !== undefined) {
    entries.push(
      `${inner}"bounded_context": ${writeLeaf(boundedContext, `${path}.bounded_context`)}`,
    );
  }
  const certificationStatus = optionalFieldValue(
    value,
    "certification_status",
    path,
  );
  if (certificationStatus !== undefined) {
    if (
      typeof certificationStatus !== "string" ||
      !SUPPORTED_CERTIFICATION_STATUSES.has(certificationStatus)
    ) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.certification_status`,
        `certification_status "${safeEcho(certificationStatus)}" is not a supported certification status`,
      );
    }
    entries.push(
      `${inner}"certification_status": ${writeLeaf(certificationStatus, `${path}.certification_status`)}`,
    );
  }
  entries.push(
    `${inner}"identity_keys": ${writeLeafArray(ownFieldValue(value, "identity_keys", `${path}.identity_keys`), inner, depth + 1, budget, `${path}.identity_keys`, MAX_IDENTITY_KEYS)}`,
  );
  entries.push(
    `${inner}"name": ${writeLeaf(ownFieldValue(value, "name", `${path}.name`), `${path}.name`)}`,
  );
  entries.push(
    `${inner}"properties": ${writePropertyRecord(ownFieldValue(value, "properties", `${path}.properties`), inner, depth + 1, budget, `${path}.properties`)}`,
  );
  const provenance = optionalFieldValue(value, "provenance", path);
  if (provenance !== undefined) {
    entries.push(
      `${inner}"provenance": ${writeLeafArray(provenance, inner, depth + 1, budget, `${path}.provenance`, MAX_PROVENANCE)}`,
    );
  }
  entries.push(
    `${inner}"sensitivity_group": ${writeLeaf(ownFieldValue(value, "sensitivity_group", `${path}.sensitivity_group`), `${path}.sensitivity_group`)}`,
  );
  const structuredProvenance = optionalFieldValue(
    value,
    "structured_provenance",
    path,
  );
  if (structuredProvenance !== undefined) {
    entries.push(
      `${inner}"structured_provenance": ${writeStructuredProvenanceList(structuredProvenance, inner, depth + 1, budget, `${path}.structured_provenance`)}`,
    );
  }
  return wrapObject(entries, indent);
}

function writeAction(
  value: object,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const inner = `${indent}  `;
  // Sorted field order: allowed_roles, bounded_context, certification_status,
  // invariants, name, payload, requires_approval, target.
  const certificationStatus = optionalFieldValue(
    value,
    "certification_status",
    path,
  );
  if (certificationStatus !== undefined) {
    if (
      typeof certificationStatus !== "string" ||
      !SUPPORTED_CERTIFICATION_STATUSES.has(certificationStatus)
    ) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.certification_status`,
        `certification_status "${safeEcho(certificationStatus)}" is not a supported certification status`,
      );
    }
  }
  const requiresApproval = optionalFieldValue(
    value,
    "requires_approval",
    `${path}.requires_approval`,
  );
  if (requiresApproval !== undefined && typeof requiresApproval !== "boolean") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      `${path}.requires_approval`,
      `"requires_approval" at ${path}.requires_approval must be a boolean when present`,
    );
  }
  const entries = [
    `${inner}"allowed_roles": ${writeLeafArray(ownFieldValue(value, "allowed_roles", `${path}.allowed_roles`), inner, depth + 1, budget, `${path}.allowed_roles`, MAX_ALLOWED_ROLES)}`,
    `${inner}"bounded_context": ${writeLeaf(ownFieldValue(value, "bounded_context", `${path}.bounded_context`), `${path}.bounded_context`)}`,
    ...(certificationStatus !== undefined
      ? [
          `${inner}"certification_status": ${writeLeaf(certificationStatus, `${path}.certification_status`)}`,
        ]
      : []),
    `${inner}"invariants": ${writeList(ownFieldValue(value, "invariants", `${path}.invariants`), inner, depth + 1, budget, `${path}.invariants`, writeInvariant)}`,
    `${inner}"name": ${writeLeaf(ownFieldValue(value, "name", `${path}.name`), `${path}.name`)}`,
    `${inner}"payload": ${writePropertyRecord(ownFieldValue(value, "payload", `${path}.payload`), inner, depth + 1, budget, `${path}.payload`)}`,
  ];
  if (requiresApproval !== undefined) {
    entries.push(
      `${inner}"requires_approval": ${writeLeaf(requiresApproval, `${path}.requires_approval`)}`,
    );
  }
  entries.push(
    `${inner}"target": ${writeLeaf(ownFieldValue(value, "target", `${path}.target`), `${path}.target`)}`,
  );
  return wrapObject(entries, indent);
}

function writeAccess(
  value: object,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const inner = `${indent}  `;
  const roles = ownFieldValue(value, "roles", `${path}.roles`);
  if (typeof roles !== "object" || roles === null) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      `${path}.roles`,
      `expected a record at ${path}.roles`,
    );
  }
  const claimMapping = optionalFieldValue(
    value,
    "claim_mapping",
    `${path}.claim_mapping`,
  );
  let claimMappingEntries: string[] = [];
  if (claimMapping !== undefined) {
    checkDepth(depth + 1, `${path}.claim_mapping`);
    bumpBudget(budget, `${path}.claim_mapping`);
    if (
      typeof claimMapping !== "object" ||
      claimMapping === null ||
      Array.isArray(claimMapping)
    ) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        `${path}.claim_mapping`,
        `expected a plain object at ${path}.claim_mapping`,
      );
    }
    const claimInner = `${inner}  `;
    // Code-point sorted key order: role_claim before tenant_claim.
    claimMappingEntries = [
      `${claimInner}"role_claim": ${writeLeaf(ownFieldValue(claimMapping, "role_claim", `${path}.claim_mapping.role_claim`), `${path}.claim_mapping.role_claim`)}`,
      `${claimInner}"tenant_claim": ${writeLeaf(ownFieldValue(claimMapping, "tenant_claim", `${path}.claim_mapping.tenant_claim`), `${path}.claim_mapping.tenant_claim`)}`,
    ];
  }
  const roleEntries: string[] = [];
  const roleInner = `${inner}  `;
  for (const role of dataRecordKeys(roles, `${path}.roles`)) {
    roleEntries.push(
      `${roleInner}${JSON.stringify(role)}: ${writeLeafArray(
        ownFieldValue(roles, role, `${path}.roles.${safeEcho(role)}`),
        roleInner,
        depth + 1,
        budget,
        `${path}.roles.${safeEcho(role)}`,
        MAX_GROUPS_PER_ROLE,
      )}`,
    );
  }
  // Code-point sorted field order: claim_mapping before roles.
  const accessEntries: string[] = [
    ...(claimMapping !== undefined
      ? [`${inner}"claim_mapping": ${wrapObject(claimMappingEntries, inner)}`]
      : []),
    `${inner}"roles": ${wrapObject(roleEntries, inner)}`,
  ];
  return wrapObject(accessEntries, indent);
}

function writeDocument(
  value: object,
  indent: string,
  depth: number,
  budget: SerializeBudget,
  path: string,
): string {
  checkDepth(depth, path);
  bumpBudget(budget, path);
  const inner = `${indent}  `;
  // Sorted field order: access, entities, kinetic_actions, links,
  // schema_version.
  return wrapObject(
    [
      `${inner}"access": ${writeAccess(ownFieldValue(value, "access", `${path}.access`) as object, inner, depth + 1, budget, `${path}.access`)}`,
      `${inner}"entities": ${writeList(ownFieldValue(value, "entities", `${path}.entities`), inner, depth + 1, budget, `${path}.entities`, writeEntity)}`,
      `${inner}"kinetic_actions": ${writeList(ownFieldValue(value, "kinetic_actions", `${path}.kinetic_actions`), inner, depth + 1, budget, `${path}.kinetic_actions`, writeAction)}`,
      `${inner}"links": ${writeList(ownFieldValue(value, "links", `${path}.links`), inner, depth + 1, budget, `${path}.links`, writeLink)}`,
      `${inner}"schema_version": ${writeLeaf(ownFieldValue(value, "schema_version", `${path}.schema_version`), `${path}.schema_version`)}`,
    ],
    indent,
  );
}

/**
 * Serialise a VALIDATED AST deterministically: sorted keys at every level,
 * sorted lists — equal ASTs yield byte-identical output. The input must be
 * the decoder's `Validated<OntologyDocument>` brand at the type level; the
 * branded wrapper's `value` is read through Object.getOwnPropertyDescriptor
 * and an accessor is refused, so a getter is never invoked. At runtime the
 * walk visits ONLY the explicit field list of each node type — an extra
 * unknown key in any node is never serialized — and is bounded against
 * cyclic / oversized / accessor-carrying casts, throwing an
 * `OntologyCodecError` (BOUNDS_EXCEEDED or HOSTILE_INPUT) if such a cast is
 * handed in.
 */
export function serializeOntologyAst(
  doc: Validated<OntologyDocument>,
  options?: { isProxy?: IsProxyDetector },
): string {
  const ast = cloneValidatedAst(
    validatedValue(doc),
    "ontology",
    options?.isProxy,
  );
  return writeDocument(ast, "", 0, { nodes: 0 }, "ontology");
}
