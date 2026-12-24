// packages/ontology/__tests__/TenantReferences.test.ts
//
// The tenant reference columns: what schema.ts and the migration write, which
// ontologies are refused, and that both outputs name the same objects.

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

function entity(
  name: string,
  properties: Record<string, OntologyProperty> = {},
) {
  return {
    name,
    bounded_context: "intake",
    sensitivity_group: "general",
    identity_keys: [],
    provenance: ["seed"],
    properties: { code: { type: "string" as const }, ...properties },
  };
}

function link(
  name: string,
  from: string,
  to: string,
  cardinality: OntologyCardinality = "many_to_one",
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
  allow: ({ link: string } | { entity: string })[] = [],
) => diffOntologyMigrations(from, to, { isProxy, allowDestructive: allow });

function migration(...args: Parameters<typeof diff>): string {
  const result = diff(...args);
  if (!result.success) throw result.error;
  return result.value.files[0]!.content;
}

/** The refusal of both outputs, which must agree. */
function refusals(document: Validated<OntologyDocument>) {
  return [emit(document), diff(doc([]), document)].map((result) =>
    result.success
      ? "accepted"
      : `${result.error.code}: ${result.error.message}`,
  );
}

// Every link kind, between entities with every allowed id type.
const ENTITIES = [
  entity("Alpha"),
  entity("Beta", { id: { type: "uuid" } }),
  entity("Gamma", { id: { type: "string" } }),
  entity("Delta", { id: { type: "boolean" } }),
];
const LINKS = [
  link("A", "Alpha", "Beta", "many_to_one"),
  link("B", "Beta", "Gamma", "one_to_one"),
  link("C", "Gamma", "Delta", "one_to_many"),
  link("D", "Delta", "Alpha", "many_to_many"),
  link("E", "Alpha", "Alpha", "many_to_many"),
  link("F", "Gamma", "Gamma", "many_to_one"),
];
const ALL = doc(ENTITIES, LINKS);

/** `name` of every constraint a text declares, sorted. */
const names = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].map((match) => match[1]!).sort();

describe("tenant reference columns", () => {
  const schema = file(ALL, "schema.ts");
  const sql = migration(doc([]), ALL);

  it("gives every entity tenant_ref under a unique constraint", () => {
    for (const table of ["alpha", "beta", "gamma", "delta"]) {
      expect(schema).toContain(
        `tenant_ref: text("tenant_ref").unique("${table}_tenant_ref_key").generatedAlwaysAs(sql\`tenant_id::text || ':' || id::text\`),`,
      );
      expect(sql).toContain(
        `ALTER TABLE "${table}" ADD CONSTRAINT "${table}_tenant_ref_key" UNIQUE ("tenant_ref");`,
      );
    }
    expect(schema).not.toContain('uniqueIndex("alpha_tenant_ref_key")');
  });

  it("declares each reference column before its link column", () => {
    const lines = schema.split("\n");
    const linkColumns = lines.filter((line) => line.includes(".references("));
    expect(linkColumns).toHaveLength(8);
    for (const line of linkColumns) {
      const column = /^ {2}(\w+):/.exec(line)![1]!;
      expect(lines[lines.indexOf(line) - 1], column).toBe(
        `  ${column}_ref: text("${column}_ref").generatedAlwaysAs(sql\`tenant_id::text || ':' || ${column}::text\`),`,
      );
    }
  });

  it("never writes NOT NULL on a reference column", () => {
    const declared = schema
      .split("\n")
      .filter((line) => line.includes("generatedAlwaysAs"));
    expect(declared).toHaveLength(12);
    for (const line of declared) expect(line).not.toContain("notNull");
    for (const line of sql.split("\n")) {
      if (line.includes("GENERATED ALWAYS")) {
        expect(line).not.toContain("NOT NULL");
      }
    }
  });

  it("writes the same constraints under the same names in both outputs", () => {
    const keys = names(schema, /foreignKey\(\{ name: "([^"]+)"/g);
    expect(keys).toHaveLength(8);
    expect(names(sql, /ADD CONSTRAINT "([^"]+)" FOREIGN KEY/g)).toEqual(keys);
    expect(names(sql, /ADD CONSTRAINT "([^"]+)" UNIQUE/g)).toEqual(
      names(schema, /\.unique\("([^"]+)"\)/g),
    );
    // The plain key keeps the name drizzle-kit gives it.
    expect(sql).toContain(
      'CONSTRAINT "alpha_beta_id_beta_id_fk" REFERENCES "beta"("id")',
    );
  });

  it("orders columns, unique constraints and foreign keys", () => {
    const at = (text: string) => {
      const index = sql.indexOf(text);
      expect(index, text).toBeGreaterThanOrEqual(0);
      return index;
    };
    const lastUnique = sql.lastIndexOf('UNIQUE ("tenant_ref")');
    expect(at("FOREIGN KEY")).toBeGreaterThan(lastUnique);
    expect(at('ADD COLUMN "beta_id_ref"')).toBeLessThan(
      at('ADD CONSTRAINT "alpha_beta_id_ref_fk"'),
    );
    // An added column can only be computed from a column that exists.
    expect(at('ADD COLUMN "beta_id" uuid')).toBeLessThan(
      at('ADD COLUMN "beta_id_ref"'),
    );
  });

  it("leaves the contracts without the reference columns", () => {
    expect(file(ALL, "contracts.ts")).not.toContain("_ref");
  });

  it.each(["number", "enum"] as const)("refuses a declared %s id", (type) => {
    const refused = doc([
      entity("Alpha", {
        id: { type, ...(type === "enum" ? { enum_values: ["a"] } : {}) },
      }),
    ]);
    for (const refusal of refusals(refused)) {
      expect(refusal).toBe(
        `UNSUPPORTED_TYPE: entity "Alpha" declares an id of type ${type}, which cannot be part of a tenant reference; use an id of type uuid, string or boolean, or declare no id to get a generated uuid`,
      );
    }
  });

  it("refuses a property called tenant_ref", () => {
    const refused = doc([entity("Alpha", { tenant_ref: { type: "string" } })]);
    for (const refusal of refusals(refused)) {
      expect(refusal).toMatch(/^DUPLICATE_NAME: .*reserved .*"tenant_ref"/);
    }
  });

  it.each(["many_to_one", "one_to_one", "one_to_many"] as const)(
    "refuses a property with the name of a %s link's reference column",
    (cardinality) => {
      const [holder, column] =
        cardinality === "one_to_many"
          ? ["Beta", "alpha_id_ref"]
          : ["Alpha", "beta_id_ref"];
      const entities = ["Alpha", "Beta"].map((name) =>
        entity(
          name,
          name === holder ? { [column]: { type: "string" as const } } : {},
        ),
      );
      const linked = doc(entities, [link("A", "Alpha", "Beta", cardinality)]);
      for (const refusal of refusals(linked)) {
        expect(refusal).toMatch(
          new RegExp(`^DUPLICATE_NAME: property "${column}" .*reserved`),
        );
      }
      // Also when the property arrives after the link.
      const bare = doc(
        ["Alpha", "Beta"].map((name) => entity(name)),
        [link("A", "Alpha", "Beta", cardinality)],
      );
      const later = diff(bare, linked);
      expect(later.success ? "accepted" : later.error.code).toBe(
        "DUPLICATE_NAME",
      );
    },
  );

  it("shortens a constraint name over 63 bytes without two names meeting", () => {
    // Table names of 46 bytes, the longest the policies allow.
    const long = ["a", "b"].map((end) => `Aa${"x".repeat(43)}${end}`);
    const document = doc(
      ["HolderRecord", ...long].map((name) => entity(name)),
      long.map((name, i) => link(`L${i}`, "HolderRecord", name)),
    );
    const keys = names(
      file(document, "schema.ts"),
      /foreignKey\(\{ name: "([^"]+)"/g,
    );
    // The reference key and the plain key of each link.
    expect(keys.map((name) => name.length)).toEqual([63, 63, 63, 63]);
    expect(new Set(keys).size).toBe(4);
    for (const name of keys) expect(name).toMatch(/_[0-9a-f]{16}_fk$/);
    expect(
      names(
        migration(doc([]), document),
        /CONSTRAINT "([^"]+)" (?:FOREIGN KEY|REFERENCES)/g,
      ),
    ).toEqual(keys);
  });

  it("renames an import or a parameter an entity's variable would hide", () => {
    const document = doc(
      ["Sql", "ForeignKey", "Table", "Other"].map((name) => entity(name)),
      [link("A", "Other", "Table"), link("B", "Table", "Table", "one_to_one")],
    );
    const schema = file(document, "schema.ts");
    expect(schema).toContain('import { sql as sql_ } from "drizzle-orm";');
    expect(schema).toContain("foreignKey as foreignKey_");
    expect(schema).toContain("generatedAlwaysAs(sql_`");
    expect(schema).toContain(
      'foreignKey_({ name: "other_table_id_ref_fk", columns: [self_.table_id_ref], foreignColumns: [table.tenant_ref] }),',
    );
    expect(schema).toContain(
      'foreignKey_({ name: "table_table_id_ref_fk", columns: [self_.table_id_ref], foreignColumns: [self_.tenant_ref] }),',
    );
    expect(file(ALL, "schema.ts")).toContain(
      'import { sql } from "drizzle-orm";',
    );
  });

  it("aliases an import that a link table's variable would hide", () => {
    const document = doc(
      [entity("Foreign"), entity("Key")],
      [link("A", "Foreign", "Key", "many_to_many")],
    );
    const schema = file(document, "schema.ts");
    expect(schema).toContain("export const foreignKey = pgTable(");
    expect(schema).toContain("foreignKey as foreignKey_");
    expect(schema).toContain("foreignKey_({ name: ");
  });

  // Each pair of foreign keys has one name, on two different tables.
  const SHARED_NAMES = [
    {
      name: "order_item_type_id_ref_fk",
      entities: ["Order", "ItemType", "OrderItem", "Type"],
      links: [link("A", "Order", "ItemType"), link("B", "OrderItem", "Type")],
    },
    {
      name: "order_item_item_id_ref_fk",
      entities: ["Order", "Item", "ItemItem"],
      links: [
        link("A", "Order", "Item", "many_to_many"),
        link("B", "Order", "ItemItem"),
      ],
    },
  ];

  it.each(SHARED_NAMES)(
    "accepts $name on two tables",
    ({ name, entities, links }) => {
      const nodes = entities.map((one) => entity(one));
      const document = doc(nodes, links);
      const written = [
        ...file(document, "schema.ts").matchAll(
          /foreignKey\(\{ name: "([^"]+)"/g,
        ),
        ...migration(doc([]), document).matchAll(
          /ADD CONSTRAINT "([^"]+)" FOREIGN KEY/g,
        ),
      ].filter((match) => match[1] === name);
      expect(written).toHaveLength(4);
      // Also when one of the two links exists already.
      for (const first of links) {
        expect(migration(doc(nodes, [first]), document)).toContain(
          `ADD CONSTRAINT "${name}" FOREIGN KEY`,
        );
      }
    },
  );

  // A table with the name of another table's tenant key.
  const TAKEN = [entity("Alpha"), entity("AlphaTenantRefKey")];

  it("claims the tenant key name in both outputs", () => {
    for (const refusal of refusals(doc(TAKEN))) {
      expect(refusal).toMatch(/^DUPLICATE_NAME: .*"alpha_tenant_ref_key"/);
    }
  });

  it("holds the tenant key name of a table that exists already", () => {
    const later = diff(doc([TAKEN[0]!]), doc(TAKEN));
    expect(later.success ? "accepted" : later.error.code).toBe(
      "DUPLICATE_NAME",
    );
  });

  it("removes a link's reference column before its link column", () => {
    const without = doc(ENTITIES, LINKS.slice(1));
    expect(migration(ALL, without, [{ link: "A" }])).toContain(
      'ALTER TABLE "alpha" DROP COLUMN "beta_id_ref";\nALTER TABLE "alpha" DROP COLUMN "beta_id";',
    );
  });

  it("removes the link columns first when both tables of a link are removed", () => {
    const linked = doc(
      [entity("Alpha"), entity("Zeta")],
      [link("A", "Zeta", "Alpha")],
    );
    // Tables are dropped by name: "alpha", which is pointed to, comes first.
    const sql = migration(linked, doc([]), [
      { link: "A" },
      { entity: "Alpha" },
      { entity: "Zeta" },
    ]);
    expect(sql.indexOf('DROP COLUMN "alpha_id_ref"')).toBeGreaterThanOrEqual(0);
    expect(sql.indexOf('DROP COLUMN "alpha_id";')).toBeLessThan(
      sql.indexOf('DROP TABLE "alpha";'),
    );
  });
});

describe("generated names at the 63-byte limit", () => {
  // Identifiers are ASCII, so a length in characters is one in bytes.
  const PLAIN = /foreignKey\(\{ name: "([^"]+)", columns: \[\w+\.(\w+_id)\]/g;
  const link = (length: number) => {
    const holder = `H${"x".repeat(length - 1)}`;
    const document = doc(
      [entity(holder), entity("Beta")],
      [{ ...LINKS[0]!, from: holder, to: "Beta" }],
    );
    const name = `${holder.toLowerCase()}_beta_id_beta_id_fk`;
    return {
      name,
      schema: file(document, "schema.ts"),
      sql: migration(doc([]), document),
    };
  };

  it.each([43, 44])("leaves a name that fits to drizzle-kit (%i)", (length) => {
    const { name, schema, sql } = link(length);
    expect(name).toHaveLength(length + 19);
    expect(schema).toContain(
      'beta_id: uuid("beta_id").notNull().references(() => beta.id),',
    );
    expect([...schema.matchAll(PLAIN)]).toEqual([]);
    expect(sql).toContain(`CONSTRAINT "${name}" REFERENCES "beta"("id")`);
  });

  it.each([45, 46])("names a longer one in both outputs (%i)", (length) => {
    const { name, schema, sql } = link(length);
    expect(name.length).toBeGreaterThan(63);
    const found = [...schema.matchAll(PLAIN)];
    expect(found).toHaveLength(1);
    const [, short, column] = found[0]!;
    expect(column).toBe("beta_id");
    expect(short).toHaveLength(63);
    expect(short).toMatch(/^hx+_[0-9a-f]{16}_fk$/);
    expect(schema).toContain('beta_id: uuid("beta_id").notNull(),');
    expect(schema).toContain("foreignColumns: [beta.id] }),");
    expect(sql).toContain(`CONSTRAINT "${short}" REFERENCES "beta"("id")`);
  });

  it("keeps two names with the same first 63 bytes apart", () => {
    const holder = `Holder${"x".repeat(34)}`;
    const targets = [
      "CustomerAddressRecordBilling",
      "CustomerAddressRecordShipping",
    ];
    const document = doc(
      [holder, ...targets].map((name) => entity(name)),
      targets.map((to, i) => ({
        ...LINKS[0]!,
        name: `L${i}`,
        from: holder,
        to,
      })),
    );
    const found = [...file(document, "schema.ts").matchAll(PLAIN)];
    const short = found.map((match) => match[1]!);
    expect(new Set(short).size).toBe(2);
    expect(new Set(short.map((name) => name.slice(0, 40))).size).toBe(1);
    const sql = migration(doc([]), document);
    for (const name of short) expect(sql).toContain(`CONSTRAINT "${name}"`);
  });

  it("names the long keys of link tables and of a link to the same table", () => {
    const from = `A${"a".repeat(19)}`;
    const to = `B${"b".repeat(17)}`;
    const document = doc(
      [entity(from), entity(to)],
      [
        { ...LINKS[3]!, from, to },
        { ...LINKS[4]!, from: to, to },
        { ...LINKS[5]!, from: to, to },
      ],
    );
    const schema = file(document, "schema.ts");
    const short = [...schema.matchAll(PLAIN)].map((match) => match[1]!);
    expect(short).toHaveLength(5);
    for (const name of short) expect(name).toHaveLength(63);
    expect(schema).not.toMatch(/\.references\(/);
    expect(schema).toContain("foreignColumns: [table.id]");
  });

  const enumName = (key: string) => {
    const document = doc([
      entity("Holder", { [key]: { type: "enum", enum_values: ["a"] } }),
    ]);
    return /pgEnum\("([^"]+)"/.exec(file(document, "schema.ts"))![1]!;
  };

  it.each([50, 51])("keeps an enum type name that fits (%i)", (length) => {
    const key = "k".repeat(length);
    expect(enumName(key)).toBe(`holder_${key}_enum`);
  });

  it("keeps the whole name for the TypeScript variable", () => {
    const key = "k".repeat(62);
    const document = doc([
      entity("Holder", { [key]: { type: "enum", enum_values: ["a"] } }),
    ]);
    expect(file(document, "schema.ts")).toContain(
      `export const holderK${key.slice(1)}Enum = pgEnum(`,
    );
  });

  it("shortens a longer enum type name, each to its own", () => {
    const names = ["k".repeat(52), `${"k".repeat(62)}a`, `${"k".repeat(62)}b`];
    const short = names.map(enumName);
    for (const name of short) {
      expect(name).toHaveLength(63);
      expect(name).toMatch(/^holder_k+_[0-9a-f]{16}_enum$/);
    }
    expect(new Set(short).size).toBe(3);
  });
});
