// packages/ontology/src/core/PostgresTargetEmitter.ts
//
// PostgreSQL target emitter: turns a VALIDATED ontology AST into a
// deterministic Drizzle `schema.ts` and a Zod `contracts.ts`. Like the
// boundary codec it NEVER throws — every refusal is a typed
// `Result<..., OntologyCodecError>` — and it is fail-closed at the trust
// boundary: the injected `isProxy` detector gates EVERY object BEFORE any
// reflection (descriptor reads, Array.isArray, own-key enumeration).
//
// Determinism: all output ordering is code-point sorted (entities/tables,
// properties, enum values, links, actions) via `compareCodePoint`, so two
// input documents that differ only in key/array order emit byte-identical
// files.

import {
  planPostgresRlsPolicies,
  renderPostgresRlsScript,
  type PostgresRlsTable,
} from "./PostgresRlsPolicies.js";
import { linkTableFor } from "./LinkTables.js";
import {
  renderDatabaseCheck,
  type ExpectedColumn,
  type ExpectedKey,
  type ExpectedTable,
} from "./DatabaseCheck.js";
import { uniqueIndexName } from "./UniqueIndexNames.js";
import {
  TENANT_REF_COLUMN,
  enumTypeName,
  isReferenceIdType,
  needsForeignKeyName,
  plainForeignKeyName,
  referenceColumnName,
  referenceExpression,
  referenceForeignKeyName,
  refusedIdTypeMessage,
  tenantRefKeyName,
} from "./TenantReferences.js";
import type { EmittedFile, TargetEmitterPort } from "./TargetEmitterPort.js";
import type {
  IsProxyDetector,
  OntologyCodecErrorCode,
  OntologyDocument,
  OntologyEntity,
  OntologyKineticAction,
  OntologyLink,
  OntologyProperty,
  OntologyPropertyType,
  Result,
  Validated,
} from "./OntologyAst.js";
import { OntologyCodecError, err, ok, validatedBrand } from "./OntologyAst.js";
import {
  MAX_ACTIONS,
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

/** Options for `createPostgresTargetEmitter` — `isProxy` is REQUIRED. */
export interface PostgresTargetEmitterOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); never optional. */
  readonly isProxy: IsProxyDetector;
}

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

// ---------------------------------------------------------------------------
// Hostile-input walk (fail closed, BEFORE any reflection)
// ---------------------------------------------------------------------------

interface WalkState {
  nodes: number;
}

/**
 * Recursively gate EVERY object/function below `doc` with the injected
 * `isProxy` detector BEFORE any reflection on it, refusing accessors,
 * prototype-polluting own keys, nested `null` nodes, and unbounded trees.
 * Throws `OntologyCodecError` (caught by `emit`, never escapes).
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
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `no proxy detector supplied; refusing an object at ${path}`,
    );
  }
  let refused: boolean;
  try {
    refused = isProxy(value) === true;
  } catch {
    refused = true; // a throwing detector is a refusal — fail closed
  }
  if (refused) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `refusing a Proxy at ${path}`,
    );
  }
  state.nodes += 1;
  if (state.nodes > MAX_SERIALIZE_NODES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `emitter traversal exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
    );
  }
  if (depth > MAX_SERIALIZE_DEPTH) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `emitter traversal exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH}) at ${path}`,
    );
  }
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(value);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while enumerating the own keys of ${path}`,
    );
  }
  for (const key of keys) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new OntologyCodecError(
        "PROTOTYPE_POLLUTION",
        path,
        `refusing prototype-polluting key "${safeEcho(key)}" at ${path}`,
      );
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading "${safeEcho(key)}" of ${path}`,
      );
    }
    if (!desc) continue;
    if ("get" in desc || "set" in desc) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `refusing accessor property "${safeEcho(key)}" at ${path} (getters are never invoked)`,
      );
    }
    const child = desc.value;
    if (child === null) {
      throw new OntologyCodecError(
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
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while reading "${safeEcho(key)}" of ${path}`,
    );
  }
  if (!desc) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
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
// Naming
// ---------------------------------------------------------------------------

/** snake_case for SQL identifiers: `UserProfile` and `user_profile` collide. */
function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/** PascalCase for TypeScript symbols: `stage_invoice_entry` -> StageInvoiceEntry. */
function pascalCase(name: string): string {
  const parts = name.split(/[^A-Za-z0-9]+/).filter((p) => p.length > 0);
  const joined = parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("");
  return joined.length > 0 ? joined : name;
}

/** camelCase for Drizzle variable names: `customer_project` -> customerProject. */
function camelCase(name: string): string {
  const pascal = pascalCase(name);
  return pascal[0].toLowerCase() + pascal.slice(1);
}

function fail(
  code: OntologyCodecErrorCode,
  path: string,
  message: string,
): never {
  throw new OntologyCodecError(code, path, message);
}

// ---------------------------------------------------------------------------
// Emission plan
// ---------------------------------------------------------------------------

interface EnumPlan {
  readonly propKey: string;
  readonly enumId: string;
  readonly tsName: string;
  readonly values: readonly string[];
}

interface ForeignKeyPlan {
  readonly columnName: string;
  readonly targetTableId: string;
  /** The unique index of a one-to-one link. */
  readonly indexName?: string;
}

interface JunctionPlan {
  readonly junctionId: string;
  readonly tsName: string;
  readonly fromColumn: string;
  readonly toColumn: string;
  readonly fromTableId: string;
  readonly toTableId: string;
  readonly indexName: string;
}

interface TablePlan {
  readonly tableId: string;
  readonly tsName: string;
  readonly entity: OntologyEntity;
  readonly enums: readonly EnumPlan[];
  readonly props: readonly (readonly [string, OntologyProperty])[];
  readonly uniqueIndexName: string | undefined;
  readonly foreignKeys: ForeignKeyPlan[];
  readonly junctions: JunctionPlan[];
}

/** Mutable name registries enforcing emitted-identifier uniqueness. */
class NameRegistry {
  private readonly sqlNames = new Map<string, string>();
  private readonly tsNames = new Map<string, string>();

  claimSql(id: string, path: string, kind: string): void {
    const previous = this.sqlNames.get(id);
    if (previous !== undefined) {
      fail(
        "DUPLICATE_NAME",
        path,
        `${kind} identifier "${id}" collides with the ${previous} emitted earlier`,
      );
    }
    this.sqlNames.set(id, kind);
  }

  claimTs(name: string, path: string, kind: string): void {
    const previous = this.tsNames.get(name);
    if (previous !== undefined) {
      fail(
        "DUPLICATE_NAME",
        path,
        `TypeScript identifier "${name}" collides with the ${previous} emitted earlier`,
      );
    }
    this.tsNames.set(name, kind);
  }
}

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

function buildTablePlan(
  entity: OntologyEntity,
  registry: NameRegistry,
): TablePlan {
  const path = `entities[${entity.name}]`;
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
  if (propEntries.length > MAX_FIELDS_PER_ENTITY) {
    fail(
      "BOUNDS_EXCEEDED",
      `${path}.properties`,
      `entity "${safeEcho(entity.name)}" has ${propEntries.length} properties, exceeding MAX_FIELDS_PER_ENTITY (${MAX_FIELDS_PER_ENTITY})`,
    );
  }
  for (const key of propEntries) {
    if (RESERVED_COLUMNS.has(key)) {
      fail(
        "DUPLICATE_NAME",
        `${path}.properties.${key}`,
        `property "${safeEcho(key)}" of entity "${safeEcho(entity.name)}" collides with the reserved system column "${key}"`,
      );
    }
    checkProperty(key, entity.properties[key], `${path}.properties.${key}`);
  }
  const idType = propEntries.includes("id")
    ? entity.properties["id"].type
    : undefined;
  if (idType !== undefined && !isReferenceIdType(idType)) {
    fail(
      "UNSUPPORTED_TYPE",
      `${path}.properties.id`,
      refusedIdTypeMessage(safeEcho(entity.name), idType),
    );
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
  registry.claimSql(tableId, `${path}.name`, "table");
  const tsName = camelCase(tableId);
  registry.claimTs(tsName, `${path}.name`, "table variable");
  registry.claimSql(
    tenantRefKeyName(tableId),
    `${path}.name`,
    "unique constraint",
  );

  const enums: EnumPlan[] = [];
  for (const key of propEntries) {
    const prop = entity.properties[key];
    if (prop.type !== "enum") continue;
    const enumId = enumTypeName(tableId, snakeCase(key));
    registry.claimSql(enumId, `${path}.properties.${key}`, "pgEnum");
    // The variable keeps the whole name.
    const tsEnumName = camelCase(`${tableId}_${snakeCase(key)}_enum`);
    registry.claimTs(
      tsEnumName,
      `${path}.properties.${key}`,
      "pgEnum variable",
    );
    enums.push({
      propKey: key,
      enumId,
      tsName: tsEnumName,
      values: [...(prop.enum_values as readonly string[])].sort(
        compareCodePoint,
      ),
    });
  }

  const indexName =
    entity.identity_keys.length > 0
      ? uniqueIndexName(tableId, entity.identity_keys)
      : undefined;
  if (indexName !== undefined) {
    registry.claimSql(indexName, `${path}.identity_keys`, "unique index");
  }

  return {
    tableId,
    tsName,
    entity,
    enums,
    props: propEntries.map((key) => [key, entity.properties[key]] as const),
    uniqueIndexName: indexName,
    foreignKeys: [],
    junctions: [],
  };
}

function planLinks(
  links: readonly OntologyLink[],
  plans: readonly TablePlan[],
  registry: NameRegistry,
): void {
  if (links.length > MAX_LINKS) {
    fail(
      "BOUNDS_EXCEEDED",
      "ontology.links",
      `document has ${links.length} links, exceeding MAX_LINKS (${MAX_LINKS})`,
    );
  }
  const byTableId = new Map<string, TablePlan>(
    plans.map((plan) => [plan.tableId, plan]),
  );
  const usedColumns = new Map<string, Set<string>>();
  for (const plan of plans) {
    usedColumns.set(
      plan.tableId,
      new Set<string>([
        "id",
        ...RESERVED_COLUMNS,
        ...plan.props.map(([key]) => key),
      ]),
    );
  }
  const sorted = [...links].sort((a, b) => compareCodePoint(a.name, b.name));
  for (const link of sorted) {
    const path = `links[${link.name}]`;
    const from = byTableId.get(snakeCase(link.from));
    const to = byTableId.get(snakeCase(link.to));
    if (!from || !to) {
      fail(
        "MALFORMED_ONTOLOGY",
        path,
        `link "${safeEcho(link.name)}" references an undeclared entity`,
      );
    }
    if (link.cardinality === "many_to_many") {
      const table = linkTableFor(link, from.tableId, to.tableId);
      const junctionId = table.tableId;
      registry.claimSql(junctionId, path, "junction table");
      const tsName = camelCase(junctionId);
      registry.claimTs(tsName, path, "junction table variable");
      const indexName = uniqueIndexName(junctionId, [
        table.fromColumn,
        table.toColumn,
      ]);
      registry.claimSql(indexName, path, "unique index");
      from.junctions.push({
        junctionId,
        tsName,
        fromColumn: table.fromColumn,
        toColumn: table.toColumn,
        fromTableId: from.tableId,
        toTableId: to.tableId,
        indexName,
      });
    } else if (link.cardinality === "one_to_many") {
      const columnName = `${from.tableId}_id`;
      claimFkColumn(usedColumns, to.tableId, columnName, path);
      to.foreignKeys.push({ columnName, targetTableId: from.tableId });
    } else if (
      link.cardinality === "many_to_one" ||
      link.cardinality === "one_to_one"
    ) {
      const columnName = `${to.tableId}_id`;
      claimFkColumn(usedColumns, from.tableId, columnName, path);
      const indexName =
        link.cardinality === "one_to_one"
          ? uniqueIndexName(from.tableId, [columnName])
          : undefined;
      if (indexName !== undefined) {
        registry.claimSql(indexName, path, "unique index");
      }
      from.foreignKeys.push({
        columnName,
        targetTableId: to.tableId,
        indexName,
      });
    } else {
      fail(
        "MALFORMED_ONTOLOGY",
        path,
        `link "${safeEcho(link.name)}" has unsupported cardinality "${safeEcho(link.cardinality)}"`,
      );
    }
  }
}

function claimFkColumn(
  used: Map<string, Set<string>>,
  tableId: string,
  columnName: string,
  path: string,
): void {
  const set = used.get(tableId);
  if (set === undefined) return;
  if (set.has(columnName)) {
    fail(
      "DUPLICATE_NAME",
      path,
      `generated foreign-key column "${columnName}" on table "${tableId}" collides with an existing column`,
    );
  }
  const reference = referenceColumnName(columnName);
  if (set.has(reference)) {
    fail(
      "DUPLICATE_NAME",
      path,
      `property "${reference}" on table "${tableId}" has the reserved name of the tenant reference column of the link column "${columnName}"`,
    );
  }
  set.add(columnName);
  set.add(reference);
}

// ---------------------------------------------------------------------------
// Rendering — schema.ts (Drizzle pg-core)
// ---------------------------------------------------------------------------

/**
 * The ONE escaping path for every ontology string value interpolated into a
 * generated TypeScript string literal. `JSON.stringify` escapes quotes,
 * backslashes, control characters, and line separators, so untrusted enum
 * values can never break out of or malformed the generated source.
 */
function tsStringLiteral(value: string): string {
  return JSON.stringify(value);
}

function columnExpression(
  prop: OntologyProperty,
  columnName: string,
  primaryKey: boolean,
  enumPlan?: EnumPlan,
): string {
  // A DECLARED `id` is the primary key whatever its type; every other
  // column is NOT NULL. String literals below are fixed column NAMES
  // (identifier-shaped), so no ontology value is interpolated here.
  const modifiers = primaryKey ? ".primaryKey()" : ".notNull()";
  switch (prop.type) {
    case "string":
      return `text("${columnName}")${modifiers}`;
    case "uuid":
      return `uuid("${columnName}")${modifiers}`;
    case "number":
      return `doublePrecision("${columnName}")${modifiers}`;
    case "boolean":
      return `boolean("${columnName}")${modifiers}`;
    case "enum":
      return `${enumPlan?.tsName}("${columnName}")${modifiers}`;
    default:
      return fail("UNSUPPORTED_TYPE", "ontology", "unsupported property type");
  }
}

function drizzleBaseType(prop: OntologyProperty): string {
  switch (prop.type) {
    case "string":
      return "text";
    case "uuid":
      return "uuid";
    case "number":
      return "doublePrecision";
    case "boolean":
      return "boolean";
    case "enum":
      return "pgEnum";
    default:
      return fail("UNSUPPORTED_TYPE", "ontology", "unsupported property type");
  }
}

/**
 * One generated reference column. It is never `.notNull()`: drizzle-kit
 * truncates a table with rows to add a NOT NULL column without a default. Its
 * value cannot be null while `tenant_id` and the id are NOT NULL.
 */
function referenceColumn(
  column: string,
  source: string,
  sqlTag: string,
  constraint = "",
): string {
  return `  ${column}: text("${column}")${constraint}.generatedAlwaysAs(${sqlTag}\`${referenceExpression(source)}\`),`;
}

function renderSchema(
  plans: readonly TablePlan[],
  rlsTables: readonly PostgresRlsTable[],
): string {
  const usedImports = new Set<string>(["pgTable", "text", "uuid"]);
  // An entity's table variable may have the name of an import, or of the
  // parameter of the table callback. camelCase never yields a `_`.
  const taken = new Set(
    plans.flatMap((plan) => [
      plan.tsName,
      ...plan.junctions.map((junction) => junction.tsName),
    ]),
  );
  const sqlTag = taken.has("sql") ? "sql_" : "sql";
  const foreignKeyName = taken.has("foreignKey") ? "foreignKey_" : "foreignKey";
  const self = taken.has("table") ? "self_" : "table";
  const policyName = taken.has("pgPolicy") ? "pgPolicy_" : "pgPolicy";
  // The policies of rls.sql, from the same plan. rls.sql is the source of the
  // whole policy; run it after every push.
  const policyLines = (tableId: string): string[] => {
    const table = rlsTables.find((planned) => planned.tableId === tableId);
    if (table === undefined) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "ontology",
        `table "${tableId}" has no planned row-level policies`,
      );
    }
    usedImports.add("pgPolicy");
    const condition = (text: string) =>
      `${sqlTag}.raw(${tsStringLiteral(text)})`;
    return table.policies.map((policy) => {
      const withCheck =
        policy.withCheck === undefined
          ? ""
          : `, withCheck: ${condition(policy.withCheck)}`;
      return `  ${policyName}(${tsStringLiteral(policy.name)}, { as: ${tsStringLiteral(policy.as)}, for: ${tsStringLiteral(policy.for)}, using: ${condition(policy.using)}${withCheck} }),`;
    });
  };
  const referenceKey = (
    tableId: string,
    column: string,
    target: TablePlan | undefined,
  ): string => {
    usedImports.add("foreignKey");
    const targetName = target?.tableId === tableId ? self : target?.tsName;
    return `  ${foreignKeyName}({ name: "${referenceForeignKeyName(tableId, column)}", columns: [${self}.${referenceColumnName(column)}], foreignColumns: [${targetName}.${TENANT_REF_COLUMN}] }),`;
  };
  // `.references()` cannot name a key, so one with a name too long to keep is
  // declared beside the reference keys.
  const linkColumn = (
    tableId: string,
    column: string,
    type: string,
    target: TablePlan | undefined,
  ): { line: string; keys: string[] } => {
    const to = target?.tableId ?? column.slice(0, -3);
    const variable = target?.tsName ?? to;
    const line = `  ${column}: ${type}.notNull()`;
    if (!needsForeignKeyName(tableId, column, to)) {
      return { line: `${line}.references(() => ${variable}.id),`, keys: [] };
    }
    usedImports.add("foreignKey");
    const name = plainForeignKeyName(tableId, column, to);
    const foreign = to === tableId ? self : variable;
    return {
      line: `${line},`,
      keys: [
        `  ${foreignKeyName}({ name: "${name}", columns: [${self}.${column}], foreignColumns: [${foreign}.id] }),`,
      ],
    };
  };
  const enumBlocks: string[] = [];
  const tableBlocks: string[] = [];

  for (const plan of plans) {
    for (const enumPlan of plan.enums) {
      usedImports.add("pgEnum");
      enumBlocks.push(
        `export const ${enumPlan.tsName} = pgEnum(${tsStringLiteral(enumPlan.enumId)}, [\n${enumPlan.values
          .map((v) => `  ${tsStringLiteral(v)},`)
          .join("\n")}\n]);`,
      );
    }
  }

  for (const plan of plans) {
    const lines: string[] = [];
    const declaredId = Object.prototype.hasOwnProperty.call(
      plan.entity.properties,
      "id",
    );
    // System columns: id, tenant_id (D8), provenance (D3).
    if (declaredId) {
      const idProp = plan.entity.properties["id"];
      const idEnumPlan = plan.enums.find((e) => e.propKey === "id");
      usedImports.add(drizzleBaseType(idProp));
      lines.push(`  id: ${columnExpression(idProp, "id", true, idEnumPlan)},`);
    } else {
      lines.push(`  id: uuid("id").defaultRandom().primaryKey(),`);
    }
    lines.push(`  tenant_id: uuid("tenant_id").notNull(),`);
    lines.push(`  source_system: text("source_system").notNull(),`);
    lines.push(`  source_record_id: text("source_record_id").notNull(),`);
    lines.push(`  source_location: text("source_location").notNull(),`);
    for (const [key, prop] of plan.props) {
      if (key === "id") continue; // already emitted as the primary key
      const enumPlan = plan.enums.find((e) => e.propKey === key);
      usedImports.add(drizzleBaseType(prop));
      lines.push(`  ${key}: ${columnExpression(prop, key, false, enumPlan)},`);
    }
    const keyLines: string[] = [];
    for (const fk of plan.foreignKeys) {
      const target = plans.find((p) => p.tableId === fk.targetTableId);
      // Before its link column: a generated drizzle-kit migration drops
      // columns in this order, and a column cannot go before its reference.
      const column = linkColumn(
        plan.tableId,
        fk.columnName,
        referencedIdColumn(target, fk.columnName, usedImports),
        target,
      );
      lines.push(
        referenceColumn(
          referenceColumnName(fk.columnName),
          fk.columnName,
          sqlTag,
        ),
        column.line,
      );
      keyLines.push(
        ...column.keys,
        referenceKey(plan.tableId, fk.columnName, target),
      );
    }
    lines.push(
      referenceColumn(
        TENANT_REF_COLUMN,
        "id",
        sqlTag,
        `.unique("${tenantRefKeyName(plan.tableId)}")`,
      ),
    );
    const uniqueLine = (name: string, columns: readonly string[]) =>
      `  uniqueIndex("${name}").on(${self}.tenant_id, ${columns
        .map((column) => `${self}.${column}`)
        .join(", ")}),`;
    const indexLines = [
      ...(plan.uniqueIndexName === undefined
        ? []
        : [uniqueLine(plan.uniqueIndexName, plan.entity.identity_keys)]),
      ...plan.foreignKeys.flatMap((fk) =>
        fk.indexName === undefined
          ? []
          : [uniqueLine(fk.indexName, [fk.columnName])],
      ),
    ];
    if (indexLines.length > 0) usedImports.add("uniqueIndex");
    const head = `export const ${plan.tsName} = pgTable("${plan.tableId}", {`;
    const body = lines.join("\n");
    const columnExtras = [...indexLines, ...keyLines];
    // No parameter where nothing reads it, for `noUnusedParameters`.
    const parameter = columnExtras.length > 0 ? self : "";
    const extras = [...columnExtras, ...policyLines(plan.tableId)];
    tableBlocks.push(
      `${head}\n${body}\n}, (${parameter}) => [\n${extras.join("\n")}\n]);`,
    );
  }

  // Junction tables for many_to_many links — also carry tenant + provenance.
  for (const plan of plans) {
    for (const junction of plan.junctions) {
      const fromTarget = plans.find((p) => p.tableId === junction.fromTableId);
      const toTarget = plans.find((p) => p.tableId === junction.toTableId);
      usedImports.add("uniqueIndex");
      const [from, to] = [
        { column: junction.fromColumn, target: fromTarget },
        { column: junction.toColumn, target: toTarget },
      ].map(({ column, target }) =>
        linkColumn(
          junction.junctionId,
          column,
          referencedIdColumn(target, column, usedImports),
          target,
        ),
      );
      tableBlocks.push(
        `export const ${junction.tsName} = pgTable("${junction.junctionId}", {\n` +
          `  tenant_id: uuid("tenant_id").notNull(),\n` +
          `  source_system: text("source_system").notNull(),\n` +
          `  source_record_id: text("source_record_id").notNull(),\n` +
          `  source_location: text("source_location").notNull(),\n` +
          `${referenceColumn(referenceColumnName(junction.fromColumn), junction.fromColumn, sqlTag)}\n` +
          `${from!.line}\n` +
          `${referenceColumn(referenceColumnName(junction.toColumn), junction.toColumn, sqlTag)}\n` +
          `${to!.line}\n` +
          `}, (${self}) => [\n` +
          `  uniqueIndex("${junction.indexName}").on(${self}.tenant_id, ${self}.${junction.fromColumn}, ${self}.${junction.toColumn}),\n` +
          [...from!.keys, ...to!.keys].map((key) => `${key}\n`).join("") +
          `${referenceKey(junction.junctionId, junction.fromColumn, fromTarget)}\n` +
          `${referenceKey(junction.junctionId, junction.toColumn, toTarget)}\n` +
          `${policyLines(junction.junctionId).join("\n")}\n` +
          `]);`,
      );
    }
  }

  const imports = [
    "boolean",
    "doublePrecision",
    "foreignKey",
    "pgEnum",
    "pgPolicy",
    "pgTable",
    "text",
    "uniqueIndex",
    "uuid",
  ]
    .filter((name) => usedImports.has(name))
    .map((name) => {
      const alias =
        name === "foreignKey"
          ? foreignKeyName
          : name === "pgPolicy"
            ? policyName
            : name;
      return alias === name ? name : `${name} as ${alias}`;
    });
  const sqlImport =
    plans.length === 0
      ? ""
      : `import { ${sqlTag === "sql" ? "sql" : `sql as ${sqlTag}`} } from "drizzle-orm";\n`;
  const header = `// GENERATED by @hexagen/ontology PostgresTargetEmitter — do not edit.\n${sqlImport}import { ${imports.join(", ")} } from "drizzle-orm/pg-core";`;
  return `${header}\n\n${[...enumBlocks, ...tableBlocks].join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// Rendering — verify.ts (what the database must hold)
// ---------------------------------------------------------------------------

/** The catalog's type name for the column of an id of this type. */
function idColumnType(plan: TablePlan | undefined): ExpectedColumn["type"] {
  const type = plan?.entity.properties["id"]?.type;
  return type === "string" ? "text" : type === "boolean" ? "boolean" : "uuid";
}

/** A reference column, its expression as PostgreSQL prints it back. */
function expectedReference(
  column: string,
  source: string,
  type: ExpectedColumn["type"],
): ExpectedColumn {
  // PostgreSQL drops the cast of a text value to text.
  const value = type === "text" ? source : `(${source})::text`;
  return {
    name: column,
    type: "text",
    expression: `(((tenant_id)::text || ':'::text) || ${value})`,
  };
}

/** The columns and both keys of one link column. */
function expectedLink(
  tableId: string,
  column: string,
  target: TablePlan,
): { columns: ExpectedColumn[]; keys: ExpectedKey[] } {
  const type = idColumnType(target);
  const reference = referenceColumnName(column);
  return {
    columns: [
      { name: column, type },
      expectedReference(reference, column, type),
    ],
    keys: [
      { column, target: target.tableId, references: "id" },
      {
        name: referenceForeignKeyName(tableId, column),
        column: reference,
        target: target.tableId,
        references: TENANT_REF_COLUMN,
      },
    ],
  };
}

/** The settings the policies read; the application sets them after the check. */
function settingsRead(rlsTables: readonly PostgresRlsTable[]): string[] {
  const read = rlsTables.flatMap((t) =>
    t.policies.flatMap((p) => p.reads ?? []),
  );
  return [...new Set(read)].sort(compareCodePoint);
}

/** What the database holds for every table of the schema, in its order. */
function expectedTables(
  plans: readonly TablePlan[],
  rlsTables: readonly PostgresRlsTable[],
): ExpectedTable[] {
  const table = (
    name: string,
    own: readonly ExpectedColumn[],
    links: readonly (readonly [string, string])[],
    tenantKey?: string,
    indexes?: ExpectedTable["indexes"],
  ): ExpectedTable => {
    const linked = links.map(([column, targetTableId]) =>
      expectedLink(
        name,
        column,
        plans.find((p) => p.tableId === targetTableId)!,
      ),
    );
    const planned = rlsTables.find((t) => t.tableId === name)!;
    return {
      name,
      columns: [
        { name: "tenant_id", type: "uuid" },
        ...own,
        ...linked.flatMap((link) => link.columns),
      ],
      tenantKey,
      keys: linked.flatMap((link) => link.keys),
      indexes: indexes?.length ? indexes : undefined,
      policies: planned.policies.map((policy) => ({
        name: policy.name,
        permissive: policy.as === "permissive",
        command: policy.for === "all" ? "*" : "r",
        using: policy.printed,
        check: policy.withCheck === undefined ? null : policy.printed,
      })),
    };
  };
  return [
    ...plans.map((plan) =>
      table(
        plan.tableId,
        [
          { name: "id", type: idColumnType(plan) },
          expectedReference(TENANT_REF_COLUMN, "id", idColumnType(plan)),
        ],
        plan.foreignKeys.map(
          (fk) => [fk.columnName, fk.targetTableId] as const,
        ),
        tenantRefKeyName(plan.tableId),
        plan.foreignKeys.flatMap((fk) =>
          fk.indexName === undefined
            ? []
            : [{ name: fk.indexName, columns: ["tenant_id", fk.columnName] }],
        ),
      ),
    ),
    ...plans.flatMap((plan) =>
      plan.junctions.map((junction) =>
        table(
          junction.junctionId,
          [],
          [
            [junction.fromColumn, junction.fromTableId],
            [junction.toColumn, junction.toTableId],
          ],
        ),
      ),
    ),
  ];
}

/**
 * The Drizzle column expression for a foreign-key (or junction) column,
 * ALWAYS matching the referenced table's declared `id` column type, so the
 * emitted foreign-key constraint is type-compatible.
 */
function referencedIdColumn(
  target: TablePlan | undefined,
  columnName: string,
  usedImports: Set<string>,
): string {
  switch (target?.entity.properties["id"]?.type ?? "uuid") {
    case "string":
      usedImports.add("text");
      return `text("${columnName}")`;
    case "uuid":
      usedImports.add("uuid");
      return `uuid("${columnName}")`;
    case "boolean":
      usedImports.add("boolean");
      return `boolean("${columnName}")`;
    default:
      return fail(
        "UNSUPPORTED_TYPE",
        "ontology",
        "unsupported referenced id type",
      );
  }
}

// ---------------------------------------------------------------------------
// Rendering — contracts.ts (Zod)
// ---------------------------------------------------------------------------

function zodExpression(
  prop: OntologyProperty,
  enumValues?: readonly string[],
): string {
  switch (prop.type) {
    case "string":
      return "z.string()";
    case "uuid":
      return "z.string().uuid()";
    case "number":
      return "z.number()";
    case "boolean":
      return "z.boolean()";
    case "enum":
      return `z.enum([${(enumValues ?? []).map((v) => tsStringLiteral(v)).join(", ")}])`;
    default:
      return fail("UNSUPPORTED_TYPE", "ontology", "unsupported property type");
  }
}

function renderContracts(
  plans: readonly TablePlan[],
  actions: readonly OntologyKineticAction[],
  registry: NameRegistry,
): string {
  if (actions.length > MAX_ACTIONS) {
    fail(
      "BOUNDS_EXCEEDED",
      "ontology.kinetic_actions",
      `document has ${actions.length} kinetic actions, exceeding MAX_ACTIONS (${MAX_ACTIONS})`,
    );
  }
  const blocks: string[] = [];
  const lines: string[] = [
    `// GENERATED by @hexagen/ontology PostgresTargetEmitter — do not edit.`,
    `import { z } from "zod";`,
  ];

  for (const plan of plans) {
    const schemaName = `${pascalCase(plan.entity.name)}Schema`;
    const createSchemaName = `${pascalCase(plan.entity.name)}CreateSchema`;
    const typeName = pascalCase(plan.entity.name);
    const createTypeName = `${pascalCase(plan.entity.name)}Create`;
    registry.claimTs(schemaName, `entities[${plan.entity.name}]`, "Zod schema");
    registry.claimTs(
      createSchemaName,
      `entities[${plan.entity.name}]`,
      "Zod create schema",
    );
    registry.claimTs(
      typeName,
      `entities[${plan.entity.name}]`,
      "Zod inferred type",
    );
    registry.claimTs(
      createTypeName,
      `entities[${plan.entity.name}]`,
      "Zod inferred create type",
    );

    const fields: string[] = [];
    const declaredId = Object.prototype.hasOwnProperty.call(
      plan.entity.properties,
      "id",
    );
    if (declaredId) {
      const idProp = plan.entity.properties["id"];
      const idEnumPlan = plan.enums.find((e) => e.propKey === "id");
      fields.push(`  id: ${zodExpression(idProp, idEnumPlan?.values)},`);
    } else {
      fields.push(`  id: z.string().uuid(),`);
    }
    fields.push(`  tenant_id: z.string(),`);
    fields.push(`  source_system: z.string(),`);
    fields.push(`  source_record_id: z.string(),`);
    fields.push(`  source_location: z.string(),`);
    for (const [key, prop] of plan.props) {
      if (key === "id") continue;
      const enumPlan = plan.enums.find((e) => e.propKey === key);
      fields.push(`  ${key}: ${zodExpression(prop, enumPlan?.values)},`);
    }
    blocks.push(
      `export const ${schemaName} = z.object({\n${fields.join("\n")}\n});`,
    );
    blocks.push(
      `export const ${createSchemaName} = ${schemaName}.omit({ id: true });`,
    );
    blocks.push(`export type ${typeName} = z.infer<typeof ${schemaName}>;`);
    blocks.push(
      `export type ${createTypeName} = z.infer<typeof ${createSchemaName}>;`,
    );
  }

  const sortedActions = [...actions].sort((a, b) =>
    compareCodePoint(a.name, b.name),
  );
  for (const action of sortedActions) {
    const path = `kinetic_actions[${action.name}]`;
    const schemaName = `${pascalCase(action.name)}PayloadSchema`;
    const typeName = `${pascalCase(action.name)}Payload`;
    registry.claimTs(schemaName, path, "Zod payload schema");
    registry.claimTs(typeName, path, "Zod inferred payload type");
    const payloadKeys = Object.keys(action.payload ?? {}).sort(
      compareCodePoint,
    );
    for (const key of payloadKeys) {
      checkProperty(key, action.payload[key], `${path}.payload.${key}`);
    }
    const fields = payloadKeys.map((key) => {
      const prop = action.payload[key];
      const enumValues =
        prop.type === "enum"
          ? [...(prop.enum_values ?? [])].sort(compareCodePoint)
          : undefined;
      return `  ${key}: ${zodExpression(prop, enumValues)},`;
    });
    blocks.push(
      `export const ${schemaName} = z.object({\n${fields.join("\n")}\n});`,
    );
    blocks.push(`export type ${typeName} = z.infer<typeof ${schemaName}>;`);
  }

  return `${lines.join("\n")}\n\n${blocks.join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// Emitter
// ---------------------------------------------------------------------------

/** PostgreSQL target emitter (fail-closed, byte-stable). */
export class PostgresTargetEmitter implements TargetEmitterPort {
  readonly targetId = "postgres";
  private readonly isProxy: IsProxyDetector;

  constructor(options: PostgresTargetEmitterOptions) {
    // Stored as-is; a missing/non-function detector is refused per-emit
    // (fail closed) rather than at construction time.
    this.isProxy = options?.isProxy as IsProxyDetector;
  }

  emit(doc: Validated<OntologyDocument>): Result<readonly EmittedFile[]> {
    try {
      return ok(this.build(doc));
    } catch (cause) {
      if (cause instanceof OntologyCodecError) return err(cause);
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "ontology",
          `emission refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
        ),
      );
    }
  }

  private build(doc: Validated<OntologyDocument>): readonly EmittedFile[] {
    // 1. Fail-closed Proxy gate over the WHOLE tree BEFORE any reflection.
    const state: WalkState = { nodes: 0 };
    assertNotHostile(doc, "ontology", this.isProxy, state, 0);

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
        "ontology",
        "the document lacks the validated AST brand (a raw OntologyDocument is refused)",
      );
    }

    // 3. Unwrap via the descriptor, then check the required AST structure
    //    through OWN property descriptors — an inherited getter is never
    //    invoked and an unexpected prototype is refused outright.
    const ast = ownValue(doc, "value", "ontology") as OntologyDocument;
    if (!ast || typeof ast !== "object" || !hasOwnAstStructure(ast)) {
      fail(
        "MALFORMED_ONTOLOGY",
        "ontology",
        "the validated AST is missing required structural fields (access, entities, links, kinetic_actions) or has an invalid schema_version",
      );
    }

    // 4. Canonical normalisation (throws OntologyCodecError on bounds /
    //    hostile shapes; caught by emit and returned as err).
    const normalized = normalizeOntologyAst(doc);

    // 5. Unwrap the normalised wrapper through its descriptor.
    const canonical = ownValue(
      normalized as unknown as object,
      "value",
      "ontology.normalized",
    ) as OntologyDocument;
    if (canonical.entities.length > MAX_ENTITIES) {
      fail(
        "BOUNDS_EXCEEDED",
        "ontology.entities",
        `document has ${canonical.entities.length} entities, exceeding MAX_ENTITIES (${MAX_ENTITIES})`,
      );
    }

    // 6. Row-level security script (fail closed on any refusal).
    const rlsResult = planPostgresRlsPolicies(normalized, {
      isProxy: this.isProxy,
    });
    if (!rlsResult.success) throw rlsResult.error;
    const rlsFile: EmittedFile = {
      path: "rls.sql",
      content: renderPostgresRlsScript(rlsResult.value),
    };

    // 7. Identifier planning with collision + type + bound checks.
    const registry = new NameRegistry();
    const plans = canonical.entities.map((entity) =>
      buildTablePlan(entity, registry),
    );
    plans.sort((a, b) => compareCodePoint(a.tableId, b.tableId));
    planLinks(canonical.links, plans, registry);

    // 8. Deterministic emission, sorted by path.
    const schemaFile: EmittedFile = {
      path: "schema.ts",
      content: renderSchema(plans, rlsResult.value),
    };
    const contractsFile: EmittedFile = {
      path: "contracts.ts",
      content: renderContracts(plans, canonical.kinetic_actions, registry),
    };
    const verifyFile: EmittedFile = {
      path: "verify.ts",
      content: renderDatabaseCheck(
        expectedTables(plans, rlsResult.value),
        settingsRead(rlsResult.value),
      ),
    };
    return [contractsFile, rlsFile, schemaFile, verifyFile].sort((a, b) =>
      compareCodePoint(a.path, b.path),
    );
  }
}

/** Factory: constructs the PostgreSQL target emitter (isProxy is required). */
export function createPostgresTargetEmitter(
  options: PostgresTargetEmitterOptions,
): TargetEmitterPort {
  return new PostgresTargetEmitter(options);
}
