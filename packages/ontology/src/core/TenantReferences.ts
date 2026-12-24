// packages/ontology/src/core/TenantReferences.ts
//
// The one definition of the tenant reference columns, so that the schema and
// migration outputs write the same columns, expressions and names. Every entity
// table has `tenant_ref` (tenant and id in one value) under a unique
// constraint. Every link column has a `<column>_ref` built the same way, with a
// foreign key to it.

import type { OntologyPropertyType } from "./OntologyAst.js";
import { shortenName } from "./UniqueIndexNames.js";

export const TENANT_REF_COLUMN = "tenant_ref";

/**
 * The id types whose text is the same for every session: PostgreSQL computes
 * a stored expression once. The text of a number depends on a session setting,
 * and that of an enum value cannot be used in a stored expression.
 */
const REFERENCE_ID_TYPES: ReadonlySet<OntologyPropertyType> = new Set([
  "uuid",
  "string",
  "boolean",
]);

export function isReferenceIdType(type: OntologyPropertyType): boolean {
  return REFERENCE_ID_TYPES.has(type);
}

export function refusedIdTypeMessage(entityName: string, type: string): string {
  return `entity "${entityName}" declares an id of type ${type}, which cannot be part of a tenant reference; use an id of type uuid, string or boolean, or declare no id to get a generated uuid`;
}

/** The reference column of one link column. */
export function referenceColumnName(column: string): string {
  return `${column}_ref`;
}

/** What a reference column holds, for `id` or for a link column. */
export function referenceExpression(column: string): string {
  return `tenant_id::text || ':' || ${column}::text`;
}

export function tenantRefKeyName(tableId: string): string {
  return shortenName(`${tableId}_${TENANT_REF_COLUMN}_key`, "_key");
}

/** The name drizzle-kit gives the foreign key on a link column itself. */
function drizzleForeignKeyName(
  tableId: string,
  column: string,
  targetTableId: string,
): string {
  return `${tableId}_${column}_${targetTableId}_id_fk`;
}

/**
 * The name of the plain foreign key of a link column: the one drizzle-kit gives
 * it, shortened when PostgreSQL would cut it. drizzle-kit compares whole names,
 * so a cut one would be replaced on every push.
 */
export function plainForeignKeyName(
  tableId: string,
  column: string,
  targetTableId: string,
): string {
  const name = drizzleForeignKeyName(tableId, column, targetTableId);
  return shortenName(name, "_fk");
}

/** Whether `schema.ts` has to name the key: drizzle-kit's own name is too long. */
export function needsForeignKeyName(
  tableId: string,
  column: string,
  targetTableId: string,
): boolean {
  const name = drizzleForeignKeyName(tableId, column, targetTableId);
  return plainForeignKeyName(tableId, column, targetTableId) !== name;
}

/** The name of the enum type of one property. */
export function enumTypeName(tableId: string, field: string): string {
  return shortenName(`${tableId}_${field}_enum`, "_enum");
}

export function referenceForeignKeyName(
  tableId: string,
  column: string,
): string {
  return shortenName(`${tableId}_${column}_ref_fk`, "_fk");
}
