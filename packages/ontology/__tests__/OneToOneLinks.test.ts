// packages/ontology/__tests__/OneToOneLinks.test.ts
//
// A one-to-one link is unique in the database: what schema.ts, the migration
// and verify.ts write for it, and which names are refused.

import { describe, expect, it } from "vitest";
import { types } from "node:util";
import {
  createPostgresTargetEmitter,
  diffOntologyMigrations,
  type OntologyCardinality,
  type OntologyDocument,
  type OntologyLink,
  type OntologyProperty,
  type Validated,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

const isProxy = types.isProxy;

function entity(name: string, keys: string[] = []) {
  return {
    name,
    bounded_context: "intake",
    sensitivity_group: "general",
    identity_keys: keys,
    provenance: ["seed"],
    properties: Object.fromEntries(
      ["code", ...keys].map((key): [string, OntologyProperty] => [
        key,
        { type: key === "id" ? "uuid" : "string" },
      ]),
    ),
  };
}

function link(
  name: string,
  from: string,
  to: string,
  cardinality: OntologyCardinality = "one_to_one",
): OntologyLink {
  return {
    name,
    from,
    to,
    cardinality,
    join: { from_field: "code", to_field: "code" },
  };
}

function doc(
  entities: ReturnType<typeof entity>[],
  links: OntologyLink[] = [],
): Validated<OntologyDocument> {
  return markValidated({
    schema_version: "1.0",
    access: { roles: { owner: ["general"] } },
    entities,
    links,
    kinetic_actions: [],
  });
}

const emit = (document: Validated<OntologyDocument>) =>
  createPostgresTargetEmitter({ isProxy }).emit(document);

function file(document: Validated<OntologyDocument>, path: string): string {
  const result = emit(document);
  if (!result.success) throw result.error;
  return result.value.find((f) => f.path === path)!.content;
}

const diff = (
  from: Validated<OntologyDocument>,
  to: Validated<OntologyDocument>,
  allow: { link: string }[] = [],
) => diffOntologyMigrations(from, to, { isProxy, allowDestructive: allow });

function migration(...args: Parameters<typeof diff>): string {
  const result = diff(...args);
  if (!result.success) throw result.error;
  return result.value.files[0]!.content;
}

const code = (result: ReturnType<typeof diff | typeof emit>) =>
  result.success ? "accepted" : result.error.code;

const schemaIndexes = (document: Validated<OntologyDocument>) =>
  file(document, "schema.ts").match(/^ {2}uniqueIndex\(.*$/gm) ?? [];
const migrationIndexes = (...args: Parameters<typeof diff>) =>
  migration(...args).match(/^CREATE UNIQUE INDEX .*$/gm) ?? [];

/** What verify.ts expects, as `table: name (columns)`. */
function checkedIndexes(document: Validated<OntologyDocument>): string[] {
  return file(document, "verify.ts")
    .split("\n")
    .filter((line) => line.startsWith('  {"name":'))
    .flatMap((line) => {
      const table = JSON.parse(line.slice(2, -1)) as {
        name: string;
        indexes?: { name: string; columns: string[] }[];
      };
      return (table.indexes ?? []).map(
        (i) => `${table.name}: ${i.name} (${i.columns.join(", ")})`,
      );
    });
}

const PAIR = [entity("Customer"), entity("Project")];
const ONE = link("FOR", "Project", "Customer");
const NAME = "project_tenant_id_customer_id_key";
const SCHEMA_LINE = `  uniqueIndex("${NAME}").on(table.tenant_id, table.customer_id),`;
const SQL_LINE = `CREATE UNIQUE INDEX "${NAME}" ON "project" ("tenant_id", "customer_id");`;

describe("a one-to-one link", () => {
  it("is one unique index, the same on both routes, and is checked", () => {
    const linked = doc(PAIR, [ONE]);
    expect(schemaIndexes(linked)).toEqual([SCHEMA_LINE]);
    expect(migrationIndexes(doc([]), linked)).toEqual([SQL_LINE]);
    expect(checkedIndexes(linked)).toEqual([
      `project: ${NAME} (tenant_id, customer_id)`,
    ]);
  });

  it("gets the index when it is added to an existing table", () => {
    const sql = migration(doc(PAIR), doc(PAIR, [ONE]));
    expect(sql).toContain("-- nullable: safe add on existing rows");
    expect(sql.match(/^CREATE UNIQUE INDEX .*$/gm)).toEqual([SQL_LINE]);
    expect(sql.indexOf('ADD COLUMN "customer_id"')).toBeLessThan(
      sql.indexOf(SQL_LINE),
    );
  });

  it.each(["many_to_one", "one_to_many"] as const)(
    "is what %s does not get",
    (cardinality) => {
      const other = doc(PAIR, [
        link("FOR", "Project", "Customer", cardinality),
      ]);
      expect(schemaIndexes(other)).toEqual([]);
      expect(migrationIndexes(doc([]), other)).toEqual([]);
      expect(checkedIndexes(other)).toEqual([]);
    },
  );

  it("adds only the index to what many_to_one writes", () => {
    const one = doc(PAIR, [ONE]);
    const many = doc(PAIR, [link("FOR", "Project", "Customer", "many_to_one")]);
    const without = (text: string, line: string) =>
      text.replace(`${line}\n`, "").replace(" uniqueIndex,", "");
    expect(without(file(one, "schema.ts"), SCHEMA_LINE)).toBe(
      file(many, "schema.ts").replace(" uniqueIndex,", ""),
    );
    expect(without(migration(doc(PAIR), one), SQL_LINE)).toBe(
      migration(doc(PAIR), many),
    );
  });

  it("is not on the link table of many_to_many", () => {
    const many = doc(PAIR, [
      link("FOR", "Project", "Customer", "many_to_many"),
    ]);
    expect(checkedIndexes(many)).toEqual([]);
    expect(schemaIndexes(many)).toHaveLength(1);
  });

  it("has an index for each link of a table, beside the identity index", () => {
    const linked = doc(
      [entity("Customer"), entity("Site"), entity("Project", ["code"])],
      [ONE, link("AT", "Project", "Site")],
    );
    const names = [
      "project_tenant_id_code_key",
      "project_tenant_id_site_id_key",
      NAME,
    ];
    expect(schemaIndexes(linked).map((line) => line.split('"')[1])).toEqual(
      names,
    );
    expect(
      migrationIndexes(doc([]), linked).map((line) => line.split('"')[1]),
    ).toEqual(names);
    expect(checkedIndexes(linked)).toHaveLength(2);
  });

  it("has an index when an entity links to itself", () => {
    const self = doc([entity("Node")], [link("NEXT", "Node", "Node")]);
    const name = "node_tenant_id_node_id_key";
    expect(schemaIndexes(self)).toEqual([
      `  uniqueIndex("${name}").on(table.tenant_id, table.node_id),`,
    ]);
    expect(migrationIndexes(doc([entity("Node")]), self)).toEqual([
      `CREATE UNIQUE INDEX "${name}" ON "node" ("tenant_id", "node_id");`,
    ]);
  });

  it("shortens a name over 63 bytes the same way everywhere", () => {
    const long = doc(
      [entity("PurchaseAgreementRenewal"), entity("DeliveryScheduleRevision")],
      [link("COVERS", "PurchaseAgreementRenewal", "DeliveryScheduleRevision")],
    );
    const name = schemaIndexes(long)[0]!.split('"')[1]!;
    expect(name).toHaveLength(63);
    expect(name).toMatch(/_[0-9a-f]{16}_key$/);
    expect(migrationIndexes(doc([]), long)[0]).toContain(`"${name}"`);
    expect(checkedIndexes(long)[0]).toContain(name);
  });

  it("is not added or dropped by a migration that keeps it or drops it", () => {
    const linked = doc(PAIR, [ONE]);
    expect(migrationIndexes(linked, linked)).toEqual([]);
    expect(migrationIndexes(linked, doc(PAIR), [{ link: "FOR" }])).toEqual([]);
  });

  it("still cannot come from a change of cardinality", () => {
    const many = doc(PAIR, [link("FOR", "Project", "Customer", "many_to_one")]);
    expect(code(diff(many, doc(PAIR, [ONE])))).toBe("UNSUPPORTED_TYPE");
  });
});

describe("the name of a one-to-one index", () => {
  // `a` with identity keys `b` and `id` has the index `a_tenant_id_b_id_key`.
  const keyed = [entity("a", ["b", "id"]), entity("b")];
  const toB = link("TO", "a", "b");

  it("is refused when the identity index has it", () => {
    const clash = doc(keyed, [toB]);
    expect(code(emit(clash))).toBe("DUPLICATE_NAME");
    expect(code(diff(doc([]), clash))).toBe("DUPLICATE_NAME");
    expect(code(diff(doc(keyed), clash))).toBe("DUPLICATE_NAME");
  });

  it.each(["many_to_one", "one_to_many"] as const)(
    "is not held by an unchanged %s link",
    (cardinality) => {
      // Its name would be the identity index's, but the link has no index.
      const [from, to] = cardinality === "many_to_one" ? "ab" : "ba";
      const kept = doc(keyed, [link("TO", from!, to!, cardinality)]);
      expect(code(emit(kept))).toBe("accepted");
      expect(code(diff(kept, kept))).toBe("accepted");
    },
  );

  it("cannot be taken by identity keys over the same columns", () => {
    // They would need a property with the name of the link column.
    const same = doc([entity("a", ["b_id"]), entity("b")], [toB]);
    expect(code(emit(same))).toBe("DUPLICATE_NAME");
    expect(code(diff(doc([]), same))).toBe("DUPLICATE_NAME");
  });

  it.each([
    ["a new link", PAIR],
    ["an unchanged link", undefined],
  ])("is refused for a new table beside %s", (_case, before) => {
    const taken = doc([...PAIR, entity(NAME)], [ONE]);
    expect(code(emit(taken))).toBe("DUPLICATE_NAME");
    expect(code(diff(doc(before ?? PAIR, before ? [] : [ONE]), taken))).toBe(
      "DUPLICATE_NAME",
    );
  });
});
