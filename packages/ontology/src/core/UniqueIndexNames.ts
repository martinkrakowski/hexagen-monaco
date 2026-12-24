// packages/ontology/src/core/UniqueIndexNames.ts
//
// The one definition of the unique index names the schema and migration
// outputs write, so that both give the same object the same name. In
// PostgreSQL an index shares its namespace with the tables of its schema.

/** PostgreSQL keeps at most 63 bytes of an identifier and cuts off the rest. */
const MAX_NAME_LENGTH = 63;

const SUFFIX = "_key";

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
 * The name of the unique index over `tenant_id` and `columns` of a table.
 * A name of at most 63 characters is the plain one. A longer one keeps its
 * start and takes a hash of the whole plain name. Identifiers are ASCII, so
 * characters are bytes.
 */
export function uniqueIndexName(
  tableId: string,
  columns: readonly string[],
): string {
  const full = `${tableId}_tenant_id_${columns.join("_")}${SUFFIX}`;
  if (full.length <= MAX_NAME_LENGTH) return full;
  const tail = `_${fnv1a64(full)}${SUFFIX}`;
  return `${full.slice(0, MAX_NAME_LENGTH - tail.length)}${tail}`;
}
