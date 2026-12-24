// packages/ontology/__tests__/SqlDdlNames.test.ts
//
// Quoted names and column types in the SQL DDL reader.

import { describe, expect, it } from "vitest";
import { mapColumnTypeToOntologyType } from "../src/core/EntityProposals.js";
import { parseSqlDdlToSchemaSnapshot } from "../src/core/SqlDdlReader.js";

function read(sql: string) {
  const result = parseSqlDdlToSchemaSnapshot("test", sql);
  if (!result.success) throw result.error;
  return result.value.tables;
}

describe("types", () => {
  it("reads modifiers, arrays, prefixes and long type names", () => {
    const [table] = read(`CREATE TABLE t (
      a VARCHAR(255), b NUMERIC(10, 2), c text[], d public.mood,
      e timestamp(3) with time zone, f int ARRAY[4], g double precision,
      h geometry(Point, 4326), i pg_catalog."int4", j character varying(8)[],
      k int DEFAULT NULL
    );`);
    expect(table.columns.map((c) => c.type)).toEqual([
      "VARCHAR(255)",
      "NUMERIC(10,2)",
      "text[]",
      "mood",
      "timestamp(3) with time zone",
      "int ARRAY[4]",
      "double precision",
      "geometry(Point,4326)",
      "int4",
      "character varying(8)[]",
      "int",
    ]);
  });

  it("maps the further number types", () => {
    for (const type of [
      "double precision",
      "float4",
      "float8",
      "int2",
      "int4",
      "int8",
      "serial",
      "bigserial",
      "smallserial",
    ]) {
      expect(mapColumnTypeToOntologyType(type)).toBe("number");
    }
    expect(mapColumnTypeToOntologyType("money")).toBe("string");
  });
});

describe("quoted names", () => {
  it("reads quoted names, which are never keywords", () => {
    const [table] = read(
      'CREATE TABLE "Order" ("primary" int, "check" int, "like" int, PRIMARY KEY ("primary"));',
    );
    expect(table.name).toBe("Order");
    expect(table.columns.map((c) => c.name)).toEqual([
      "check",
      "like",
      "primary",
    ]);
  });

  it("ends a -- comment at a lone carriage return", () => {
    const [table] = read("CREATE TABLE t (a int, -- x\r b int,\n c int);");
    expect(table.columns.map((c) => c.name)).toEqual(["a", "b", "c"]);
  });

  it("accepts a last statement without ';' when it parses in full", () => {
    expect(read("CREATE TABLE t (a int)")).toHaveLength(1);
  });
});

describe("DEFAULT expressions", () => {
  it.each([
    "NULL::character varying",
    "'{}'::text[]",
    "-1.5e10",
    "now() AT TIME ZONE 'utc'",
    "CURRENT_DATE + INTERVAL '1 day'",
    "public.make_id()",
  ])("reads DEFAULT %s and the next column", (value) => {
    const [table] = read(`CREATE TABLE t (a text DEFAULT ${value}, b int);`);
    expect(table.columns).toHaveLength(2);
  });
});

describe("refusals", () => {
  it.each([
    'CREATE TABLE t ("a;b" int);',
    'CREATE TABLE t ("a)b" int);',
    'CREATE TABLE "a--b" (a int);',
    'CREATE TABLE t (a "x y");',
    "CREATE TABLE t (LIKE u);",
    "CREATE TABLE t (a int, EXCLUDE USING gist (a WITH =));",
    "CREATE TABLE t (a int SOMETHING);",
    "CREATE TABLE t (a int COLLATE nocase);",
    "CREATE TABLE t (KEY k (a));",
    "CREATE TABLE t (a int",
    "CREATE TABLE t (a int); junk",
    "CREATE TABLE t (a int); $$ ; MARKER $$;",
    "CREATE TABLE t (a int MARKER);",
    "CREATE TABLE t (a int, /* old /* x */ -- */ b int,\n c int);",
    "CREATE TABLE t (a int, /* x /*/ b int, /* y */ c int);",
    "CREATE TABLE t (a text DEFAULT E'\\'', b int, c text DEFAULT E'\\'');",
    "CREATE TABLE t (a text DEFAULT $$'$$, b int, c text DEFAULT $$'$$);",
    "CREATE TABLE t (a int DEFAULT 1 MARKER int);",
    "CREATE TABLE t (a int DEFAULT (1); CREATE TABLE u (b int));",
  ])("refuses without repeating input: %s", (sql) => {
    const result = parseSqlDdlToSchemaSnapshot("test", sql);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message.toUpperCase()).not.toContain("MARKER");
  });

  it.each([
    ["an unclosed quote", 'CREATE TABLE "t (a int);'],
    ["1 MiB of quotes", '"'.repeat(1_048_576)],
    [
      "100,000 open parentheses",
      `CREATE TABLE t (a int DEFAULT ${"(".repeat(100_000)};`,
    ],
  ])("refuses %s with a typed error", (_label, sql) => {
    const started = Date.now();
    const result = parseSqlDdlToSchemaSnapshot("test", sql);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.name).toBe("OntologyCodecError");
  });
});
