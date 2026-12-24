// packages/ontology/src/core/OntologyMigration.ts
//
// HXO9: ontology schema-version diff and PostgreSQL migration emission
// (entities and fields). Pure, environment-agnostic core code: ZERO `node:*`,
// filesystem, or network imports. Like every core module, it NEVER throws —
// every refusal is a typed `Result<..., OntologyCodecError>` and every
// destructive change must be explicitly authorised via `allowDestructive`.
//
// Out of scope (refused with UNSUPPORTED_TYPE, even when `allowDestructive`
// is passed): link rewrites/retargeting, field type changes, and REMOVED
// existing-enum values. Supported: added/dropped links (drops only under an
// explicit `allowDestructive` entry) and ADDED enum values.

import {
  MAX_ENTITIES,
  MAX_ENUM_VALUES,
  MAX_FIELDS_PER_ENTITY,
  MAX_LINKS,
  MAX_SERIALIZE_DEPTH,
  MAX_SERIALIZE_NODES,
  compareCodePoint,
  normalizeOntologyAst,
  safeEcho,
} from "./OntologyCodec.js";
import {
  IsProxyDetector,
  OntologyCardinality,
  OntologyCodecError,
  OntologyCodecErrorCode,
  OntologyDocument,
  OntologyEntity,
  OntologyLink,
  OntologyProperty,
  OntologyPropertyType,
  Result,
  Validated,
  err,
  ok,
  validatedBrand,
} from "./OntologyAst.js";
import type { EmittedFile } from "./TargetEmitterPort.js";
import { compilePostgresRlsPolicies } from "./PostgresRlsPolicies.js";
import {
  linkTableFor,
  listLinkTables,
  policyStatements,
  rowSecurityStatements,
} from "./LinkTables.js";
import { uniqueIndexName } from "./UniqueIndexNames.js";
import {
  TENANT_REF_COLUMN,
  isReferenceIdType,
  plainForeignKeyName,
  referenceColumnName,
  referenceExpression,
  referenceForeignKeyName,
  refusedIdTypeMessage,
  tenantRefKeyName,
} from "./TenantReferences.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * One explicit authorisation for a destructive migration step. ENTITY form:
 * with `field` omitted the entity `entity` may be dropped; with `field`
 * present exactly that field may be dropped from `entity`. LINK form: exactly
 * `{ link }` authorises dropping the named link's column or junction table.
 * The forms are disjoint — a `{ link }` entry never authorises an entity or
 * field drop, and a `{ entity }` entry never authorises a link drop.
 */
export interface DestructiveAllowance {
  readonly entity?: string;
  readonly field?: string;
  readonly link?: string;
}

export interface OntologyMigrationOptions {
  readonly isProxy: IsProxyDetector;
  readonly allowDestructive?: readonly DestructiveAllowance[];
}

export type OntologyMigrationChangeKind =
  | "add_entity"
  | "drop_entity"
  | "add_field"
  | "drop_field"
  | "add_link"
  | "drop_link"
  | "add_enum_value";

export interface OntologyMigrationChange {
  readonly kind: OntologyMigrationChangeKind;
  readonly entity: string;
  readonly tableId: string;
  readonly field?: string;
  readonly destructive: boolean;
}

export interface OntologyMigrationPlan {
  readonly changes: readonly OntologyMigrationChange[];
  readonly files: readonly EmittedFile[];
}

// ---------------------------------------------------------------------------
// SQL escaping — the ONE path for ontology values inside SQL literals
// ---------------------------------------------------------------------------

/**
 * Escape one untrusted value into a PostgreSQL single-quoted string literal.
 * Single quotes are doubled (`'` -> `''`) and NUL bytes are refused outright.
 * (`JSON.stringify` is NOT used here — it targets TypeScript/JS literals.)
 */
export function sqlStringLiteral(value: string): string {
  if (value.includes("\0")) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "sql",
      "NUL byte is not allowed in SQL string literal",
    );
  }
  return `'${value.replace(/'/g, "''")}'`;
}

// ---------------------------------------------------------------------------
// Hostile-input walk (fail closed, BEFORE any reflection)
// Mirrors PostgresTargetEmitter.ts — the emitter's helpers are module-private.
// ---------------------------------------------------------------------------

/** Reserved system columns no declared property may collide with. */
const RESERVED_COLUMNS: ReadonlySet<string> = new Set([
  "tenant_id",
  "source_system",
  "source_record_id",
  "source_location",
  TENANT_REF_COLUMN,
]);

const SUPPORTED_TYPES: ReadonlySet<string> = new Set([
  "string",
  "uuid",
  "number",
  "boolean",
  "enum",
]);

const POLLUTING_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

interface WalkState {
  nodes: number;
}

function fail(
  code: OntologyCodecErrorCode,
  path: string,
  message: string,
): never {
  throw new OntologyCodecError(code, path, message);
}

/**
 * Recursively gate EVERY object/function below `value` with the injected
 * `isProxy` detector BEFORE any reflection on it, refusing accessors,
 * prototype-polluting own keys, nested `null` nodes, and unbounded trees.
 * Throws `OntologyCodecError` (caught by `diffOntologyMigrations`).
 */
function assertNotHostile(
  value: unknown,
  path: string,
  isProxy: unknown,
  state: WalkState,
  depth: number,
): void {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return; // primitives are inert; a nested null node is refused by the caller
  }
  if (typeof isProxy !== "function") {
    fail(
      "HOSTILE_INPUT",
      path,
      `no proxy detector supplied; refusing an object at ${path}`,
    );
  }
  let refused: boolean;
  try {
    refused = (isProxy as IsProxyDetector)(value) === true;
  } catch {
    refused = true; // a throwing detector is a refusal — fail closed
  }
  if (refused) {
    fail("HOSTILE_INPUT", path, `refusing a Proxy at ${path}`);
  }
  state.nodes += 1;
  if (state.nodes > MAX_SERIALIZE_NODES) {
    fail(
      "BOUNDS_EXCEEDED",
      path,
      `migration traversal exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
    );
  }
  if (depth > MAX_SERIALIZE_DEPTH) {
    fail(
      "BOUNDS_EXCEEDED",
      path,
      `migration traversal exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH}) at ${path}`,
    );
  }
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(value);
  } catch {
    fail(
      "HOSTILE_INPUT",
      path,
      `reflection threw while enumerating the own keys of ${path}`,
    );
  }
  for (const key of keys) {
    if (POLLUTING_KEYS.has(key)) {
      fail(
        "PROTOTYPE_POLLUTION",
        path,
        `refusing prototype-polluting key "${safeEcho(key)}" at ${path}`,
      );
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      fail(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading "${safeEcho(key)}" of ${path}`,
      );
    }
    if (!desc) continue;
    if ("get" in desc || "set" in desc) {
      fail(
        "HOSTILE_INPUT",
        path,
        `refusing accessor property "${safeEcho(key)}" at ${path} (getters are never invoked)`,
      );
    }
    const child = desc.value;
    if (child === null) {
      fail(
        "HOSTILE_INPUT",
        `${path}.${key}`,
        `refusing a null node at ${path}.${key}`,
      );
    }
    if (typeof child === "object" || typeof child === "function") {
      assertNotHostile(child, `${path}.${key}`, isProxy, state, depth + 1);
    }
  }
}

/** Read one own DATA property through its descriptor; accessors are refused. */
function ownValue(container: object, key: string, path: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(container, key);
  } catch {
    fail(
      "HOSTILE_INPUT",
      path,
      `reflection threw while reading "${safeEcho(key)}" of ${path}`,
    );
  }
  if (!desc) {
    fail(
      "MALFORMED_ONTOLOGY",
      path,
      `${path} is missing the required field "${safeEcho(key)}"`,
    );
  }
  if ("get" in desc || "set" in desc) {
    fail(
      "HOSTILE_INPUT",
      path,
      `field "${safeEcho(key)}" of ${path} is an accessor (getters are never invoked)`,
    );
  }
  return desc.value;
}

/**
 * Structural AST gate over OWN property descriptors only: an inherited
 * getter is never invoked, and an unexpected prototype is refused outright.
 */
function hasOwnAstStructure(ast: object): boolean {
  const proto = Object.getPrototypeOf(ast);
  if (proto !== Object.prototype && proto !== null) return false;
  const read = (key: string): unknown => {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(ast, key);
    } catch {
      return undefined;
    }
    if (!desc || "get" in desc || "set" in desc) return undefined;
    return desc.value;
  };
  const access = read("access");
  return (
    read("schema_version") === "1.0" &&
    access !== undefined &&
    access !== null &&
    Array.isArray(read("entities")) &&
    Array.isArray(read("links")) &&
    Array.isArray(read("kinetic_actions"))
  );
}

// ---------------------------------------------------------------------------
// Safe identifiers (mirrors the codec's IDENTIFIER_RE rule)
// ---------------------------------------------------------------------------

/**
 * Ontology identifiers that may reach a SQL emitter: the codec's own
 * safe-identifier rule (`OntologyCodec` IDENTIFIER_RE). Property keys,
 * entity names, and every SQL identifier derived from them are checked
 * against this BEFORE any identifier is interpolated into SQL.
 */
const SAFE_IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/** PostgreSQL hard limit: identifiers are at most 63 bytes (NAMEDATALEN-1). */
const MAX_SQL_IDENTIFIER_BYTES = 63;

// ---------------------------------------------------------------------------
// Naming (mirrors PostgresTargetEmitter)
// ---------------------------------------------------------------------------

/** snake_case for SQL identifiers: `UserProfile` and `user_profile` collide. */
function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/** PostgreSQL enum type id for one property — snake_case, never the raw key. */
function enumTypeId(tableId: string, field: string): string {
  return `${tableId}_${snakeCase(field)}_enum`;
}

/**
 * PostgreSQL truncates identifiers to 63 bytes, so two DISTINCT enum type
 * names that share their first 63 bytes are the SAME type in the database.
 * This is a pre-pass over BOTH documents: the truncation-collision refusal
 * is checked per name BEFORE the deferred over-limit length refusal fires,
 * so two long names that differ only after byte 63 are reported as a
 * collision (DUPLICATE_NAME), and a lone over-limit name is refused with
 * INVALID_IDENTIFIER once the whole pass has seen every enum name.
 */
function checkEnumNameLimits(
  label: string,
  entities: readonly OntologyEntity[],
  truncations: Map<string, string>,
  overLimit: { readonly id: string; readonly path: string }[],
): void {
  for (const entity of entities) {
    const tableId = snakeCase(entity.name);
    const entityPath = `${label}.entities[${safeEcho(entity.name)}]`;
    const propKeys = Object.keys(entity.properties ?? {}).sort(
      compareCodePoint,
    );
    for (const key of propKeys) {
      const prop = entity.properties[key];
      if (prop?.type !== "enum") continue;
      const path = `${entityPath}.properties.${safeEcho(key)}`;
      const full = enumTypeId(tableId, key);
      const truncated = full.slice(0, MAX_SQL_IDENTIFIER_BYTES);
      const previous = truncations.get(truncated);
      if (previous !== undefined && previous !== full) {
        fail(
          "DUPLICATE_NAME",
          path,
          `enum type name "${safeEcho(full)}" truncates to "${truncated}" at the PostgreSQL ${MAX_SQL_IDENTIFIER_BYTES}-byte identifier limit, which collides with "${safeEcho(previous)}"`,
        );
      }
      if (previous === undefined) {
        truncations.set(truncated, full);
      }
      if (full.length > MAX_SQL_IDENTIFIER_BYTES) {
        overLimit.push({ id: full, path });
      }
    }
  }
}

/** SQL column type for one property. */
function columnSqlType(
  prop: OntologyProperty,
  tableId: string,
  field: string,
  path: string,
): string {
  switch (prop.type) {
    case "string":
      return "text";
    case "uuid":
      return "uuid";
    case "number":
      return "double precision";
    case "boolean":
      return "boolean";
    case "enum":
      return `"${enumTypeId(tableId, field)}"`;
    default:
      return fail("UNSUPPORTED_TYPE", path, "unsupported property type");
  }
}

// ---------------------------------------------------------------------------
// Name registry — shared SQL-name collision rule (mirrors the emitter)
// ---------------------------------------------------------------------------

/** Mutable name registry enforcing emitted-identifier uniqueness. */
class SqlNameRegistry {
  private readonly sqlNames = new Map<string, string>();

  claim(id: string, path: string, kind: string): void {
    const previous = this.sqlNames.get(id);
    if (previous !== undefined) {
      fail(
        "DUPLICATE_NAME",
        path,
        `${kind} identifier "${safeEcho(id)}" collides with the ${previous} registered earlier`,
      );
    }
    this.sqlNames.set(id, kind);
  }

  /**
   * Hold the identity name of a table the `from` document already has: a later
   * `claim` of it is refused. A name already taken is no error: an older
   * migration left that constraint unnamed, and PostgreSQL then picked another
   * name for it.
   */
  reserve(id: string, kind: string): void {
    if (!this.sqlNames.has(id)) this.sqlNames.set(id, kind);
  }
}

// ---------------------------------------------------------------------------
// Per-entity structural validation (mirrors buildTablePlan's checks)
// ---------------------------------------------------------------------------

function checkProperty(
  propKey: string,
  prop: OntologyProperty,
  path: string,
): void {
  const type = prop?.type as OntologyPropertyType;
  if (typeof type !== "string" || !SUPPORTED_TYPES.has(type)) {
    fail(
      "UNSUPPORTED_TYPE",
      path,
      `property "${safeEcho(propKey)}" at ${path} has unsupported type "${safeEcho(type)}"`,
    );
  }
  if (type === "enum") {
    const values = prop.enum_values;
    if (!Array.isArray(values) || values.length === 0) {
      fail(
        "UNSUPPORTED_TYPE",
        path,
        `enum property "${safeEcho(propKey)}" at ${path} has missing or empty enum_values`,
      );
    }
    if (values.length > MAX_ENUM_VALUES) {
      fail(
        "BOUNDS_EXCEEDED",
        path,
        `enum property "${safeEcho(propKey)}" at ${path} has ${values.length} values, exceeding MAX_ENUM_VALUES (${MAX_ENUM_VALUES})`,
      );
    }
  }
}

function validateEntity(entity: OntologyEntity, path: string): string {
  if (
    typeof entity?.name !== "string" ||
    !Array.isArray(entity.identity_keys)
  ) {
    fail(
      "MALFORMED_ONTOLOGY",
      path,
      `entity at ${path} is not a valid AST node`,
    );
  }
  const propEntries = Object.keys(entity.properties ?? {}).sort(
    compareCodePoint,
  );
  if (!SAFE_IDENTIFIER_RE.test(entity.name)) {
    fail(
      "INVALID_IDENTIFIER",
      `${path}.name`,
      `entity name "${safeEcho(entity.name)}" fails the safe-identifier rule ^[A-Za-z][A-Za-z0-9_]{0,62}$; SQL identifiers are only emitted from validated names`,
    );
  }
  if (propEntries.length > MAX_FIELDS_PER_ENTITY) {
    fail(
      "BOUNDS_EXCEEDED",
      `${path}.properties`,
      `entity "${safeEcho(entity.name)}" has ${propEntries.length} properties, exceeding MAX_FIELDS_PER_ENTITY (${MAX_FIELDS_PER_ENTITY})`,
    );
  }
  for (const key of propEntries) {
    if (!SAFE_IDENTIFIER_RE.test(key)) {
      fail(
        "INVALID_IDENTIFIER",
        `${path}.properties.${safeEcho(key)}`,
        `property key "${safeEcho(key)}" of entity "${safeEcho(entity.name)}" fails the safe-identifier rule ^[A-Za-z][A-Za-z0-9_]{0,62}$; SQL identifiers are only emitted from validated names`,
      );
    }
    if (RESERVED_COLUMNS.has(key)) {
      fail(
        "DUPLICATE_NAME",
        `${path}.properties.${key}`,
        `property "${safeEcho(key)}" of entity "${safeEcho(entity.name)}" collides with the reserved system column "${key}"`,
      );
    }
    checkProperty(key, entity.properties[key], `${path}.properties.${key}`);
  }
  if (propEntries.includes("id")) {
    const idType = entity.properties["id"].type;
    if (!isReferenceIdType(idType)) {
      fail(
        "UNSUPPORTED_TYPE",
        `${path}.properties.id`,
        refusedIdTypeMessage(safeEcho(entity.name), idType),
      );
    }
  }
  for (const key of entity.identity_keys) {
    if (!propEntries.includes(key)) {
      fail(
        "MALFORMED_ONTOLOGY",
        `${path}.identity_keys`,
        `identity key "${safeEcho(key)}" of entity "${safeEcho(entity.name)}" is not a declared property`,
      );
    }
  }
  const tableId = snakeCase(entity.name);
  if (!/^[a-z][a-z0-9_]*$/.test(tableId) || tableId.length > 63) {
    fail(
      "INVALID_IDENTIFIER",
      `${path}.name`,
      `entity name "${safeEcho(entity.name)}" does not map to a valid SQL table identifier`,
    );
  }
  return tableId;
}

// ---------------------------------------------------------------------------
// Document preparation: walk -> brand -> structure -> canonical normalisation
// ---------------------------------------------------------------------------

function prepareDoc(
  doc: unknown,
  label: string,
  isProxy: IsProxyDetector,
  state: WalkState,
): Validated<OntologyDocument> {
  if (doc === null || typeof doc !== "object") {
    fail(
      "HOSTILE_INPUT",
      label,
      `refusing a ${doc === null ? "null" : typeof doc} document at ${label}`,
    );
  }
  // 1. Fail-closed Proxy gate over the WHOLE tree BEFORE any reflection.
  assertNotHostile(doc, label, isProxy, state, 0);
  // 2. Verify the validatedBrand symbol via its own-property descriptor.
  let brandDesc: PropertyDescriptor | undefined;
  try {
    brandDesc = Object.getOwnPropertyDescriptor(doc, validatedBrand);
  } catch {
    brandDesc = undefined;
  }
  if (
    !brandDesc ||
    "get" in brandDesc ||
    "set" in brandDesc ||
    brandDesc.value !== "OntologyAst"
  ) {
    fail(
      "HOSTILE_INPUT",
      label,
      "the document lacks the validated AST brand (a raw OntologyDocument is refused)",
    );
  }
  // 3. Unwrap via the descriptor, then check the required AST structure
  //    through OWN property descriptors.
  const ast = ownValue(doc, "value", label) as OntologyDocument;
  if (!ast || typeof ast !== "object" || !hasOwnAstStructure(ast)) {
    fail(
      "MALFORMED_ONTOLOGY",
      label,
      "the validated AST is missing required structural fields (access, entities, links, kinetic_actions) or has an invalid schema_version",
    );
  }
  // 4. Canonical normalisation (throws OntologyCodecError on bounds /
  //    hostile shapes; caught by diffOntologyMigrations).
  return normalizeOntologyAst(doc as Validated<OntologyDocument>);
}

// ---------------------------------------------------------------------------
// allowDestructive validation
// ---------------------------------------------------------------------------

function validateAllowDestructive(
  raw: unknown,
): readonly DestructiveAllowance[] {
  const path = "options.allowDestructive";
  if (!Array.isArray(raw)) {
    fail(
      "MALFORMED_ONTOLOGY",
      path,
      "allowDestructive must be a dense array of { entity, field? } or { link } records",
    );
  }
  const bound = MAX_ENTITIES * MAX_FIELDS_PER_ENTITY;
  if (raw.length > bound) {
    fail(
      "BOUNDS_EXCEEDED",
      path,
      `allowDestructive has ${raw.length} entries, exceeding the bound ${bound} (MAX_ENTITIES * MAX_FIELDS_PER_ENTITY)`,
    );
  }
  const out: DestructiveAllowance[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entryPath = `${path}[${i}]`;
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(raw, String(i));
    } catch {
      fail(
        "HOSTILE_INPUT",
        entryPath,
        `reflection threw while reading index ${i} of ${path}`,
      );
    }
    if (!desc) {
      fail(
        "MALFORMED_ONTOLOGY",
        entryPath,
        `sparse array hole at index ${i} of ${path}`,
      );
    }
    if ("get" in desc || "set" in desc) {
      fail(
        "HOSTILE_INPUT",
        entryPath,
        `accessor at index ${i} of ${path} (getters are never invoked)`,
      );
    }
    const entry = desc.value;
    if (entry === null || typeof entry !== "object") {
      fail(
        "MALFORMED_ONTOLOGY",
        entryPath,
        "each allowDestructive entry must be a plain object with a string entity (and an optional string field)",
      );
    }
    const proto = Object.getPrototypeOf(entry);
    if (proto !== Object.prototype && proto !== null) {
      fail("HOSTILE_INPUT", entryPath, "entry has a non-plain prototype");
    }
    let keys: string[];
    try {
      keys = Object.getOwnPropertyNames(entry);
    } catch {
      fail(
        "HOSTILE_INPUT",
        entryPath,
        `reflection threw while enumerating the own keys of ${entryPath}`,
      );
    }
    for (const key of keys) {
      if (POLLUTING_KEYS.has(key)) {
        fail(
          "PROTOTYPE_POLLUTION",
          entryPath,
          `refusing prototype-polluting key "${safeEcho(key)}" at ${entryPath}`,
        );
      }
      if (key !== "entity" && key !== "field" && key !== "link") {
        fail(
          "MALFORMED_ONTOLOGY",
          entryPath,
          `allowDestructive entry carries an unexpected key "${safeEcho(key)}"`,
        );
      }
    }
    // LINK form: exactly `{ link }` — no other key may ride along.
    if (keys.includes("link")) {
      if (keys.length > 1) {
        fail(
          "MALFORMED_ONTOLOGY",
          entryPath,
          'a link allowance carries only the key "link"; the entity and field forms are separate entries',
        );
      }
      const linkValue = ownValue(entry, "link", entryPath);
      if (typeof linkValue !== "string" || linkValue.length === 0) {
        fail(
          "MALFORMED_ONTOLOGY",
          `${entryPath}.link`,
          "allowDestructive entry link must be a non-empty string",
        );
      }
      if (!SAFE_IDENTIFIER_RE.test(linkValue)) {
        fail(
          "INVALID_IDENTIFIER",
          `${entryPath}.link`,
          `allowDestructive entry link "${safeEcho(linkValue)}" fails the safe-identifier rule ^[A-Za-z][A-Za-z0-9_]{0,62}$`,
        );
      }
      out.push({ link: linkValue });
      continue;
    }
    if (!keys.includes("entity")) {
      fail(
        "MALFORMED_ONTOLOGY",
        entryPath,
        'allowDestructive entry is missing the required own field "entity"',
      );
    }
    const entity = ownValue(entry, "entity", entryPath);
    if (typeof entity !== "string" || entity.length === 0) {
      fail(
        "MALFORMED_ONTOLOGY",
        `${entryPath}.entity`,
        "allowDestructive entry entity must be a non-empty string",
      );
    }
    let field: string | undefined;
    if (keys.includes("field")) {
      const fieldValue = ownValue(entry, "field", entryPath);
      if (fieldValue === undefined) {
        fail(
          "MALFORMED_ONTOLOGY",
          `${entryPath}.field`,
          'allowDestructive entry field must be a non-empty string when present; an own "field" whose value is undefined is not an entity-level allowance — omit the "field" key to authorise an entity drop',
        );
      }
      if (typeof fieldValue !== "string" || fieldValue.length === 0) {
        fail(
          "MALFORMED_ONTOLOGY",
          `${entryPath}.field`,
          "allowDestructive entry field must be a non-empty string when present",
        );
      }
      if (!SAFE_IDENTIFIER_RE.test(fieldValue)) {
        fail(
          "INVALID_IDENTIFIER",
          `${entryPath}.field`,
          `allowDestructive entry field "${safeEcho(fieldValue)}" fails the safe-identifier rule ^[A-Za-z][A-Za-z0-9_]{0,62}$`,
        );
      }
      field = fieldValue;
    }
    out.push(field === undefined ? { entity } : { entity, field });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Link validation and SQL naming (mirrors PostgresTargetEmitter#planLinks)
// ---------------------------------------------------------------------------

const CARDINALITIES: ReadonlySet<string> = new Set([
  "one_to_one",
  "one_to_many",
  "many_to_one",
  "many_to_many",
]);

/** SQL table/column identifier rule (mirrors the emitter's tableId check). */
const SQL_IDENTIFIER_RE = /^[a-z][a-z0-9_]*$/;

function validateLink(link: unknown, index: number): OntologyLink {
  const indexPath = `links[${index}]`;
  if (link === null || typeof link !== "object" || Array.isArray(link)) {
    fail(
      "MALFORMED_ONTOLOGY",
      indexPath,
      `link at ${indexPath} is not a plain object`,
    );
  }
  const proto = Object.getPrototypeOf(link);
  if (proto !== Object.prototype && proto !== null) {
    fail(
      "HOSTILE_INPUT",
      indexPath,
      `link at ${indexPath} is not a plain object`,
    );
  }
  const name = ownValue(link as object, "name", indexPath);
  if (typeof name !== "string" || name.length === 0) {
    fail(
      "MALFORMED_ONTOLOGY",
      indexPath,
      `link at ${indexPath} is missing a non-empty string "name"`,
    );
  }
  const path = `links[${safeEcho(name)}]`;
  if (!SAFE_IDENTIFIER_RE.test(name)) {
    fail(
      "INVALID_IDENTIFIER",
      path,
      `link name "${safeEcho(name)}" fails the safe-identifier rule ^[A-Za-z][A-Za-z0-9_]{0,62}$; SQL identifiers are only emitted from validated names`,
    );
  }
  const from = ownValue(link as object, "from", path);
  const to = ownValue(link as object, "to", path);
  const cardinality = ownValue(link as object, "cardinality", path);
  if (typeof from !== "string" || typeof to !== "string") {
    fail(
      "MALFORMED_ONTOLOGY",
      path,
      `link "${safeEcho(name)}" must carry string "from" and "to" entity names`,
    );
  }
  if (typeof cardinality !== "string" || !CARDINALITIES.has(cardinality)) {
    fail(
      "MALFORMED_ONTOLOGY",
      path,
      `link "${safeEcho(name)}" has unsupported cardinality "${safeEcho(cardinality)}"`,
    );
  }
  const join = ownValue(link as object, "join", path);
  if (join === null || typeof join !== "object" || Array.isArray(join)) {
    fail(
      "MALFORMED_ONTOLOGY",
      `${path}.join`,
      `link "${safeEcho(name)}" is missing a plain-object "join"`,
    );
  }
  const fromField = ownValue(join as object, "from_field", `${path}.join`);
  const toField = ownValue(join as object, "to_field", `${path}.join`);
  if (typeof fromField !== "string" || typeof toField !== "string") {
    fail(
      "MALFORMED_ONTOLOGY",
      `${path}.join`,
      `link "${safeEcho(name)}" must carry string "join.from_field" and "join.to_field"`,
    );
  }
  return {
    name,
    from,
    to,
    cardinality: cardinality as OntologyCardinality,
    join: { from_field: fromField, to_field: toField },
  };
}

/** Index links by name; a duplicate link name is a refusal, not a shadow. */
function indexLinks(
  links: readonly unknown[],
  label: string,
): Map<string, OntologyLink> {
  const byName = new Map<string, OntologyLink>();
  for (let i = 0; i < links.length; i++) {
    const link = validateLink(links[i], i);
    const path = `${label}.links[${safeEcho(link.name)}]`;
    if (byName.has(link.name)) {
      fail(
        "DUPLICATE_NAME",
        path,
        `link name "${safeEcho(link.name)}" is declared more than once`,
      );
    }
    byName.set(link.name, link);
  }
  return byName;
}

/** SQL identifier gate for a derived link column/table/type name. */
function checkSqlIdentifier(id: string, path: string, kind: string): void {
  if (!SQL_IDENTIFIER_RE.test(id) || id.length > MAX_SQL_IDENTIFIER_BYTES) {
    fail(
      "INVALID_IDENTIFIER",
      path,
      `${kind} does not map to a valid SQL identifier (^[a-z][a-z0-9_]*$, max ${MAX_SQL_IDENTIFIER_BYTES} bytes)`,
    );
  }
}

/** The SQL type of a referenced table's `id` column (defaults to uuid). */
function referencedIdSqlType(
  entity: OntologyEntity | undefined,
  tableId: string,
  path: string,
): string {
  const idProp = entity?.properties["id"];
  if (idProp === undefined) return "uuid";
  return columnSqlType(idProp, tableId, "id", path);
}

/** One generated reference column, as `schema.ts` declares it. */
function referenceColumnSql(column: string, source: string): string {
  return `"${column}" text GENERATED ALWAYS AS (${referenceExpression(source)}) STORED`;
}

/** The foreign key from a link column's reference to the target's `tenant_ref`. */
function referenceForeignKeySql(
  tableId: string,
  column: string,
  targetTableId: string,
): string {
  const name = referenceForeignKeyName(tableId, column);
  return `ALTER TABLE "${tableId}" ADD CONSTRAINT "${name}" FOREIGN KEY ("${referenceColumnName(column)}") REFERENCES "${targetTableId}"("${TENANT_REF_COLUMN}");`;
}

/**
 * The plain foreign key of a link column, under the name `schema.ts` gives it,
 * so that a later push keeps it.
 */
function plainReferenceSql(
  tableId: string,
  column: string,
  targetTableId: string,
): string {
  const name = plainForeignKeyName(tableId, column, targetTableId);
  return `CONSTRAINT "${name}" REFERENCES "${targetTableId}"("id")`;
}

// ---------------------------------------------------------------------------
// Link diffing (added / dropped / changed)
// ---------------------------------------------------------------------------

/**
 * The table that carries the generated FK column and the column name, per
 * `PostgresTargetEmitter#planLinks`: one_to_many stores `${from}_id` on the
 * TO table; many_to_one and one_to_one store `${to}_id` on the FROM table.
 */
function foreignKeyPlacement(
  link: OntologyLink,
  fromTableId: string,
  toTableId: string,
): {
  readonly holderTableId: string;
  readonly column: string;
  readonly targetTableId: string;
} {
  if (link.cardinality === "one_to_many") {
    return {
      holderTableId: toTableId,
      column: `${fromTableId}_id`,
      targetTableId: fromTableId,
    };
  }
  return {
    holderTableId: fromTableId,
    column: `${toTableId}_id`,
    targetTableId: toTableId,
  };
}

/** Module-level FK-column occupancy check (mirrors the emitter's helper). */
function claimFkColumn(
  usedColumns: ReadonlyMap<string, Set<string>>,
  tableId: string,
  column: string,
  path: string,
): void {
  const set = usedColumns.get(tableId);
  if (set === undefined) return;
  if (set.has(column)) {
    fail(
      "DUPLICATE_NAME",
      path,
      `generated foreign-key column "${safeEcho(column)}" on table "${tableId}" collides with an existing column`,
    );
  }
  const reference = referenceColumnName(column);
  if (set.has(reference)) {
    fail(
      "DUPLICATE_NAME",
      path,
      `property "${safeEcho(reference)}" on table "${tableId}" has the reserved name of the tenant reference column of the link column "${safeEcho(column)}"`,
    );
  }
  set.add(column);
  set.add(reference);
}

/**
 * Reserve the SQL names generated by UNCHANGED links BEFORE the diff walk
 * runs (order-independence): an unchanged link's FK column joins the
 * post-migration column occupancy — refusing a NEW property that already
 * claims the same name — and its junction table name joins the registry,
 * so a NEW entity claiming the same table is refused as a collision.
 * Returns the populated column-occupancy map for the link walk's own
 * added-link claims.
 */
function reserveUnchangedLinkNames(
  registry: SqlNameRegistry,
  fromLinks: ReadonlyMap<string, OntologyLink>,
  toLinks: ReadonlyMap<string, OntologyLink>,
  toByTableId: ReadonlyMap<string, OntologyEntity>,
): Map<string, Set<string>> {
  // Column occupancy per post-migration table: the declared `id`, the
  // reserved system columns, and every declared property.
  const usedColumns = new Map<string, Set<string>>();
  for (const [tableId, entity] of toByTableId) {
    usedColumns.set(
      tableId,
      new Set<string>([
        "id",
        ...RESERVED_COLUMNS,
        ...Object.keys(entity.properties ?? {}),
      ]),
    );
  }
  // UNCHANGED links keep their generated names in the live schema: reserve
  // the FK column and claim the junction table name so a NEW property or
  // entity claiming the same name is refused as a collision.
  for (const [name, fromLink] of fromLinks) {
    const toLink = toLinks.get(name);
    if (toLink === undefined) continue;
    const differs =
      fromLink.from !== toLink.from ||
      fromLink.to !== toLink.to ||
      fromLink.cardinality !== toLink.cardinality ||
      fromLink.join.from_field !== toLink.join.from_field ||
      fromLink.join.to_field !== toLink.join.to_field;
    if (differs) continue; // refused later, in the main walk
    const path = `links[${safeEcho(name)}]`;
    const fromTableId = snakeCase(fromLink.from);
    const toTableId = snakeCase(fromLink.to);
    if (fromLink.cardinality === "many_to_many") {
      const {
        tableId: junctionId,
        fromColumn,
        toColumn,
      } = linkTableFor(fromLink, fromTableId, toTableId);
      // No `registry.has` guard here: this pre-pass runs BEFORE any new
      // entity table claims its name, so any prior registration (the
      // from-schema seed) is a genuine conflicting table claim and the
      // later claimant is refused as a collision.
      registry.claim(junctionId, path, "junction table");
      registry.claim(
        uniqueIndexName(junctionId, [fromColumn, toColumn]),
        path,
        "unique index",
      );
      continue;
    }
    const placement = foreignKeyPlacement(fromLink, fromTableId, toTableId);
    claimFkColumn(usedColumns, placement.holderTableId, placement.column, path);
    if (fromLink.cardinality === "one_to_one") {
      registry.claim(
        uniqueIndexName(placement.holderTableId, [placement.column]),
        path,
        "unique index",
      );
    }
  }
  return usedColumns;
}

function diffLinks(
  statements: string[],
  dropStatements: string[],
  addStatements: string[],
  changes: OntologyMigrationChange[],
  registry: SqlNameRegistry,
  usedColumns: ReadonlyMap<string, Set<string>>,
  allowDestructive: readonly DestructiveAllowance[],
  fromLinks: ReadonlyMap<string, OntologyLink>,
  toLinks: ReadonlyMap<string, OntologyLink>,
  fromByTableId: ReadonlyMap<string, OntologyEntity>,
  toByTableId: ReadonlyMap<string, OntologyEntity>,
): void {
  const names = [...new Set([...fromLinks.keys(), ...toLinks.keys()])].sort(
    compareCodePoint,
  );
  for (const name of names) {
    const fromLink = fromLinks.get(name);
    const toLink = toLinks.get(name);
    const path = `links[${safeEcho(name)}]`;

    if (fromLink !== undefined && toLink !== undefined) {
      const differs =
        fromLink.from !== toLink.from ||
        fromLink.to !== toLink.to ||
        fromLink.cardinality !== toLink.cardinality ||
        fromLink.join.from_field !== toLink.join.from_field ||
        fromLink.join.to_field !== toLink.join.to_field;
      if (differs) {
        fail(
          "UNSUPPORTED_TYPE",
          path,
          `link "${safeEcho(name)}" changed (from/to/cardinality/join); link rewrites and retargeting are not supported in place`,
        );
      }
      continue; // unchanged — no SQL (names were reserved in the pre-pass)
    }

    if (toLink !== undefined) {
      // ADDED link.
      const fromTableId = snakeCase(toLink.from);
      const toTableId = snakeCase(toLink.to);
      checkSqlIdentifier(
        fromTableId,
        path,
        `link endpoint table "${safeEcho(fromTableId)}"`,
      );
      checkSqlIdentifier(
        toTableId,
        path,
        `link endpoint table "${safeEcho(toTableId)}"`,
      );
      const fromEntity = toByTableId.get(fromTableId);
      const toEntity = toByTableId.get(toTableId);
      if (fromEntity === undefined || toEntity === undefined) {
        fail(
          "MALFORMED_ONTOLOGY",
          path,
          `link "${safeEcho(name)}" references an undeclared entity`,
        );
      }
      if (toLink.cardinality === "many_to_many") {
        const {
          tableId: junctionId,
          fromColumn,
          toColumn,
        } = linkTableFor(toLink, fromTableId, toTableId);
        checkSqlIdentifier(
          junctionId,
          path,
          `junction table name "${safeEcho(junctionId)}"`,
        );
        checkSqlIdentifier(
          fromColumn,
          path,
          `junction column name "${safeEcho(fromColumn)}"`,
        );
        checkSqlIdentifier(
          toColumn,
          path,
          `junction column name "${safeEcho(toColumn)}"`,
        );
        const indexName = uniqueIndexName(junctionId, [fromColumn, toColumn]);
        registry.claim(junctionId, path, "junction table");
        registry.claim(indexName, path, "unique index");
        // Link ADDs are held apart from entity creates/alters so the final
        // statement list can order every link DROP before every link ADD
        // (a replaced link may reuse the dropped link's junction table or
        // FK column name).
        addStatements.push(
          `CREATE TABLE "${junctionId}" (\n` +
            `  "tenant_id" uuid NOT NULL,\n` +
            `  "source_system" text NOT NULL,\n` +
            `  "source_record_id" text NOT NULL,\n` +
            `  "source_location" text NOT NULL,\n` +
            `  ${referenceColumnSql(referenceColumnName(fromColumn), fromColumn)},\n` +
            `  "${fromColumn}" ${referencedIdSqlType(fromEntity, fromTableId, path)} NOT NULL ${plainReferenceSql(junctionId, fromColumn, fromTableId)},\n` +
            `  ${referenceColumnSql(referenceColumnName(toColumn), toColumn)},\n` +
            `  "${toColumn}" ${referencedIdSqlType(toEntity, toTableId, path)} NOT NULL ${plainReferenceSql(junctionId, toColumn, toTableId)}\n` +
            `);`,
        );
        addStatements.push(
          `CREATE UNIQUE INDEX "${indexName}" ON "${junctionId}" ("tenant_id", "${fromColumn}", "${toColumn}");`,
          referenceForeignKeySql(junctionId, fromColumn, fromTableId),
          referenceForeignKeySql(junctionId, toColumn, toTableId),
        );
        changes.push({
          kind: "add_link",
          entity: name,
          tableId: junctionId,
          destructive: false,
        });
        continue;
      }
      const placement = foreignKeyPlacement(toLink, fromTableId, toTableId);
      checkSqlIdentifier(
        placement.column,
        path,
        `foreign-key column name "${safeEcho(placement.column)}"`,
      );
      claimFkColumn(
        usedColumns,
        placement.holderTableId,
        placement.column,
        path,
      );
      const targetEntity =
        placement.targetTableId === fromTableId ? fromEntity : toEntity;
      // one_to_one adds the unique index that `schema.ts` declares, same name.
      const indexName =
        toLink.cardinality === "one_to_one"
          ? uniqueIndexName(placement.holderTableId, [placement.column])
          : undefined;
      if (indexName !== undefined) {
        registry.claim(indexName, path, "unique index");
      }
      // A holder table that already exists (and may hold rows) cannot take a
      // NOT NULL column without a default — emit a nullable column instead.
      // A holder table created in THIS migration is still empty and keeps
      // its NOT NULL rule.
      const columnSql = `ALTER TABLE "${placement.holderTableId}" ADD COLUMN "${placement.column}" ${referencedIdSqlType(targetEntity, placement.targetTableId, path)}`;
      const reference = plainReferenceSql(
        placement.holderTableId,
        placement.column,
        placement.targetTableId,
      );
      addStatements.push(
        fromByTableId.has(placement.holderTableId)
          ? `${columnSql} ${reference}; -- nullable: safe add on existing rows`
          : `${columnSql} NOT NULL ${reference};`,
        // After its link column here: an added column's expression can only
        // name columns the table already has.
        `ALTER TABLE "${placement.holderTableId}" ADD COLUMN ${referenceColumnSql(referenceColumnName(placement.column), placement.column)};`,
        referenceForeignKeySql(
          placement.holderTableId,
          placement.column,
          placement.targetTableId,
        ),
      );
      if (indexName !== undefined) {
        addStatements.push(
          `CREATE UNIQUE INDEX "${indexName}" ON "${placement.holderTableId}" ("tenant_id", "${placement.column}");`,
        );
      }
      changes.push({
        kind: "add_link",
        entity: name,
        tableId: placement.holderTableId,
        destructive: false,
      });
      continue;
    }

    // DROPPED link — destructive; requires an explicit `{ link }` allowance.
    const prevLink = fromLink!;
    const authorised = allowDestructive.some(
      (allowance) => allowance.link === name,
    );
    if (!authorised) {
      fail(
        "DESTRUCTIVE_CHANGE_REFUSED",
        path,
        `link "${safeEcho(name)}" is removed from the ontology; dropping its column or junction table is destructive and requires an explicit allowDestructive entry { link: "${safeEcho(name)}" }`,
      );
    }
    const fromTableId = snakeCase(prevLink.from);
    const toTableId = snakeCase(prevLink.to);
    const prevFromEntity = fromByTableId.get(fromTableId);
    const prevToEntity = fromByTableId.get(toTableId);
    if (prevFromEntity === undefined || prevToEntity === undefined) {
      fail(
        "MALFORMED_ONTOLOGY",
        path,
        `link "${safeEcho(name)}" references an undeclared entity`,
      );
    }
    if (prevLink.cardinality === "many_to_many") {
      const { tableId: junctionId } = linkTableFor(
        prevLink,
        fromTableId,
        toTableId,
      );
      // Emitted BEFORE the entity-table drops below; a dropped endpoint
      // entity's own DROP TABLE follows, never leaving the junction behind.
      dropStatements.push(`DROP TABLE "${junctionId}";`);
      changes.push({
        kind: "drop_link",
        entity: name,
        tableId: junctionId,
        destructive: true,
      });
    } else {
      const placement = foreignKeyPlacement(prevLink, fromTableId, toTableId);
      // If the holder table is itself being dropped in this migration, its
      // DROP TABLE already removes the FK columns. When the target table is
      // dropped too, the columns go first: the tables are dropped by name, and
      // PostgreSQL keeps a table a foreign key still points to.
      const dropped = (tableId: string) =>
        fromByTableId.has(tableId) && !toByTableId.has(tableId);
      if (
        !dropped(placement.holderTableId) ||
        (placement.targetTableId !== placement.holderTableId &&
          dropped(placement.targetTableId))
      ) {
        // The reference column first: it is computed from the link column.
        for (const column of [
          referenceColumnName(placement.column),
          placement.column,
        ]) {
          dropStatements.push(
            `ALTER TABLE "${placement.holderTableId}" DROP COLUMN "${column}";`,
          );
        }
      }
      changes.push({
        kind: "drop_link",
        entity: name,
        tableId: placement.holderTableId,
        destructive: true,
      });
    }
  }
}

/** The columns, foreign keys and unique index that one link stands for. */
export interface OntologyLinkColumns {
  readonly link: string;
  /** The holder table, or the junction table of a many-to-many link. */
  readonly tableId: string;
  readonly columns: readonly string[];
  readonly foreignKeys: readonly {
    readonly name: string;
    readonly column: string;
    readonly references: string;
  }[];
  readonly uniqueIndex?: string;
  /** The entities the link columns point to, one for each column of the link. */
  readonly targets: readonly string[];
}

/**
 * The names the migration and `schema.ts` give a link of a validated document.
 * It takes no decision of its own: it reads the same helpers as the diff.
 */
export function describeLinkColumns(link: OntologyLink): OntologyLinkColumns {
  const fromTableId = snakeCase(link.from);
  const toTableId = snakeCase(link.to);
  let tableId: string;
  let ends: { column: string; target: string }[];
  let indexed: string[] | undefined;
  if (link.cardinality === "many_to_many") {
    const junction = linkTableFor(link, fromTableId, toTableId);
    tableId = junction.tableId;
    ends = [
      { column: junction.fromColumn, target: fromTableId },
      { column: junction.toColumn, target: toTableId },
    ];
    indexed = [junction.fromColumn, junction.toColumn];
  } else {
    const placement = foreignKeyPlacement(link, fromTableId, toTableId);
    tableId = placement.holderTableId;
    ends = [{ column: placement.column, target: placement.targetTableId }];
    if (link.cardinality === "one_to_one") indexed = [placement.column];
  }
  return {
    link: link.name,
    tableId,
    targets: ends.map(({ target }) =>
      target === fromTableId ? link.from : link.to,
    ),
    columns: ends.flatMap(({ column }) => [
      column,
      referenceColumnName(column),
    ]),
    foreignKeys: ends.flatMap(({ column, target }) => [
      {
        name: plainForeignKeyName(tableId, column, target),
        column,
        references: `${target}.id`,
      },
      {
        name: referenceForeignKeyName(tableId, column),
        column: referenceColumnName(column),
        references: `${target}.${TENANT_REF_COLUMN}`,
      },
    ]),
    ...(indexed === undefined
      ? {}
      : { uniqueIndex: uniqueIndexName(tableId, indexed) }),
  };
}

/** A table of both documents whose identity keys differ. */
export interface OntologyIdentityKeyChange {
  readonly tableId: string;
  /** It had identity keys before, so it has an index that has to go. */
  readonly replaced: boolean;
}

/** The migration writes nothing for these; `schema.ts` declares the index. */
export function listIdentityKeyChanges(
  before: OntologyDocument,
  after: OntologyDocument,
): OntologyIdentityKeyChange[] {
  const old = new Map(before.entities.map((e) => [e.name, e.identity_keys]));
  return after.entities.flatMap((entity) => {
    const keys = old.get(entity.name);
    return keys === undefined || keys.join() === entity.identity_keys.join()
      ? []
      : [{ tableId: snakeCase(entity.name), replaced: keys.length > 0 }];
  });
}

// ---------------------------------------------------------------------------
// Emission helpers
// ---------------------------------------------------------------------------

const MIGRATION_HEADER =
  "-- GENERATED by @hexagen/ontology OntologyMigration — do not edit.\n";

function emitEnumType(
  statements: string[],
  registry: SqlNameRegistry,
  tableId: string,
  field: string,
  prop: OntologyProperty,
  entityName: string,
): void {
  const enumId = enumTypeId(tableId, field);
  registry.claim(
    enumId,
    `entities[${safeEcho(entityName)}].properties.${safeEcho(field)}`,
    "pgEnum",
  );
  const values = [...(prop.enum_values ?? [])].sort(compareCodePoint);
  statements.push(
    `CREATE TYPE "${enumId}" AS ENUM (${values
      .map((value) => sqlStringLiteral(value))
      .join(", ")});`,
  );
}

function emitCreateTable(
  statements: string[],
  changes: OntologyMigrationChange[],
  registry: SqlNameRegistry,
  entity: OntologyEntity,
): void {
  const tableId = snakeCase(entity.name);
  registry.claim(tableId, `entities[${safeEcho(entity.name)}]`, "table");
  const propKeys = Object.keys(entity.properties ?? {}).sort(compareCodePoint);
  // Enum types are created before the table that references them.
  for (const key of propKeys) {
    const prop = entity.properties[key];
    if (prop.type === "enum") {
      emitEnumType(statements, registry, tableId, key, prop, entity.name);
    }
  }
  const lines: string[] = [];
  // A DECLARED `id` is the primary key whatever its type; the ordinary
  // property loop below skips it so `id` is never emitted twice.
  const declaredId = Object.prototype.hasOwnProperty.call(
    entity.properties,
    "id",
  );
  if (declaredId) {
    const idProp = entity.properties["id"];
    lines.push(
      `  "id" ${columnSqlType(idProp, tableId, "id", `entities[${safeEcho(entity.name)}].properties.id`)} PRIMARY KEY`,
    );
  } else {
    lines.push(`  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid()`);
  }
  lines.push(`  "tenant_id" uuid NOT NULL`);
  lines.push(`  "source_system" text NOT NULL`);
  lines.push(`  "source_record_id" text NOT NULL`);
  lines.push(`  "source_location" text NOT NULL`);
  for (const key of propKeys) {
    if (key === "id") continue; // already emitted as the primary key
    const prop = entity.properties[key];
    lines.push(
      `  "${key}" ${columnSqlType(prop, tableId, key, `entities[${safeEcho(entity.name)}].properties.${safeEcho(key)}`)} NOT NULL`,
    );
  }
  lines.push(`  ${referenceColumnSql(TENANT_REF_COLUMN, "id")}`);
  statements.push(`CREATE TABLE "${tableId}" (\n${lines.join(",\n")}\n);`);
  const tenantKey = tenantRefKeyName(tableId);
  registry.claim(
    tenantKey,
    `entities[${safeEcho(entity.name)}]`,
    "unique constraint",
  );
  statements.push(
    `ALTER TABLE "${tableId}" ADD CONSTRAINT "${tenantKey}" UNIQUE ("${TENANT_REF_COLUMN}");`,
  );
  // Identity keys get the index `schema.ts` declares, with its name and columns:
  // drizzle-kit push would replace a constraint of the same name by it.
  if (entity.identity_keys.length > 0) {
    const indexName = uniqueIndexName(tableId, entity.identity_keys);
    registry.claim(
      indexName,
      `entities[${safeEcho(entity.name)}]`,
      "unique index",
    );
    const columns = entity.identity_keys.map((key) => `"${key}"`).join(", ");
    statements.push(
      `CREATE UNIQUE INDEX "${indexName}" ON "${tableId}" ("tenant_id", ${columns});`,
    );
  }
  changes.push({
    kind: "add_entity",
    entity: entity.name,
    tableId,
    destructive: false,
  });
}

function emitDropTable(
  statements: string[],
  changes: OntologyMigrationChange[],
  allowDestructive: readonly DestructiveAllowance[],
  entity: OntologyEntity,
): void {
  const tableId = snakeCase(entity.name);
  const authorised = allowDestructive.some(
    (allowance) =>
      allowance.entity === entity.name && allowance.field === undefined,
  );
  if (!authorised) {
    fail(
      "DESTRUCTIVE_CHANGE_REFUSED",
      `entities[${safeEcho(entity.name)}]`,
      `entity "${safeEcho(entity.name)}" is removed from the ontology; dropping its table is destructive and requires an explicit allowDestructive entry { entity: "${safeEcho(entity.name)}" }`,
    );
  }
  statements.push(`DROP TABLE "${tableId}";`);
  changes.push({
    kind: "drop_entity",
    entity: entity.name,
    tableId,
    destructive: true,
  });
}

function diffEntityFields(
  statements: string[],
  enumStatements: string[],
  changes: OntologyMigrationChange[],
  registry: SqlNameRegistry,
  allowDestructive: readonly DestructiveAllowance[],
  tableId: string,
  fromEntity: OntologyEntity,
  toEntity: OntologyEntity,
): void {
  const entityPath = `entities[${safeEcho(toEntity.name)}]`;
  const fromKeys = Object.keys(fromEntity.properties ?? {}).sort(
    compareCodePoint,
  );
  const toKeys = Object.keys(toEntity.properties ?? {}).sort(compareCodePoint);
  const fromSet = new Set(fromKeys);
  const toSet = new Set(toKeys);

  // Shared fields: type changes and existing-enum value diffs are refused.
  for (const key of toKeys) {
    if (!fromSet.has(key)) continue;
    const fromProp = fromEntity.properties[key];
    const toProp = toEntity.properties[key];
    const propPath = `${entityPath}.properties.${safeEcho(key)}`;
    if (fromProp.type !== toProp.type) {
      fail(
        "UNSUPPORTED_TYPE",
        propPath,
        `field "${safeEcho(key)}" of entity "${safeEcho(toEntity.name)}" changes type "${safeEcho(fromProp.type)}" -> "${safeEcho(toProp.type)}"; field type migrations are not supported in this lane`,
      );
    }
    if (fromProp.type === "enum") {
      const fromValues = [...(fromProp.enum_values ?? [])];
      const toValues = [...(toProp.enum_values ?? [])];
      for (const value of [...fromValues, ...toValues]) {
        if (typeof value !== "string") {
          fail(
            "MALFORMED_ONTOLOGY",
            propPath,
            `enum property "${safeEcho(key)}" of entity "${safeEcho(toEntity.name)}" carries a non-string enum value`,
          );
        }
      }
      const fromSorted = [...fromValues].sort(compareCodePoint);
      const toSorted = [...toValues].sort(compareCodePoint);
      const fromSet = new Set(fromSorted);
      const toSet = new Set(toSorted);
      // PostgreSQL cannot drop a value from an existing enum type: removed
      // values are ALWAYS refused, even under allowDestructive.
      const removed = fromSorted.filter((value) => !toSet.has(value));
      if (removed.length > 0) {
        fail(
          "UNSUPPORTED_TYPE",
          propPath,
          `enum values of field "${safeEcho(key)}" of entity "${safeEcho(toEntity.name)}" were removed (${removed.map(safeEcho).join(", ")}); PostgreSQL cannot drop a value from an existing enum type`,
        );
      }
      const added = toSorted.filter((value) => !fromSet.has(value));
      if (added.length > 0) {
        if (toSorted.length > MAX_ENUM_VALUES) {
          fail(
            "BOUNDS_EXCEEDED",
            propPath,
            `enum property "${safeEcho(key)}" of entity "${safeEcho(toEntity.name)}" would hold ${toSorted.length} values, exceeding MAX_ENUM_VALUES (${MAX_ENUM_VALUES})`,
          );
        }
        const enumId = enumTypeId(tableId, key);
        checkSqlIdentifier(
          enumId,
          propPath,
          `enum type name "${safeEcho(enumId)}"`,
        );
        for (const value of added) {
          // ALTER TYPE ... ADD VALUE is an enum operation, not a column
          // addition: it keeps its own emission bucket so it retains its
          // pre-link-drop position in the final statement list.
          enumStatements.push(
            `ALTER TYPE "${enumId}" ADD VALUE ${sqlStringLiteral(value)};`,
          );
        }
        changes.push({
          kind: "add_enum_value",
          entity: toEntity.name,
          tableId,
          field: key,
          destructive: false,
        });
      }
    }
  }

  // Added fields.
  for (const key of toKeys) {
    if (fromSet.has(key)) continue;
    const prop = toEntity.properties[key];
    const propPath = `${entityPath}.properties.${safeEcho(key)}`;
    if (key === "id" && !fromSet.has("id")) {
      fail(
        "UNSUPPORTED_TYPE",
        propPath,
        `entity "${safeEcho(toEntity.name)}" gains a declared "id" primary key; altering the primary key in place is not supported in this lane`,
      );
    }
    if (prop.type === "enum") {
      emitEnumType(statements, registry, tableId, key, prop, toEntity.name);
    }
    // Added columns on an existing (possibly populated) table cannot be
    // NOT NULL without a default — emit a nullable column instead.
    statements.push(
      `ALTER TABLE "${tableId}" ADD COLUMN "${key}" ${columnSqlType(prop, tableId, key, propPath)}; -- nullable: safe add on existing rows`,
    );
    changes.push({
      kind: "add_field",
      entity: toEntity.name,
      tableId,
      field: key,
      destructive: false,
    });
  }

  // Removed fields (destructive).
  for (const key of fromKeys) {
    if (toSet.has(key)) continue;
    const propPath = `${entityPath}.properties.${safeEcho(key)}`;
    if (key === "id") {
      fail(
        "UNSUPPORTED_TYPE",
        propPath,
        `entity "${safeEcho(toEntity.name)}" loses its "id" primary key; dropping the primary key column is not supported in this lane`,
      );
    }
    const authorised = allowDestructive.some(
      (allowance) =>
        allowance.entity === toEntity.name && allowance.field === key,
    );
    if (!authorised) {
      fail(
        "DESTRUCTIVE_CHANGE_REFUSED",
        propPath,
        `field "${safeEcho(key)}" of entity "${safeEcho(toEntity.name)}" is removed from the ontology; dropping a column is destructive and requires an explicit allowDestructive entry { entity: "${safeEcho(toEntity.name)}", field: "${safeEcho(key)}" }`,
      );
    }
    statements.push(`ALTER TABLE "${tableId}" DROP COLUMN "${key}";`);
    changes.push({
      kind: "drop_field",
      entity: toEntity.name,
      tableId,
      field: key,
      destructive: true,
    });
  }
}

// ---------------------------------------------------------------------------
// The diff
// ---------------------------------------------------------------------------

function buildPlan(
  fromDoc: Validated<OntologyDocument>,
  toDoc: Validated<OntologyDocument>,
  options: unknown,
): OntologyMigrationPlan {
  // -- options -------------------------------------------------------------
  if (
    options === null ||
    typeof options !== "object" ||
    Array.isArray(options)
  ) {
    fail(
      "HOSTILE_INPUT",
      "options",
      `refusing a ${options === null ? "null" : Array.isArray(options) ? "non-plain" : typeof options} options value`,
    );
  }
  const optionsProto = Object.getPrototypeOf(options);
  if (optionsProto !== Object.prototype && optionsProto !== null) {
    fail(
      "HOSTILE_INPUT",
      "options",
      "options must be a plain object with an isProxy detector function",
    );
  }
  // Read `isProxy` through its OWN descriptor FIRST — an accessor is refused
  // without ever being invoked, and a missing detector fails closed — then
  // gate the whole options tree.
  let isProxyDesc: PropertyDescriptor | undefined;
  try {
    isProxyDesc = Object.getOwnPropertyDescriptor(options as object, "isProxy");
  } catch {
    isProxyDesc = undefined;
  }
  if (!isProxyDesc || "get" in isProxyDesc || "set" in isProxyDesc) {
    fail(
      "HOSTILE_INPUT",
      "options.isProxy",
      "a proxy detector function is required and must fail closed",
    );
  }
  const isProxyValue = isProxyDesc.value;
  if (typeof isProxyValue !== "function") {
    fail(
      "HOSTILE_INPUT",
      "options.isProxy",
      "a proxy detector function is required and must fail closed",
    );
  }
  const isProxy = isProxyValue as IsProxyDetector;
  const state: WalkState = { nodes: 0 };
  assertNotHostile(options, "options", isProxy, state, 0);
  const allowDestructiveRaw = Object.prototype.hasOwnProperty.call(
    options,
    "allowDestructive",
  )
    ? ownValue(
        options as object,
        "allowDestructive",
        "options.allowDestructive",
      )
    : undefined;
  const allowDestructive =
    allowDestructiveRaw === undefined
      ? []
      : validateAllowDestructive(allowDestructiveRaw);

  // -- documents -----------------------------------------------------------
  const fromNormalized = prepareDoc(fromDoc, "from", isProxy, state);
  const toNormalized = prepareDoc(toDoc, "to", isProxy, state);
  const fromCanonical = ownValue(
    fromNormalized as unknown as object,
    "value",
    "from.normalized",
  ) as OntologyDocument;
  const toCanonical = ownValue(
    toNormalized as unknown as object,
    "value",
    "to.normalized",
  ) as OntologyDocument;

  for (const [label, canonical] of [
    ["from", fromCanonical],
    ["to", toCanonical],
  ] as const) {
    if (canonical.entities.length > MAX_ENTITIES) {
      fail(
        "BOUNDS_EXCEEDED",
        `${label}.entities`,
        `document has ${canonical.entities.length} entities, exceeding MAX_ENTITIES (${MAX_ENTITIES})`,
      );
    }
    if (canonical.links.length > MAX_LINKS) {
      fail(
        "BOUNDS_EXCEEDED",
        `${label}.links`,
        `document has ${canonical.links.length} links, exceeding MAX_LINKS (${MAX_LINKS})`,
      );
    }
  }

  // -- per-entity structural validation (both documents, fail closed) ------
  for (const entity of fromCanonical.entities) {
    validateEntity(entity, `from.entities[${safeEcho(entity.name)}]`);
  }
  for (const entity of toCanonical.entities) {
    validateEntity(entity, `to.entities[${safeEcho(entity.name)}]`);
  }

  // -- enum type names: 63-byte limit and truncation collisions -------------
  const enumTruncations = new Map<string, string>();
  const enumNamesOverLimit: { readonly id: string; readonly path: string }[] =
    [];
  checkEnumNameLimits(
    "from",
    fromCanonical.entities,
    enumTruncations,
    enumNamesOverLimit,
  );
  checkEnumNameLimits(
    "to",
    toCanonical.entities,
    enumTruncations,
    enumNamesOverLimit,
  );
  if (enumNamesOverLimit.length > 0) {
    const first = enumNamesOverLimit[0]!;
    fail(
      "INVALID_IDENTIFIER",
      first.path,
      `enum type name "${safeEcho(first.id)}" exceeds the PostgreSQL ${MAX_SQL_IDENTIFIER_BYTES}-byte identifier limit`,
    );
  }

  // -- link records: structural validation (both documents, fail closed) ----
  const fromLinks = indexLinks(fromCanonical.links, "from");
  const toLinks = indexLinks(toCanonical.links, "to");

  // -- shared SQL-name registry, seeded with the EXISTING database schema ---
  const registry = new SqlNameRegistry();
  for (const entity of fromCanonical.entities) {
    const tableId = snakeCase(entity.name);
    registry.claim(tableId, `from.entities[${safeEcho(entity.name)}]`, "table");
    for (const key of Object.keys(entity.properties ?? {}).sort(
      compareCodePoint,
    )) {
      const prop = entity.properties[key];
      if (prop.type === "enum") {
        registry.claim(
          enumTypeId(tableId, key),
          `from.entities[${safeEcho(entity.name)}].properties.${safeEcho(key)}`,
          "pgEnum",
        );
      }
    }
  }

  for (const entity of fromCanonical.entities) {
    registry.reserve(
      tenantRefKeyName(snakeCase(entity.name)),
      "unique constraint",
    );
    if (entity.identity_keys.length === 0) continue;
    registry.reserve(
      uniqueIndexName(snakeCase(entity.name), entity.identity_keys),
      "unique index",
    );
  }

  // -- index entities by tableId, sorted by code point ----------------------
  const fromByTableId = new Map<string, OntologyEntity>();
  for (const entity of fromCanonical.entities) {
    const tableId = snakeCase(entity.name);
    if (fromByTableId.has(tableId)) {
      fail(
        "DUPLICATE_NAME",
        `from.entities[${safeEcho(entity.name)}]`,
        `entity name "${safeEcho(entity.name)}" maps to table identifier "${tableId}", which collides with the entity "${safeEcho(fromByTableId.get(tableId)!.name)}" emitted earlier`,
      );
    }
    fromByTableId.set(tableId, entity);
  }
  const toByTableId = new Map<string, OntologyEntity>();
  for (const entity of toCanonical.entities) {
    const tableId = snakeCase(entity.name);
    if (toByTableId.has(tableId)) {
      fail(
        "DUPLICATE_NAME",
        `to.entities[${safeEcho(entity.name)}]`,
        `entity name "${safeEcho(entity.name)}" maps to table identifier "${tableId}", which collides with the entity "${safeEcho(toByTableId.get(tableId)!.name)}" emitted earlier`,
      );
    }
    toByTableId.set(tableId, entity);
  }
  const tableIds = [
    ...new Set([...fromByTableId.keys(), ...toByTableId.keys()]),
  ].sort(compareCodePoint);

  // -- reserve UNCHANGED links' generated names BEFORE the diff walk --------
  // Order-independence: an unchanged link's FK column and junction table
  // already exist in the live schema, so a NEW property claiming the same
  // column or a NEW entity claiming the same table name is refused here —
  // before any ADD COLUMN / CREATE TABLE statement is emitted.
  const usedColumns = reserveUnchangedLinkNames(
    registry,
    fromLinks,
    toLinks,
    toByTableId,
  );

  // -- diff walk -------------------------------------------------------------
  const statements: string[] = [];
  // Link drops, entity-table drops, and link adds are held apart so the
  // emitted SQL orders every link drop (incl. junction tables) BEFORE the
  // entity drops and BEFORE every link add: a link dropped and re-added
  // under a different name between the same entities regenerates the SAME
  // junction table name (or FK column), so the CREATE would collide with
  // the not-yet-dropped table if the add ran first.
  const linkDropStatements: string[] = [];
  const entityDropStatements: string[] = [];
  const linkAddStatements: string[] = [];
  // Entity creates and column additions are held apart too: a dropped
  // link's FK column (or junction table) must be gone before an ADD COLUMN
  // (or CREATE TABLE) reusing the same name runs — ADD COLUMN before
  // DROP COLUMN would fail on the live schema.
  const entityCreateStatements: string[] = [];
  const entityAlterStatements: string[] = [];
  const enumStatements: string[] = [];
  const changes: OntologyMigrationChange[] = [];
  const addedEntityTables: string[] = [];
  for (const tableId of tableIds) {
    const fromEntity = fromByTableId.get(tableId);
    const toEntity = toByTableId.get(tableId);
    if (fromEntity === undefined && toEntity !== undefined) {
      addedEntityTables.push(tableId);
      emitCreateTable(entityCreateStatements, changes, registry, toEntity);
    } else if (fromEntity !== undefined && toEntity === undefined) {
      emitDropTable(
        entityDropStatements,
        changes,
        allowDestructive,
        fromEntity,
      );
    } else if (fromEntity !== undefined && toEntity !== undefined) {
      diffEntityFields(
        entityAlterStatements,
        enumStatements,
        changes,
        registry,
        allowDestructive,
        tableId,
        fromEntity,
        toEntity,
      );
    }
  }

  // -- link diffs (added / dropped / changed) -------------------------------
  diffLinks(
    statements,
    linkDropStatements,
    linkAddStatements,
    changes,
    registry,
    usedColumns,
    allowDestructive,
    fromLinks,
    toLinks,
    fromByTableId,
    toByTableId,
  );
  // -- row-level policies of added entity and link tables -------------------
  // Compiled once and reused for both. These statements go only into the SQL
  // file: no `changes` entry is added, so the deploy plan is unaffected.
  const addedLinkTables = listLinkTables([...toLinks.values()]).filter(
    (table) => !fromLinks.has(table.linkName),
  );
  if (addedEntityTables.length > 0 || addedLinkTables.length > 0) {
    const rls = compilePostgresRlsPolicies(toNormalized, { isProxy });
    if (!rls.success) throw rls.error;
    for (const tableId of [...addedEntityTables].sort(compareCodePoint)) {
      entityCreateStatements.push(
        ...rowSecurityStatements(rls.value, tableId),
        ...policyStatements(rls.value, tableId),
      );
    }
    for (const { tableId } of addedLinkTables) {
      linkAddStatements.push(
        ...rowSecurityStatements(rls.value, tableId),
        ...policyStatements(rls.value, tableId),
      );
    }
  }
  // Final statement order: existing-enum operations (their pre-link-drop
  // position is unchanged), then link drops (junction tables and FK-column
  // drops — redundant FK-column drops on dropped holder tables already
  // skipped), then column additions on existing tables, then entity
  // creates, then the entity-table drops, then link adds.
  statements.push(
    ...enumStatements,
    ...linkDropStatements,
    ...entityAlterStatements,
    ...entityCreateStatements,
    ...entityDropStatements,
    ...linkAddStatements,
  );

  // -- deterministic file ----------------------------------------------------
  const content =
    changes.length === 0
      ? `${MIGRATION_HEADER}-- No schema changes.\n`
      : `${MIGRATION_HEADER}${statements.join("\n")}\n`;
  const file: EmittedFile = {
    path: "migrations/0001_ontology_diff.sql",
    content,
  };
  return { changes, files: [file] };
}

/**
 * Diff two VALIDATED ontology ASTs at the entity, field, link, and
 * existing-enum-value level and emit a deterministic PostgreSQL migration
 * file. Never throws: every refusal is a typed `err(OntologyCodecError)`.
 * Added links emit FK columns or junction tables; dropped links are refused
 * with `DESTRUCTIVE_CHANGE_REFUSED` unless explicitly authorised via
 * `options.allowDestructive`; changed links are refused with
 * `UNSUPPORTED_TYPE`. Added enum values emit `ALTER TYPE ... ADD VALUE`;
 * removed enum values are always refused with `UNSUPPORTED_TYPE`. Field type
 * changes and destructive entity/field removals are refused unless
 * authorised via `options.allowDestructive`.
 */
export function diffOntologyMigrations(
  fromDoc: Validated<OntologyDocument>,
  toDoc: Validated<OntologyDocument>,
  options: OntologyMigrationOptions,
): Result<OntologyMigrationPlan, OntologyCodecError> {
  try {
    return ok(buildPlan(fromDoc, toDoc, options));
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        `migration diff refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
      ),
    );
  }
}
