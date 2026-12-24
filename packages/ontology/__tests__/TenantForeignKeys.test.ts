// packages/ontology/__tests__/TenantForeignKeys.test.ts
//
// Every entity table has a unique constraint over (tenant_id, id), and every
// generated foreign key references it together with the tenant.

import { createHash } from "node:crypto";
import { types } from "node:util";
import { describe, expect, it } from "vitest";
import {
  createPostgresTargetEmitter,
  diffOntologyMigrations,
  planOntologyChange,
  planOntologyDeploy,
  type OntologyCardinality,
  type OntologyDocument,
  type OntologyLink,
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
      ["code", ...keys].map((key) => [key, { type: "string" as const }]),
    ),
  };
}

function link(
  name: string,
  from: string,
  to: string,
  cardinality: OntologyCardinality,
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

function schemaOf(document: Validated<OntologyDocument>): string {
  const result = emit(document);
  if (!result.success) throw result.error;
  return result.value.find((file) => file.path === "schema.ts")!.content;
}

const diff = (
  from: Validated<OntologyDocument>,
  to: Validated<OntologyDocument>,
) => diffOntologyMigrations(from, to, { isProxy });

function sqlOf(
  from: Validated<OntologyDocument>,
  to: Validated<OntologyDocument>,
): string {
  const result = diff(from, to);
  if (!result.success) throw result.error;
  return result.value.files[0]!.content;
}

/** `name table(column) -> target` of every foreign key in `schema.ts`. */
function emittedKeys(schema: string): string[] {
  return schema
    .split("export const ")
    .flatMap((block) => {
      const table = /pgTable\("([^"]+)"/.exec(block)?.[1];
      return [
        ...block.matchAll(
          /name: "([^"]+)",\n {4}columns: \[(\w+)\.tenant_id, \2\.(\w+)\],\n {4}foreignColumns: \[(\w+)\.tenant_id, \4\.id\]/g,
        ),
      ].map(
        ([, name, param, column, target]) =>
          `${name} ${table}(${column}) -> ${target === param ? table : target}`,
      );
    })
    .sort();
}

/** The same list read from migration SQL. */
function migratedKeys(sql: string): string[] {
  const keys: string[] = [];
  let table = "";
  for (const line of sql.split("\n")) {
    table = /^(?:CREATE|ALTER) TABLE "([^"]+)"/.exec(line)?.[1] ?? table;
    const match =
      /CONSTRAINT "([^"]+)" FOREIGN KEY \("tenant_id", "([^"]+)"\) REFERENCES "([^"]+)"\("tenant_id", "id"\)/g;
    for (const [, name, column, target] of line.matchAll(match)) {
      keys.push(`${name} ${table}(${column}) -> ${target}`);
    }
  }
  return keys.sort();
}

const tenantKey = (table: string, name = `${table}_tenant_id_id_key`) =>
  `CONSTRAINT "${name}" UNIQUE ("tenant_id", "id")`;

const ENTITIES = [entity("a"), entity("b"), entity("c", ["code"])];
const EVERY_KIND = [
  link("ONE", "a", "b", "one_to_one"),
  link("MANY_ONE", "a", "c", "many_to_one"),
  link("ONE_MANY", "c", "b", "one_to_many"),
  link("MANY", "a", "b", "many_to_many"),
  link("BACK", "b", "a", "many_to_one"),
  link("SELF_ONE", "a", "a", "one_to_one"),
  link("SELF_MANY", "c", "c", "many_to_many"),
];
const EVERY_KEY = [
  "a_b_tenant_id_a_id_fk a_b(a_id) -> a",
  "a_b_tenant_id_b_id_fk a_b(b_id) -> b",
  "a_tenant_id_a_id_fk a(a_id) -> a",
  "a_tenant_id_b_id_fk a(b_id) -> b",
  "a_tenant_id_c_id_fk a(c_id) -> c",
  "b_tenant_id_a_id_fk b(a_id) -> a",
  "b_tenant_id_c_id_fk b(c_id) -> c",
  "c_c_self_many_tenant_id_c_left_id_fk c_c_self_many(c_left_id) -> c",
  "c_c_self_many_tenant_id_c_right_id_fk c_c_self_many(c_right_id) -> c",
];

describe("tenant key", () => {
  it("gives every entity table the constraint, linked or not", () => {
    const document = doc(ENTITIES);
    const schema = schemaOf(document);
    const sql = sqlOf(doc([]), document);
    for (const table of ["a", "b", "c"]) {
      expect(schema).toContain(
        `unique_("${table}_tenant_id_id_key").on(table.tenant_id, table.id),`,
      );
      expect(sql).toContain(tenantKey(table));
    }
    expect(schema).not.toContain("foreignKey");
  });

  it("is the only index for identity keys of exactly id", () => {
    const document = doc([entity("a", ["id"])]);
    const schema = schemaOf(document);
    expect(schema).not.toContain("uniqueIndex");
    expect(schema.match(/a_tenant_id_id_key/g)).toHaveLength(1);
    const sql = sqlOf(doc([]), document);
    expect(sql.match(/UNIQUE/g)).toHaveLength(1);
    expect(sql).toContain(tenantKey("a"));
  });

  it("fits the longest entity table name, identity key id or not", () => {
    // Row-level security refuses a table name over 46 bytes, so the name of
    // the constraint is never shortened.
    const table = "t".repeat(46);
    expect(`${table}_tenant_id_id_key`).toHaveLength(63);
    for (const keys of [[], ["id"]]) {
      const document = doc([entity(table, keys)]);
      expect(schemaOf(document)).toContain(
        `unique_("${table}_tenant_id_id_key")`,
      );
      expect(sqlOf(doc([]), document)).toContain(tenantKey(table));
    }
    expect(emit(doc([entity(`${table}t`)])).success).toBe(false);
  });

  it("refuses a table named as another table's constraint", () => {
    const clash = doc([entity("a"), entity("a_tenant_id_id_key")]);
    for (const result of [
      emit(clash),
      diff(doc([]), clash),
      diff(doc([entity("a")]), clash),
      diff(doc([entity("a_tenant_id_id_key")]), clash),
    ]) {
      expect(result.success ? "" : result.error.code).toBe("DUPLICATE_NAME");
    }
  });
});

/** Every `(table, columns)` of a unique index, constraint or foreign key. */
function schemaConstraints(schema: string) {
  const columns = new Map<string, string[]>();
  const constraints: [string, string[]][] = [];
  const blocks = schema.split("export const ").slice(1);
  const variables = new Map<string, string>();
  for (const block of blocks) {
    const found = /^(\w+) = pgTable\("([^"]+)", \{([\s\S]*?)\n\}/.exec(block);
    if (!found) continue;
    variables.set(found[1]!, found[2]!);
    columns.set(
      found[2]!,
      [...found[3]!.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]!),
    );
  }
  for (const block of blocks) {
    const table = /pgTable\("([^"]+)"/.exec(block)?.[1];
    if (table === undefined) continue;
    const names = (list: string) =>
      [...list.matchAll(/\w+\.(\w+)/g)].map((m) => m[1]!);
    for (const [, list] of block.matchAll(/\.on\(([^)]*)\)/g)) {
      constraints.push([table, names(list!)]);
    }
    for (const [, list] of block.matchAll(/ columns: \[([^\]]*)\]/g)) {
      constraints.push([table, names(list!)]);
    }
    for (const [, list] of block.matchAll(/foreignColumns: \[([^\]]*)\]/g)) {
      const target = /(\w+)\./.exec(list!)![1]!;
      constraints.push([variables.get(target) ?? table, names(list!)]);
    }
  }
  return { columns, constraints };
}

/** The same read from migration SQL. */
function sqlConstraints(sql: string) {
  const columns = new Map<string, string[]>();
  const constraints: [string, string[]][] = [];
  const names = (list: string) =>
    [...list.matchAll(/"(\w+)"/g)].map((m) => m[1]!);
  let table = "";
  for (const line of sql.split("\n")) {
    table = /^(?:CREATE|ALTER) TABLE "(\w+)"/.exec(line)?.[1] ?? table;
    const column =
      /^ {2}"(\w+)" /.exec(line)?.[1] ?? /ADD COLUMN "(\w+)"/.exec(line)?.[1];
    if (column) columns.set(table, [...(columns.get(table) ?? []), column]);
    for (const [, list] of line.matchAll(
      /(?:UNIQUE|FOREIGN KEY) \(([^)]*)\)/g,
    )) {
      constraints.push([table, names(list!)]);
    }
    for (const [, target, list] of line.matchAll(
      /REFERENCES "(\w+)"\(([^)]*)\)/g,
    )) {
      constraints.push([target!, names(list!)]);
    }
    const index = /^CREATE UNIQUE INDEX "\w+" ON "(\w+)" \(([^)]*)\)/.exec(
      line,
    );
    if (index) constraints.push([index[1]!, names(index[2]!)]);
  }
  return { columns, constraints };
}

describe("column order", () => {
  // drizzle-kit reads the columns of a constraint back in table order.
  const entities = [
    ...ENTITIES,
    entity("d", ["id", "code"]),
    entity("e", ["zone", "area"]),
  ];
  const document = doc(entities, [
    ...EVERY_KIND,
    link("TO_D", "d", "e", "many_to_many"),
    link("E_D", "e", "d", "many_to_one"),
  ]);

  it("lists the columns of every constraint as the table does", () => {
    for (const { columns, constraints } of [
      schemaConstraints(schemaOf(document)),
      sqlConstraints(sqlOf(doc([]), document)),
    ]) {
      // Keys of 5 tables, 3 identity keys, 3 junction indexes, 12 foreign
      // keys with both their sides.
      expect(constraints).toHaveLength(35);
      for (const [table, list] of constraints) {
        expect(list[0]).toBe("tenant_id");
        const positions = list.map((c) => columns.get(table)!.indexOf(c));
        expect(positions).not.toContain(-1);
        expect(positions).toEqual([...positions].sort((a, b) => a - b));
      }
    }
  });

  it("orders identity keys with id and keeps their name", () => {
    const keyed = doc([entity("d", ["id", "code"])]);
    expect(schemaOf(keyed)).toContain(
      'uniqueIndex("d_tenant_id_code_id_key").on(table.tenant_id, table.id, table.code),',
    );
    expect(sqlOf(doc([]), keyed)).toContain(
      'CONSTRAINT "d_tenant_id_code_id_key" UNIQUE ("tenant_id", "id", "code"),',
    );
    // Only a changed order needs the name written out.
    expect(sqlOf(doc([]), doc([entity("c", ["code"])]))).toContain(
      '\n  UNIQUE ("tenant_id", "code"),',
    );
  });
});

describe("tenant foreign keys", () => {
  it("emits one key per link column, the same in schema and migration", () => {
    const schema = schemaOf(doc(ENTITIES, EVERY_KIND));
    const sql = sqlOf(doc([]), doc(ENTITIES, EVERY_KIND));
    expect(emittedKeys(schema)).toEqual(EVERY_KEY);
    expect(migratedKeys(sql)).toEqual(EVERY_KEY);
    expect(schema).not.toContain(".references(");
    expect(sql).not.toContain('("id")');
  });

  it("creates every table and its key before the first foreign key", () => {
    const sql = sqlOf(doc([]), doc(ENTITIES, EVERY_KIND));
    const firstKey = sql.indexOf("FOREIGN KEY");
    for (const table of ["a", "b", "c"]) {
      expect(sql.indexOf(tenantKey(table))).toBeGreaterThan(-1);
      expect(sql.indexOf(tenantKey(table))).toBeLessThan(firstKey);
    }
  });

  it("adds only the foreign key for a link between existing tables", () => {
    const sql = sqlOf(doc(ENTITIES), doc(ENTITIES, [EVERY_KIND[1]!]));
    expect(sql.split("\n").slice(1, -1)).toEqual([
      'ALTER TABLE "a" ADD COLUMN "c_id" uuid, ADD CONSTRAINT "a_tenant_id_c_id_fk" FOREIGN KEY ("tenant_id", "c_id") REFERENCES "c"("tenant_id", "id"); -- nullable: safe add on existing rows',
    ]);
  });

  it("writes nothing for unchanged links", () => {
    const document = doc(ENTITIES, EVERY_KIND);
    expect(sqlOf(document, document)).toContain("-- No schema changes.");
  });

  it("bounds a long foreign key name and keeps a 63-byte one", () => {
    // `<table>_tenant_id_<table>_id_fk` is 17 + 2 * table bytes.
    for (const [length, plain] of [
      [23, true],
      [24, false],
    ] as const) {
      const table = "n".repeat(length);
      const linked = doc(
        [entity(table)],
        [link("SELF", table, table, "one_to_one")],
      );
      const [emitted] = emittedKeys(schemaOf(linked));
      expect(migratedKeys(sqlOf(doc([entity(table)]), linked))).toEqual([
        emitted,
      ]);
      const name = emitted!.split(" ")[0]!;
      expect(name.length).toBe(63);
      expect(name === `${table}_tenant_id_${table}_id_fk`).toBe(plain);
    }
  });

  it("writes the return type only where a table references another", () => {
    const annotated = (links: OntologyLink[]) =>
      schemaOf(doc(ENTITIES, links)).split(
        "(table): PgTableExtraConfigValue[] => [",
      ).length - 1;
    expect(annotated([])).toBe(0);
    expect(annotated([EVERY_KIND[5]!, EVERY_KIND[6]!])).toBe(0);
    expect(
      annotated([EVERY_KIND[4]!, link("TO", "a", "b", "many_to_one")]),
    ).toBe(2);
  });

  it("keeps a table named Table apart from the callback parameter", () => {
    const schema = schemaOf(
      doc(
        [entity("Table"), entity("b")],
        [
          link("ONE", "b", "Table", "many_to_one"),
          link("MANY", "Table", "b", "many_to_many"),
        ],
      ),
    );
    expect(schema).toContain("foreignColumns: [table.tenant_id, table.id],");
    expect(schema).toContain("columns: [table_.tenant_id, table_.table_id],");
  });

  it("aliases its imports, so tables may be named like them", () => {
    for (const [entities, links, variable] of [
      [[entity("Unique")], [], "unique"],
      [
        [entity("ForeignKey")],
        [link("SELF", "ForeignKey", "ForeignKey", "one_to_one")],
        "foreignKey",
      ],
      [
        [entity("Foreign"), entity("Key")],
        [link("MANY", "Foreign", "Key", "many_to_many")],
        "foreignKey",
      ],
    ] as const) {
      const schema = schemaOf(doc([...entities], [...links]));
      expect(schema).toContain("unique as unique_");
      expect(schema).toContain(`export const ${variable} = pgTable(`);
      expect(schema.includes("foreignKey as foreignKey_")).toBe(
        links.length > 0,
      );
    }
  });

  it("plans a change and a deploy that add every link kind", () => {
    const before = doc(ENTITIES);
    const after = doc(ENTITIES, EVERY_KIND);
    const change = planOntologyChange(before, after, { isProxy });
    if (!change.success) throw change.error;
    expect(change.value.status).toBe("changed");
    expect(change.value.artefacts).toEqual([
      { path: "migrations/0001_ontology_diff.sql", kind: "added" },
      { path: "rls.sql", kind: "modified" },
      { path: "schema.ts", kind: "modified" },
    ]);
    const deploy = planOntologyDeploy(before, after, {
      isProxy,
      digest: (input: string) =>
        createHash("sha256").update(input).digest("hex"),
    });
    if (!deploy.success) throw deploy.error;
    expect(deploy.value.status).toBe("changed");
    expect(
      deploy.value.steps
        .filter((step) => step.forward.change_kind === "add_link")
        .map((step) => step.forward.entity)
        .sort(),
    ).toEqual(EVERY_KIND.map((l) => l.name).sort());
  });
});
