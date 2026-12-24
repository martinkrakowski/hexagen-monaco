// packages/ontology/src/core/LinkTables.ts
//
// The one definition of the link tables generated for many-to-many links, so
// that the schema, row-level policy, change-plan and migration outputs name
// the same tables.

import type { OntologyLink } from "./OntologyAst.js";
import { compareCodePoint } from "./OntologyCodec.js";

export interface LinkTable {
  readonly linkName: string;
  readonly tableId: string;
  readonly fromTableId: string;
  readonly toTableId: string;
  readonly fromColumn: string;
  readonly toColumn: string;
}

/** snake_case for SQL identifiers (mirrors the table emitter). */
function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/** The link table of one many-to-many link between two entity tables. */
export function linkTableFor(
  link: OntologyLink,
  fromTableId: string,
  toTableId: string,
): LinkTable {
  const selfLinked = fromTableId === toTableId;
  return {
    linkName: link.name,
    tableId: selfLinked
      ? `${fromTableId}_${toTableId}_${snakeCase(link.name)}`
      : `${fromTableId}_${toTableId}`,
    fromTableId,
    toTableId,
    fromColumn: selfLinked ? `${fromTableId}_left_id` : `${fromTableId}_id`,
    toColumn: selfLinked ? `${toTableId}_right_id` : `${toTableId}_id`,
  };
}

/** Every link table of a document's links, code-point sorted by link name. */
export function listLinkTables(links: readonly OntologyLink[]): LinkTable[] {
  return links
    .filter((link) => link.cardinality === "many_to_many")
    .sort((a, b) => compareCodePoint(a.name, b.name))
    .map((link) =>
      linkTableFor(link, snakeCase(link.from), snakeCase(link.to)),
    );
}

/**
 * The statements of `compilePostgresRlsPolicies` that switch row-level
 * security on for one table (one statement per line, as it emits them).
 */
export function rowSecurityStatements(sql: string, tableId: string): string[] {
  const prefix = `ALTER TABLE "${tableId}" `;
  return sql.split("\n").filter((line) => line.startsWith(prefix));
}

/** The `CREATE POLICY` statements of `compilePostgresRlsPolicies` for one table. */
export function policyStatements(sql: string, tableId: string): string[] {
  return sql
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("CREATE POLICY ") && line.includes(` ON "${tableId}" `),
    );
}
