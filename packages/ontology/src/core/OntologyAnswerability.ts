// packages/ontology/src/core/OntologyAnswerability.ts
//
// HXO10: pure ontology answerability check. ZERO `node:*`, filesystem, or
// network imports — this file is portable to a browser, a worker, or a Node
// process (layer rule: core/ is pure).
//
// TRUST MODEL: `query` must be plain data — such as the result of
// `JSON.parse`. A Proxy cannot be detected in the pure core and this module
// does not claim to detect one; it only guarantees that accessors, sparse
// holes, prototype tricks and oversized shapes are refused. Every item is
// read through `Object.getOwnPropertyDescriptor` + `Reflect.ownKeys` inside
// a local `try/catch`, so no getter is ever invoked and no inherited
// property is ever trusted.
//
// Every failure path returns `err(new OntologyCodecError(code, path, ...))`
// — never throws, never returns a partial report.

import {
  err,
  ok,
  OntologyCodecError,
  type OntologyDocument,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import {
  compareCodePoint,
  normalizeOntologyAst,
  readIdentifier,
} from "./OntologyCodec.js";

/** Hard cap on the number of references in one answerability query. */
export const MAX_ANSWERABILITY_REFS = 256;

/** Kind of a single structured reference inside a query. */
export type AnswerabilityRefKind = "entity" | "field" | "link" | "action";

/** One structured reference: exactly the fields its `kind` names. */
export type AnswerabilityRef =
  | { readonly kind: "entity"; readonly entity: string }
  | { readonly kind: "field"; readonly entity: string; readonly field: string }
  | { readonly kind: "link"; readonly link: string }
  | { readonly kind: "action"; readonly action: string };

/** A structured answerability query — no natural language, no model calls. */
export type AnswerabilityQuery = readonly AnswerabilityRef[];

/** Classification of a single reference. */
export type AnswerabilityRefStatus = "covered" | "missing" | "not_readable";

/** Overall verdict for the whole query. */
export type AnswerabilitySummaryStatus =
  | "answerable"
  | "partial"
  | "unanswerable";

/** One classified reference in the report. */
export interface AnswerabilityEntry {
  readonly key: string;
  readonly kind: AnswerabilityRefKind;
  readonly entity?: string;
  readonly field?: string;
  readonly link?: string;
  readonly action?: string;
  readonly status: AnswerabilityRefStatus;
}

/** Per-status totals across all entries. */
export interface AnswerabilityCounts {
  readonly covered: number;
  readonly missing: number;
  readonly not_readable: number;
}

/** Full answerability report for one query. */
export interface AnswerabilityReport {
  readonly status: AnswerabilitySummaryStatus;
  readonly role: string | null;
  readonly entries: readonly AnswerabilityEntry[];
  readonly counts: AnswerabilityCounts;
}

// ---------------------------------------------------------------------------
// Safe untrusted-object inspection helpers (no getters, no prototype reads)
// ---------------------------------------------------------------------------

const POLLUTING_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const MAX_ECHO_LENGTH = 64;

/** Hard cap on examined code points, control characters included. */
const MAX_ECHO_SCAN = 4 * MAX_ECHO_LENGTH;

/**
 * Bigints whose magnitude is at or below `10^64` are stringified and
 * truncated as usual; anything larger emits a fixed placeholder instead of
 * materialising an unbounded decimal string.
 */
const MAX_ECHO_BIGINT = 10n ** 64n;

/**
 * Bound and sanitise text destined for an error message: the input is
 * iterated once, control characters are skipped, printable code points are
 * appended to the output buffer and iteration stops as soon as the
 * `MAX_ECHO_LENGTH` cap is exceeded — the result is the first 64 printable
 * code points plus `...`. The scan itself is additionally bounded by
 * `MAX_ECHO_SCAN` examined code points, so an input padded with an
 * arbitrarily long control-character suffix cannot stretch the scan past a
 * fixed amount of work. No sanitised copy of the input is ever allocated,
 * so the work stays proportional to the emitted output, not the input.
 */
function truncateText(text: string): string {
  let out = "";
  let count = 0;
  let examined = 0;
  for (const char of text) {
    if (examined >= MAX_ECHO_SCAN) return `${out}...`;
    examined += 1;
    const code = char.codePointAt(0) ?? 0;
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      continue;
    }
    if (count >= MAX_ECHO_LENGTH) return `${out}...`;
    out += char;
    count += 1;
  }
  return out;
}

/**
 * Render an untrusted thrown value as bounded text for an error message.
 * Never invokes getters, `String()`, or `instanceof` — object values are
 * inspected through own-property descriptors only.
 */
function safeEcho(value: unknown): string {
  if (typeof value === "string") return truncateText(value);
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    if (typeof value === "bigint") {
      if (value > MAX_ECHO_BIGINT || value < -MAX_ECHO_BIGINT) {
        return "[bigint]";
      }
    }
    return truncateText(String(value));
  }
  if (typeof value === "symbol") return "[symbol]";
  if (typeof value === "function") return "[function]";
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, "message");
    if (
      descriptor !== undefined &&
      descriptor.get === undefined &&
      descriptor.set === undefined &&
      typeof descriptor.value === "string"
    ) {
      return truncateText(descriptor.value);
    }
  } catch {
    return "[unreadable object]";
  }
  return "[object]";
}

/**
 * Read the own data property `key` of `item` without invoking any getter.
 * Refuses (returns `err`): a missing own property, an accessor (getter or
 * setter, which may throw or hide a Proxy), a non-enumerable property, or a
 * value whose type is not `expected`.
 */
function readOwnData(
  item: object,
  key: string,
  path: string,
  expected: "string",
): Result<string, OntologyCodecError> {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(item, key);
  } catch (cause) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `descriptor read threw at ${path}: ${safeEcho(cause)}`,
      ),
    );
  }
  if (descriptor === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `missing own data property ${JSON.stringify(key)} at ${path}`,
      ),
    );
  }
  if (!descriptor.enumerable) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `own property ${JSON.stringify(key)} at ${path} is non-enumerable`,
      ),
    );
  }
  if (
    typeof descriptor.get === "function" ||
    typeof descriptor.set === "function"
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `own property ${JSON.stringify(key)} at ${path} is an accessor (getter/setter), not a data property`,
      ),
    );
  }
  const value = descriptor.value;
  if (
    expected === "string" &&
    (typeof value !== "string" || value.length === 0)
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `expected a non-empty string at ${path}, got ${value === null ? "null" : typeof value}`,
      ),
    );
  }
  return ok(value as string);
}

/**
 * Inspect the untrusted `query` shape safely and extract the structured
 * references. Every access goes through own-property descriptors inside a
 * `try/catch` — no getter is invoked and no inherited property is read.
 */
function parseQuery(
  query: unknown,
): Result<readonly AnswerabilityRef[], OntologyCodecError> {
  if (query === null || typeof query !== "object" || !Array.isArray(query)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "query",
        `expected an array of references at "query", got ${query === null ? "null" : typeof query}`,
      ),
    );
  }

  // `length` must be an own enumerable data property holding a number equal
  // to the observable length — an accessor or mismatched length is hostile.
  const lengthDescriptor = Object.getOwnPropertyDescriptor(query, "length");
  if (
    lengthDescriptor === undefined ||
    typeof lengthDescriptor.get === "function" ||
    typeof lengthDescriptor.set === "function"
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "query",
        `the "length" of "query" must be an own data property, not an accessor`,
      ),
    );
  }
  const length = query.length;
  if (typeof length !== "number" || !Number.isInteger(length)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "query",
        `the "length" of "query" must be an integer number, got ${typeof length}`,
      ),
    );
  }
  if (length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "query",
        "an empty query can never report answerable — at least one reference is required",
      ),
    );
  }
  if (length > MAX_ANSWERABILITY_REFS) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "query",
        `query has ${length} references, exceeding MAX_ANSWERABILITY_REFS (${MAX_ANSWERABILITY_REFS})`,
      ),
    );
  }

  // Exact own-key set: indices 0..length-1 plus "length". Anything else is a
  // sparse hole, a pollutant, or an extra key — all refused.
  let ownKeys: PropertyKey[];
  try {
    ownKeys = Reflect.ownKeys(query);
  } catch (cause) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "query",
        `own-key enumeration of "query" threw: ${safeEcho(cause)}`,
      ),
    );
  }
  const expectedKeys = new Set<string>(["length"]);
  for (let i = 0; i < length; i++) expectedKeys.add(String(i));
  for (const key of ownKeys) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return err(
        new OntologyCodecError(
          "PROTOTYPE_POLLUTION",
          "query",
          `query array carries polluting own key ${safeEcho(key)}`,
        ),
      );
    }
    if (!expectedKeys.has(String(key))) {
      if (typeof key === "symbol") {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            "query",
            `query array carries a symbol own key: ${safeEcho(key)}`,
          ),
        );
      }
      if (typeof key === "number" || /^\d+$/.test(String(key))) {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            "query",
            `query array is sparse: index ${safeEcho(key)} is outside the declared length ${length}`,
          ),
        );
      }
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "query",
          `query array carries an extra own key ${safeEcho(key)}`,
        ),
      );
    }
  }
  if (ownKeys.length !== length + 1) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "query",
        `query declares length ${length} but exposes ${ownKeys.length} own keys — sparse holes are refused`,
      ),
    );
  }

  const refs: AnswerabilityRef[] = [];
  const seen = new Set<string>();
  const allowedByKind: Record<AnswerabilityRefKind, ReadonlySet<string>> = {
    entity: new Set(["kind", "entity"]),
    field: new Set(["kind", "entity", "field"]),
    link: new Set(["kind", "link"]),
    action: new Set(["kind", "action"]),
  };

  for (let i = 0; i < length; i++) {
    const itemPath = `query[${i}]`;
    const itemDescriptor = Object.getOwnPropertyDescriptor(query, i);
    if (itemDescriptor === undefined) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "query",
          `query is sparse: index ${i} is a hole`,
        ),
      );
    }
    if (
      typeof itemDescriptor.get === "function" ||
      typeof itemDescriptor.set === "function"
    ) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          itemPath,
          `element ${i} of "query" is an accessor (getter/setter), not a data property`,
        ),
      );
    }
    const item: unknown = itemDescriptor.value;
    if (item === null || typeof item !== "object") {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          itemPath,
          `expected a plain object at ${itemPath}, got ${item === null ? "null" : typeof item}`,
        ),
      );
    }
    let proto: unknown;
    try {
      proto = Object.getPrototypeOf(item);
    } catch (cause) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          itemPath,
          `prototype read threw at ${itemPath}: ${safeEcho(cause)}`,
        ),
      );
    }
    if (proto !== Object.prototype && proto !== null) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          itemPath,
          `expected a plain object at ${itemPath} (prototype must be Object.prototype or null)`,
        ),
      );
    }

    let keys: PropertyKey[];
    try {
      keys = Reflect.ownKeys(item);
    } catch (cause) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          itemPath,
          `own-key enumeration threw at ${itemPath}: ${safeEcho(cause)}`,
        ),
      );
    }
    if (keys.length > 4) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          itemPath,
          `item at ${itemPath} carries ${keys.length} own keys, exceeding the maximum of 4`,
        ),
      );
    }

    // `kind` first: it determines the allowed key set.
    const kindResult = readOwnData(item, "kind", `${itemPath}.kind`, "string");
    if (!kindResult.success) return err(kindResult.error);
    const kind = kindResult.value;
    if (
      kind !== "entity" &&
      kind !== "field" &&
      kind !== "link" &&
      kind !== "action"
    ) {
      return err(
        new OntologyCodecError(
          "UNSUPPORTED_TYPE",
          `${itemPath}.kind`,
          `unknown reference kind ${safeEcho(kind)} at ${itemPath}.kind`,
        ),
      );
    }
    const allowed = allowedByKind[kind];

    for (const key of keys) {
      if (typeof key === "symbol") {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            itemPath,
            `item at ${itemPath} carries a symbol own key: ${safeEcho(key)}`,
          ),
        );
      }
      const name = String(key);
      if (POLLUTING_KEYS.has(name)) {
        return err(
          new OntologyCodecError(
            "PROTOTYPE_POLLUTION",
            itemPath,
            `item at ${itemPath} carries polluting own key ${JSON.stringify(name)}`,
          ),
        );
      }
      if (!allowed.has(name)) {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            itemPath,
            `item at ${itemPath} carries key ${safeEcho(name)} which is not allowed for kind ${safeEcho(kind)}`,
          ),
        );
      }
    }

    const entityResult = readOwnData(
      item,
      "entity",
      `${itemPath}.entity`,
      "string",
    );
    const fieldResult = readOwnData(
      item,
      "field",
      `${itemPath}.field`,
      "string",
    );
    const linkResult = readOwnData(item, "link", `${itemPath}.link`, "string");
    const actionResult = readOwnData(
      item,
      "action",
      `${itemPath}.action`,
      "string",
    );

    let ref: AnswerabilityRef;
    if (kind === "entity") {
      if (!entityResult.success) return err(entityResult.error);
      const idResult = readIdentifier(entityResult.value, `${itemPath}.entity`);
      if (!idResult.success) return err(idResult.error);
      ref = { kind: "entity", entity: idResult.value };
    } else if (kind === "field") {
      if (!entityResult.success) return err(entityResult.error);
      if (!fieldResult.success) return err(fieldResult.error);
      const entityId = readIdentifier(entityResult.value, `${itemPath}.entity`);
      if (!entityId.success) return err(entityId.error);
      const fieldId = readIdentifier(fieldResult.value, `${itemPath}.field`);
      if (!fieldId.success) return err(fieldId.error);
      ref = { kind: "field", entity: entityId.value, field: fieldId.value };
    } else if (kind === "link") {
      if (!linkResult.success) return err(linkResult.error);
      const idResult = readIdentifier(linkResult.value, `${itemPath}.link`);
      if (!idResult.success) return err(idResult.error);
      ref = { kind: "link", link: idResult.value };
    } else {
      if (!actionResult.success) return err(actionResult.error);
      const idResult = readIdentifier(actionResult.value, `${itemPath}.action`);
      if (!idResult.success) return err(idResult.error);
      ref = { kind: "action", action: idResult.value };
    }

    const key = canonicalKey(ref);
    if (seen.has(key)) {
      return err(
        new OntologyCodecError(
          "DUPLICATE_NAME",
          itemPath,
          `duplicate reference ${JSON.stringify(key)} at ${itemPath}`,
        ),
      );
    }
    seen.add(key);
    refs.push(ref);
  }

  return ok(Object.freeze(refs));
}

/** Canonical, deterministic key for one reference. */
function canonicalKey(ref: AnswerabilityRef): string {
  if (ref.kind === "entity") return `entity:${ref.entity}`;
  if (ref.kind === "field") return `field:${ref.entity}.${ref.field}`;
  if (ref.kind === "link") return `link:${ref.link}`;
  return `action:${ref.action}`;
}

// ---------------------------------------------------------------------------
// Answerability check
// ---------------------------------------------------------------------------

/**
 * Classify every structured reference in `query` against the normalised
 * ontology AST. Never throws and never reports success on an error — every
 * failure path below returns a typed `err(OntologyCodecError)`:
 *
 * - hostile / malformed / oversized `doc` in `normalizeOntologyAst` → the
 *   codec's typed refusal (a thrown non-codec error becomes `HOSTILE_INPUT`
 *   at `"ontology"`),
 * - a non-array, empty, oversized, sparse, accessor-carrying or
 *   prototype-polluting `query` → `MALFORMED_ONTOLOGY` / `BOUNDS_EXCEEDED` /
 *   `HOSTILE_INPUT` / `PROTOTYPE_POLLUTION`,
 * - unknown `kind` → `UNSUPPORTED_TYPE`; non-identifier names →
 *   `INVALID_IDENTIFIER`; duplicate references → `DUPLICATE_NAME`,
 * - an invalid or undeclared `role` → `INVALID_IDENTIFIER` / `UNKNOWN_ROLE`.
 *
 * When `role` is provided, a reference is `not_readable` instead of
 * `covered` whenever the role's groups do not grant access to every
 * sensitivity group the reference touches.
 */
export function checkAnswerability(
  doc: Validated<OntologyDocument>,
  query: AnswerabilityQuery,
  role?: string,
): Result<AnswerabilityReport, OntologyCodecError> {
  let normalized: Validated<OntologyDocument>;
  try {
    normalized = normalizeOntologyAst(doc);
  } catch (caught) {
    const cause = caught;
    try {
      if (cause instanceof OntologyCodecError) return err(cause);
    } catch {
      // `instanceof` itself refused — fall through to the bounded echo.
    }
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        `normalisation refused: ${safeEcho(cause)}`,
      ),
    );
  }
  const ast = normalized.value;

  // Validate the role before touching the query: an unknown role is a
  // refusal, never "everything is not_readable".
  let roleName: string | null = null;
  let roleGroups: readonly string[] = [];
  if (role !== undefined) {
    const idResult = readIdentifier(role, "role");
    if (!idResult.success) return err(idResult.error);
    roleName = idResult.value;
    if (!Object.prototype.hasOwnProperty.call(ast.access.roles, roleName)) {
      return err(
        new OntologyCodecError(
          "UNKNOWN_ROLE",
          "role",
          `role ${JSON.stringify(roleName)} is not declared in access.roles`,
        ),
      );
    }
    roleGroups = ast.access.roles[roleName];
  }

  let queryResult: Result<readonly AnswerabilityRef[], OntologyCodecError>;
  try {
    queryResult = parseQuery(query);
  } catch (cause) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "query",
        `query inspection refused: ${safeEcho(cause)}`,
      ),
    );
  }
  if (!queryResult.success) return err(queryResult.error);

  const byName = new Map<string, OntologyDocument["entities"][number]>();
  for (const entity of ast.entities) byName.set(entity.name, entity);
  const linksByName = new Map<string, OntologyDocument["links"][number]>();
  for (const link of ast.links) linksByName.set(link.name, link);
  const actionsByName = new Map<
    string,
    OntologyDocument["kinetic_actions"][number]
  >();
  for (const action of ast.kinetic_actions) {
    actionsByName.set(action.name, action);
  }

  const readable = (sensitivityGroup: string): boolean =>
    roleGroups.includes(sensitivityGroup);

  const entries: AnswerabilityEntry[] = [];
  for (const ref of queryResult.value) {
    let status: AnswerabilityRefStatus;
    if (ref.kind === "entity") {
      const entity = byName.get(ref.entity);
      if (entity === undefined) {
        status = "missing";
      } else if (roleName !== null && !readable(entity.sensitivity_group)) {
        status = "not_readable";
      } else {
        status = "covered";
      }
      entries.push(
        Object.freeze({
          key: canonicalKey(ref),
          kind: "entity" as const,
          entity: ref.entity,
          status,
        }),
      );
      continue;
    }
    if (ref.kind === "field") {
      const entity = byName.get(ref.entity);
      if (
        entity === undefined ||
        !Object.prototype.hasOwnProperty.call(entity.properties, ref.field)
      ) {
        status = "missing";
      } else if (roleName !== null && !readable(entity.sensitivity_group)) {
        status = "not_readable";
      } else {
        status = "covered";
      }
      entries.push(
        Object.freeze({
          key: canonicalKey(ref),
          kind: "field" as const,
          entity: ref.entity,
          field: ref.field,
          status,
        }),
      );
      continue;
    }
    if (ref.kind === "link") {
      const link = linksByName.get(ref.link);
      const fromEntity = link === undefined ? undefined : byName.get(link.from);
      const toEntity = link === undefined ? undefined : byName.get(link.to);
      if (
        link === undefined ||
        fromEntity === undefined ||
        toEntity === undefined
      ) {
        status = "missing";
      } else if (
        roleName !== null &&
        (!readable(fromEntity.sensitivity_group) ||
          !readable(toEntity.sensitivity_group))
      ) {
        status = "not_readable";
      } else {
        status = "covered";
      }
      entries.push(
        Object.freeze({
          key: canonicalKey(ref),
          kind: "link" as const,
          link: ref.link,
          status,
        }),
      );
      continue;
    }
    const action = actionsByName.get(ref.action);
    const target = action === undefined ? undefined : byName.get(action.target);
    if (action === undefined || target === undefined) {
      status = "missing";
    } else if (
      roleName !== null &&
      (!action.allowed_roles.includes(roleName) ||
        !readable(target.sensitivity_group))
    ) {
      status = "not_readable";
    } else {
      status = "covered";
    }
    entries.push(
      Object.freeze({
        key: canonicalKey(ref),
        kind: "action" as const,
        action: ref.action,
        status,
      }),
    );
  }

  entries.sort((a, b) => compareCodePoint(a.key, b.key));

  let covered = 0;
  let missing = 0;
  let notReadable = 0;
  for (const entry of entries) {
    if (entry.status === "covered") covered += 1;
    else if (entry.status === "missing") missing += 1;
    else notReadable += 1;
  }

  const status: AnswerabilitySummaryStatus =
    missing === 0 && notReadable === 0
      ? "answerable"
      : covered === 0
        ? "unanswerable"
        : "partial";

  return ok(
    Object.freeze({
      status,
      role: roleName,
      entries: Object.freeze(entries),
      counts: Object.freeze({
        covered,
        missing,
        not_readable: notReadable,
      }),
    }),
  );
}
