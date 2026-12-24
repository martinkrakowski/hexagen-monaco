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

/** PostgreSQL keeps at most 63 bytes of an identifier. */
const MAX_NAME_LENGTH = 63;

/**
 * The name drizzle-kit gives the foreign key on a link column itself, or
 * undefined when PostgreSQL would cut it: two cut names of one table can meet.
 */
export function plainForeignKeyName(
  tableId: string,
  column: string,
  targetTableId: string,
): string | undefined {
  const name = `${tableId}_${column}_${targetTableId}_id_fk`;
  return name.length <= MAX_NAME_LENGTH ? name : undefined;
}

export function referenceForeignKeyName(
  tableId: string,
  column: string,
): string {
  return shortenName(`${tableId}_${column}_ref_fk`, "_fk");
}
