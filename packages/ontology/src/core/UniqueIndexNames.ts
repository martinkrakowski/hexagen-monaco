// packages/ontology/src/core/UniqueIndexNames.ts
//
// The one definition of the unique index, unique constraint and foreign key
// names the schema and migration outputs write, so that both give the same
// object the same name. In PostgreSQL an index (also the one behind a unique
// constraint) shares its namespace with the tables of its schema; a foreign
// key name only has to differ from the other constraints of its table.

/** PostgreSQL keeps at most 63 bytes of an identifier and cuts off the rest. */
const MAX_NAME_LENGTH = 63;

/** 64-bit FNV-1a as 16 hex digits. Not a security hash. */
function fnv1a64(value: string): string {
  let hash = BigInt("0xcbf29ce484222325");
  const prime = BigInt("0x100000001b3");
  for (let i = 0; i < value.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(value.charCodeAt(i))) * prime);
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * A name of at most 63 characters is the plain one. A longer one keeps its
 * start and takes a hash of the whole plain name. Identifiers are ASCII, so
 * characters are bytes.
 */
function boundedName(stem: string, suffix: string): string {
  const full = `${stem}${suffix}`;
  if (full.length <= MAX_NAME_LENGTH) return full;
  const tail = `_${fnv1a64(full)}${suffix}`;
  return `${full.slice(0, MAX_NAME_LENGTH - tail.length)}${tail}`;
}

/** The name of the unique index over `tenant_id` and `columns` of a table. */
export function uniqueIndexName(
  tableId: string,
  columns: readonly string[],
): string {
  return boundedName(`${tableId}_tenant_id_${columns.join("_")}`, "_key");
}

/** The name of the foreign key over `tenant_id` and `column` of a table. */
export function foreignKeyName(tableId: string, column: string): string {
  return boundedName(`${tableId}_tenant_id_${column}`, "_fk");
}

/**
 * The name of the unique constraint over `tenant_id` and `id` that every
 * entity table has, for foreign keys to reference.
 */
export function tenantKeyName(tableId: string): string {
  return uniqueIndexName(tableId, ["id"]);
}

/** Whether an entity's identity keys are the ones of its tenant key. */
export function isTenantKey(identityKeys: readonly string[]): boolean {
  return identityKeys.length === 1 && identityKeys[0] === "id";
}

/**
 * Identity keys in the order of their columns in a generated table: a declared
 * `id` comes before the other properties. Constraints list their columns in
 * table order, which is the order drizzle-kit reads them back in. The names
 * are still made from the keys as given.
 */
export function inColumnOrder(
  identityKeys: readonly string[],
): readonly string[] {
  return [...identityKeys].sort(
    (a, b) => Number(b === "id") - Number(a === "id"),
  );
}
