// packages/ontology/src/core/OntologyMigration.ts
//
// HXO9: ontology schema-version diff and PostgreSQL migration emission
// (entities and fields). Pure, environment-agnostic core code: ZERO `node:*`,
// filesystem, or network imports. Like every core module, it NEVER throws —
// every refusal is a typed `Result<..., OntologyCodecError>` and every
// destructive change must be explicitly authorised via `allowDestructive`.
//
// Out of scope (refused with UNSUPPORTED_TYPE, even when `allowDestructive`
// is passed): link diffs, field type changes, and existing-enum value diffs.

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
  OntologyCodecError,
  OntologyCodecErrorCode,
  OntologyDocument,
  OntologyEntity,
  OntologyProperty,
  OntologyPropertyType,
  Result,
  Validated,
  err,
  ok,
  validatedBrand,
} from "./OntologyAst.js";
import type { EmittedFile } from "./TargetEmitterPort.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * One explicit authorisation for a destructive migration step. With `field`
 * omitted the entity `entity` may be dropped; with `field` present exactly
 * that field may be dropped from `entity`.
 */
export interface DestructiveAllowance {
  readonly entity: string;
  readonly field?: string;
}

export interface OntologyMigrationOptions {
  readonly isProxy: IsProxyDetector;
  readonly allowDestructive?: readonly DestructiveAllowance[];
}

export type OntologyMigrationChangeKind =
  | "add_entity"
  | "drop_entity"
  | "add_field"
  | "drop_field";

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
      "allowDestructive must be a dense array of { entity, field? } records",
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
      if (key !== "entity" && key !== "field") {
        fail(
          "MALFORMED_ONTOLOGY",
          entryPath,
          `allowDestructive entry carries an unexpected key "${safeEcho(key)}"`,
        );
      }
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
// Canonical comparison for out-of-scope sections (links)
// ---------------------------------------------------------------------------

/** Deterministic JSON: object keys sorted by code point, arrays in order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort(compareCodePoint)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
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
  if (entity.identity_keys.length > 0) {
    lines.push(
      `  UNIQUE ("tenant_id", ${entity.identity_keys
        .map((key) => `"${key}"`)
        .join(", ")})`,
    );
  }
  statements.push(`CREATE TABLE "${tableId}" (\n${lines.join(",\n")}\n);`);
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
      const fromValues = [...(fromProp.enum_values ?? [])].sort(
        compareCodePoint,
      );
      const toValues = [...(toProp.enum_values ?? [])].sort(compareCodePoint);
      const differs =
        fromValues.length !== toValues.length ||
        fromValues.some((value, i) => value !== toValues[i]);
      if (differs) {
        fail(
          "UNSUPPORTED_TYPE",
          propPath,
          `enum values of field "${safeEcho(key)}" of entity "${safeEcho(toEntity.name)}" changed; existing-enum value migrations are deferred`,
        );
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

  // -- out of scope: link diffs --------------------------------------------
  const fromLinks = canonicalJson(fromCanonical.links);
  const toLinks = canonicalJson(toCanonical.links);
  if (fromLinks !== toLinks) {
    fail(
      "UNSUPPORTED_TYPE",
      "links",
      "link migrations are not supported in this lane",
    );
  }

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

  // -- diff walk -------------------------------------------------------------
  const statements: string[] = [];
  const changes: OntologyMigrationChange[] = [];
  for (const tableId of tableIds) {
    const fromEntity = fromByTableId.get(tableId);
    const toEntity = toByTableId.get(tableId);
    if (fromEntity === undefined && toEntity !== undefined) {
      emitCreateTable(statements, changes, registry, toEntity);
    } else if (fromEntity !== undefined && toEntity === undefined) {
      emitDropTable(statements, changes, allowDestructive, fromEntity);
    } else if (fromEntity !== undefined && toEntity !== undefined) {
      diffEntityFields(
        statements,
        changes,
        registry,
        allowDestructive,
        tableId,
        fromEntity,
        toEntity,
      );
    }
  }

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
 * Diff two VALIDATED ontology ASTs at the entity and field level and emit a
 * deterministic PostgreSQL migration file. Never throws: every refusal is a
 * typed `err(OntologyCodecError)`. Link diffs, field type changes, and
 * existing-enum value diffs are out of scope and refused with
 * `UNSUPPORTED_TYPE`; destructive entity/field removals are refused with
 * `DESTRUCTIVE_CHANGE_REFUSED` unless explicitly authorised via
 * `options.allowDestructive`.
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
