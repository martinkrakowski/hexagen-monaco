// packages/ontology/__tests__/SqlDdlReader.test.ts
//
// Unit + golden tests for the pure SQL DDL subset reader.

import { describe, expect, it } from "vitest";
import { OntologyCodecError } from "../src/core/OntologyAst.js";
import { serializeBriefJson } from "../src/core/WorkOrderTarget.js";
import {
  MAX_COLUMNS_PER_TABLE,
  MAX_DISCOVERY_TABLES,
  MAX_PARSE_BUDGET_MS,
} from "../src/core/LinkProposals.js";
import {
  MAX_DISCOVERY_SOURCE_BYTES,
  parseSqlDdlToSchemaSnapshot,
  utf8ByteLengthBounded,
} from "../src/core/SqlDdlReader.js";

const SIMPLE_DDL = [
  "CREATE TABLE zeta (id BIGINT PRIMARY KEY, name TEXT);",
  "CREATE TABLE alpha (zeta_id BIGINT REFERENCES zeta (id), flag BOOLEAN);",
].join("\n");

describe("parseSqlDdlToSchemaSnapshot", () => {
  it("refuses qualified column names in column definitions", () => {
    const result = parseSqlDdlToSchemaSnapshot(
      "test",
      "CREATE TABLE t (x.a INTEGER);",
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(OntologyCodecError);
    expect(result.error.code).toBe("UNSUPPORTED_TYPE");
    // The qualified prefix must never be silently stripped and echoed.
    expect(result.error.message).not.toContain("x.a");
  });

  it("parses the supported CREATE TABLE subset deterministically", () => {
    const result = parseSqlDdlToSchemaSnapshot("test", SIMPLE_DDL);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.source).toBe("test");
    expect(result.value.tables.map((t) => t.name)).toEqual(["alpha", "zeta"]);
    expect(result.value.tables[0].foreign_keys).toEqual([
      { from_column: "zeta_id", to_table: "zeta", to_column: "id" },
    ]);
    expect(result.value.tables[1].primary_key).toEqual(["id"]);
  });

  it("supports IF NOT EXISTS, schema-qualified names, and table-level keys", () => {
    const sql = [
      "CREATE TABLE IF NOT EXISTS app.orders (",
      "  order_id INTEGER,",
      "  customer_id INTEGER,",
      "  CONSTRAINT orders_pk PRIMARY KEY (order_id),",
      "  CONSTRAINT orders_customer_fk FOREIGN KEY (customer_id) REFERENCES app.customers (id)",
      ");",
    ].join("\n");
    const result = parseSqlDdlToSchemaSnapshot("test", sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.tables).toHaveLength(1);
    const table = result.value.tables[0];
    expect(table.name).toBe("orders");
    expect(table.primary_key).toEqual(["order_id"]);
    expect(table.foreign_keys).toEqual([
      { from_column: "customer_id", to_table: "customers", to_column: "id" },
    ]);
  });

  it("drops DEFAULT expressions and comments without echoing them", () => {
    const sql = [
      "-- lead comment with secret",
      "CREATE TABLE t (",
      "  id INTEGER,",
      "  /* block comment with secret */",
      "  label TEXT DEFAULT '--not-a-comment' ,",
      "  n INTEGER DEFAULT (1 + 2) /* inline */",
      ");",
    ].join("\n");
    const result = parseSqlDdlToSchemaSnapshot("test", sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const json = serializeBriefJson(result.value);
    expect(json).not.toContain("secret");
    expect(json).not.toContain("not-a-comment");
    expect(json).not.toContain("1 + 2");
    expect(json).not.toContain("--x");
  });

  it("produces byte-stable output regardless of declaration order", () => {
    const forward = [
      "CREATE TABLE a (x INTEGER, y INTEGER);",
      "CREATE TABLE b (x INTEGER, y INTEGER);",
    ].join("\n");
    const reversed = [
      "CREATE TABLE b (y INTEGER, x INTEGER);",
      "CREATE TABLE a (y INTEGER, x INTEGER);",
    ].join("\n");
    const a = parseSqlDdlToSchemaSnapshot("test", forward);
    const b = parseSqlDdlToSchemaSnapshot("test", reversed);
    expect(a.success && b.success).toBe(true);
    if (!a.success || !b.success) return;
    expect(serializeBriefJson(a.value)).toBe(serializeBriefJson(b.value));
  });

  it("matches the golden snapshot exactly", () => {
    const sql = [
      "CREATE TABLE users (",
      "  id BIGINT PRIMARY KEY,",
      "  org_id BIGINT REFERENCES orgs (id),",
      "  email TEXT",
      ");",
      "CREATE TABLE orgs (id BIGINT PRIMARY KEY, name TEXT);",
    ].join("\n");
    const result = parseSqlDdlToSchemaSnapshot("sql-ddl", sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(serializeBriefJson(result.value)).toBe(
      [
        "{",
        '  "source": "sql-ddl",',
        '  "tables": [',
        "    {",
        '      "columns": [',
        "        {",
        '          "name": "id",',
        '          "type": "BIGINT"',
        "        },",
        "        {",
        '          "name": "name",',
        '          "type": "TEXT"',
        "        }",
        "      ],",
        '      "name": "orgs",',
        '      "primary_key": [',
        '        "id"',
        "      ]",
        "    },",
        "    {",
        '      "columns": [',
        "        {",
        '          "name": "email",',
        '          "type": "TEXT"',
        "        },",
        "        {",
        '          "name": "id",',
        '          "type": "BIGINT"',
        "        },",
        "        {",
        '          "name": "org_id",',
        '          "type": "BIGINT"',
        "        }",
        "      ],",
        '      "foreign_keys": [',
        "        {",
        '          "from_column": "org_id",',
        '          "to_column": "id",',
        '          "to_table": "orgs"',
        "        }",
        "      ],",
        '      "name": "users",',
        '      "primary_key": [',
        '        "id"',
        "      ]",
        "    }",
        "  ]",
        "}",
      ].join("\n"),
    );
  });

  it("refuses null, non-object, array, and throwing getter options in parseSqlDdlToSchemaSnapshot", () => {
    for (const bad of [null, 42, "nope", true, []]) {
      const result = parseSqlDdlToSchemaSnapshot(
        "test",
        SIMPLE_DDL,
        bad as never,
      );
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("HOSTILE_INPUT");
      expect(result.error.path).toBe("options");
    }
    const throwingGetter = {
      get now(): number {
        throw new Error("boom");
      },
    };
    const hostile = parseSqlDdlToSchemaSnapshot(
      "test",
      SIMPLE_DDL,
      throwingGetter as never,
    );
    expect(hostile.success).toBe(false);
    if (hostile.success) return;
    expect(hostile.error.code).toBe("HOSTILE_INPUT");
  });

  it("refuses empty or comment-only SQL DDL input", () => {
    for (const sql of [
      "",
      "   \n\t ",
      "-- only a comment",
      "/* only a block */",
    ]) {
      const result = parseSqlDdlToSchemaSnapshot("test", sql);
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(result.error.path).toBe("sql");
    }
  });

  it("refuses null or undefined source or sql", () => {
    for (const [source, sql] of [
      [null as unknown as string, SIMPLE_DDL],
      [undefined as unknown as string, SIMPLE_DDL],
      ["test", null as unknown as string],
      ["test", undefined as unknown as string],
    ]) {
      const result = parseSqlDdlToSchemaSnapshot(source, sql);
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.code).toBe("MALFORMED_ONTOLOGY");
    }
  });

  it("refuses SQL statements outside the CREATE TABLE subset without echoing data rows", () => {
    for (const sql of [
      "ALTER TABLE t ADD COLUMN c INTEGER;",
      "DROP TABLE t;",
      "INSERT INTO t VALUES ('row-value-token', 42);",
      "COPY t FROM stdin;",
      "SELECT secret_value FROM t;",
      "CREATE INDEX idx ON t (c);",
      "CREATE VIEW v AS SELECT 1;",
      "CREATE TYPE mood AS ENUM ('sad');",
    ]) {
      const result = parseSqlDdlToSchemaSnapshot("test", sql);
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("UNSUPPORTED_TYPE");
      expect(result.error.message).not.toContain("secret_value");
      expect(result.error.message).not.toContain("row-value-token");
      expect(result.error.message).not.toContain("sad");
    }
  });

  it("refuses clauses not representable in SchemaSnapshot (NULL, NOT NULL, UNIQUE, ON DELETE, ON UPDATE)", () => {
    for (const sql of [
      "CREATE TABLE t (a INTEGER NOT NULL);",
      "CREATE TABLE t (a INTEGER NULL);",
      "CREATE TABLE t (a INTEGER UNIQUE);",
      "CREATE TABLE t (a INTEGER, CONSTRAINT fk FOREIGN KEY (a) REFERENCES u (id) ON DELETE CASCADE);",
      "CREATE TABLE t (a INTEGER, CONSTRAINT fk FOREIGN KEY (a) REFERENCES u (id) ON UPDATE RESTRICT);",
      "CREATE TABLE t (a INTEGER, UNIQUE (a));",
    ]) {
      const result = parseSqlDdlToSchemaSnapshot("test", sql);
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.code).toBe("UNSUPPORTED_TYPE");
    }
  });

  it("refuses malformed DDL records with typed errors", () => {
    for (const [sql, code] of [
      ["CREATE TABLE t (a INTEGER", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE /* unterminated", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t (a TEXT DEFAULT 'unterminated", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t ();", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t (a INTEGER,);", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t (a INTEGER,,b TEXT);", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t (,a INTEGER);", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t (a INTEGER DEFAULT);", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t (a INTEGER DEFAULT, b TEXT);", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t (a INTEGER DEFAULT NOT NULL);", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t (a INTEGER, a TEXT);", "DUPLICATE_NAME"],
      [
        "CREATE TABLE t (a INTEGER); CREATE TABLE t (b TEXT);",
        "DUPLICATE_NAME",
      ],
      ["CREATE TABLE t (a INTEGER, PRIMARY KEY (missing));", "UNKNOWN_FIELD"],
      [
        "CREATE TABLE t (a INTEGER, FOREIGN KEY (missing) REFERENCES u (id));",
        "UNKNOWN_FIELD",
      ],
      ["CREATE TABLE t (a INTEGER) extra", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE 9bad (a INTEGER);", "MALFORMED_ONTOLOGY"],
      ["CREATE TABLE t (a INTEGER); junk", "MALFORMED_ONTOLOGY"],
    ] as const) {
      const result = parseSqlDdlToSchemaSnapshot("test", sql);
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe(code);
    }
  });

  it("refuses DDL input when table or column budget is exhausted", () => {
    const manyTables = Array.from(
      { length: MAX_DISCOVERY_TABLES + 1 },
      (_, i) => `CREATE TABLE table_${i} (a INTEGER);`,
    ).join("\n");
    const tablesResult = parseSqlDdlToSchemaSnapshot("test", manyTables);
    expect(tablesResult.success).toBe(false);
    if (!tablesResult.success) {
      expect(tablesResult.error.code).toBe("BOUNDS_EXCEEDED");
      expect(tablesResult.error.path).toBe("MAX_DISCOVERY_TABLES");
    }

    const manyColumns = Array.from(
      { length: MAX_COLUMNS_PER_TABLE + 1 },
      (_, i) => `col_${i} INTEGER`,
    ).join(", ");
    const columnsResult = parseSqlDdlToSchemaSnapshot(
      "test",
      `CREATE TABLE wide (${manyColumns});`,
    );
    expect(columnsResult.success).toBe(false);
    if (!columnsResult.success) {
      expect(columnsResult.error.code).toBe("BOUNDS_EXCEEDED");
      expect(columnsResult.error.path).toBe("MAX_COLUMNS_PER_TABLE");
    }
  });

  it("refuses SQL input over the byte budget with a non-allocating check", () => {
    const big = `CREATE TABLE t (a INTEGER); ${"-- pad\n".repeat(
      Math.ceil(MAX_DISCOVERY_SOURCE_BYTES / 7),
    )}`;
    expect(big.length > MAX_DISCOVERY_SOURCE_BYTES).toBe(true);
    const result = parseSqlDdlToSchemaSnapshot("test", big);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
      expect(result.error.path).toBe("MAX_DISCOVERY_SOURCE_BYTES");
    }
  });

  it("counts unpaired surrogates at replacement encoding in the UTF-8 byte scan", () => {
    // 524,288 unpaired high surrogates: UTF-8 replacement encoding is 3 bytes
    // each (about 1.5 MiB), not 4 bytes per pretended pair (exactly 1 MiB).
    const surrogates = "\ud800".repeat(524_288);
    expect(
      utf8ByteLengthBounded(surrogates, MAX_DISCOVERY_SOURCE_BYTES),
    ).toBeGreaterThan(MAX_DISCOVERY_SOURCE_BYTES);
    const paired = "\ud800\udc00".repeat(262_144);
    expect(utf8ByteLengthBounded(paired, Number.MAX_SAFE_INTEGER)).toBe(
      1_048_576,
    );
    const result = parseSqlDdlToSchemaSnapshot("test", surrogates);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
      expect(result.error.path).toBe("MAX_DISCOVERY_SOURCE_BYTES");
    }
  });

  it("refuses CONSTRAINT without a supported PRIMARY KEY or FOREIGN KEY body", () => {
    const dangling = parseSqlDdlToSchemaSnapshot(
      "test",
      "CREATE TABLE t (a INTEGER, CONSTRAINT c);",
    );
    expect(dangling.success).toBe(false);
    if (!dangling.success) {
      expect(dangling.error.code).toBe("MALFORMED_ONTOLOGY");
    }
    const check = parseSqlDdlToSchemaSnapshot(
      "test",
      "CREATE TABLE t (a INTEGER, CONSTRAINT c CHECK (a > 0));",
    );
    expect(check.success).toBe(false);
    if (!check.success) {
      expect(check.error.code).toBe("UNSUPPORTED_TYPE");
    }
    // A named supported constraint still parses.
    const named = parseSqlDdlToSchemaSnapshot(
      "test",
      "CREATE TABLE t (a INTEGER, CONSTRAINT pk PRIMARY KEY (a));",
    );
    expect(named.success).toBe(true);
  });

  it("refuses DDL parse when the deadline passes inside the table body", () => {
    // Only the checks outside the body loop fit in the first five reads, so a
    // multi-column table can only time out through the in-body guard.
    let calls = 0;
    const lateClock = (): number => {
      calls++;
      return calls <= 5 ? 0 : MAX_PARSE_BUDGET_MS + 1;
    };
    const result = parseSqlDdlToSchemaSnapshot(
      "test",
      "CREATE TABLE t (a INTEGER, b TEXT, c TEXT, d TEXT);",
      { now: lateClock },
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
      expect(result.error.path).toBe("timeout");
    }
  });

  it("refuses DDL parse on timeout or hostile clock", () => {
    let calls = 0;
    const racingClock = (): number => {
      calls++;
      return calls === 1 ? 0 : MAX_PARSE_BUDGET_MS + 1;
    };
    const timeout = parseSqlDdlToSchemaSnapshot("test", SIMPLE_DDL, {
      now: racingClock,
    });
    expect(timeout.success).toBe(false);
    if (!timeout.success) {
      expect(timeout.error.code).toBe("BOUNDS_EXCEEDED");
      expect(timeout.error.path).toBe("timeout");
    }

    const throwing = parseSqlDdlToSchemaSnapshot("test", SIMPLE_DDL, {
      now: () => {
        throw new Error("clock boom");
      },
    });
    expect(throwing.success).toBe(false);
    if (!throwing.success) {
      expect(throwing.error.code).toBe("HOSTILE_INPUT");
      expect(throwing.error.path).toBe("timeout");
    }

    const nonFinite = parseSqlDdlToSchemaSnapshot("test", SIMPLE_DDL, {
      now: () => Number.NaN,
    });
    expect(nonFinite.success).toBe(false);
    if (!nonFinite.success) {
      expect(nonFinite.error.code).toBe("HOSTILE_INPUT");
    }
  });

  it("refuses missing optional clock port when useCustomClock is enabled", () => {
    const result = parseSqlDdlToSchemaSnapshot("test", SIMPLE_DDL, {
      useCustomClock: true,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("UNSUPPORTED_TYPE");
      expect(result.error.path).toBe("now");
    }
  });
});
