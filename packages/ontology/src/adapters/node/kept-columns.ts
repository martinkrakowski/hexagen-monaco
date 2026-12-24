// packages/ontology/src/adapters/node/kept-columns.ts
//
// The migration diff compares links by name and properties apart from links, so
// it drops and adds where a database updated by `ontology push` keeps the
// column. This finds those pairs.

import type { OntologyDocument } from "../../core/OntologyAst.js";
import type {
  OntologyLinkColumns,
  OntologyMigrationChange,
} from "../../core/OntologyMigration.js";

export type OntologyKeptColumns =
  /**
   * A link under a new name, with the same table, columns and targets. Its
   * cardinality, and so its unique index, can differ.
   */
  | {
      readonly kind: "renamed_link";
      readonly from: OntologyLinkColumns;
      readonly to: OntologyLinkColumns;
    }
  /**
   * A property and a link that use one column of one type. `push` keeps that
   * column and its values. Where a link becomes a property, the link's
   * generated `_ref` column does go.
   */
  | {
      readonly kind: "property_to_link" | "link_to_property";
      readonly column: string;
      readonly link: OntologyLinkColumns;
    };

type Link = OntologyLinkColumns & { readonly kind: "added" | "removed" };

// A column is named after its target, so equal columns point to equal targets.
const sameColumns = (a: Link, b: Link): boolean =>
  a.tableId === b.tableId && a.columns.join() === b.columns.join();

/** The type of the column that a link to `entity` of `doc` has. */
const idTypeOf = (doc: OntologyDocument, entity: string): string =>
  doc.entities.find((e) => e.name === entity)?.properties["id"]?.type ?? "uuid";

export function findKeptColumns(
  before: OntologyDocument,
  after: OntologyDocument,
  changes: readonly OntologyMigrationChange[],
  links: readonly Link[],
): {
  kept: OntologyKeptColumns[];
  /** The changes that the kept entries stand for. */
  covered: ReadonlySet<OntologyMigrationChange>;
} {
  const kept: OntologyKeptColumns[] = [];
  const covered = new Set<OntologyMigrationChange>();
  const changeOf = (link: Link) =>
    changes.find(
      (c) =>
        c.entity === link.link &&
        c.kind === (link.kind === "added" ? "add_link" : "drop_link"),
    )!;
  const added = links.filter((link) => link.kind === "added");

  for (const from of links.filter((link) => link.kind === "removed")) {
    const to = added.find((link) => sameColumns(from, link));
    if (to === undefined) continue;
    kept.push({ kind: "renamed_link", from, to });
    covered.add(changeOf(from)).add(changeOf(to));
  }

  for (const link of links) {
    // A renamed link never matches here, and nor does a junction table: a
    // property on its column or table would have collided with it.
    const column = link.columns[0]!;
    const toLink = link.kind === "added";
    const field = changes.find(
      (c) =>
        c.kind === (toLink ? "drop_field" : "add_field") &&
        c.tableId === link.tableId &&
        c.field === column,
    );
    if (field === undefined) continue;
    const propertyDoc = toLink ? before : after;
    const type = propertyDoc.entities.find((e) => e.name === field.entity)!
      .properties[column]!.type;
    if (type !== idTypeOf(toLink ? after : before, link.targets[0]!)) continue;
    kept.push({
      kind: toLink ? "property_to_link" : "link_to_property",
      column,
      link,
    });
    covered.add(field).add(changeOf(link));
  }
  return { kept, covered };
}
