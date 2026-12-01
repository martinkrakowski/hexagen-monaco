// packages/ontology/__tests__/StoredProcedureExtractor.test.ts
//
// Unit + golden + hostile-input tests for the pure stored-procedure
// signature extractor.

import { types } from "node:util";
import { describe, expect, it } from "vitest";
import { OntologyCodecError } from "../src/core/OntologyAst.js";
import { serializeBriefJson } from "../src/core/WorkOrderTarget.js";
import {
  MAX_PARSE_BUDGET_MS,
  MAX_PROPOSALS,
} from "../src/core/LinkProposals.js";
import { MAX_DISCOVERY_SOURCE_BYTES } from "../src/core/SqlDdlReader.js";
import {
  MAX_NESTING_DEPTH,
  MAX_ROUTINE_PARAMS,
  MAX_TOUCHED_TABLES,
  extractStoredProcedureProposals,
  readExtractStoredProcedureOptions,
  serializeStoredProcedureProposalReview,
} from "../src/core/StoredProcedureExtractor.js";

const SIMPLE_ROUTINE = [
  "CREATE FUNCTION public.count_orders(p_tenant TEXT)",
  "RETURNS INTEGER",
  "LANGUAGE plpgsql",
  "AS $body$",
  "BEGIN",
  "  INSERT INTO order_totals (tenant, n) VALUES (p_tenant, 1);",
  "  SELECT * FROM app.orders o JOIN app.customers c ON o.cid = c.id;",
  "  UPDATE inventory SET flagged = true;",
  "  DELETE FROM expired_rows;",
  "  MERGE INTO archived_orders USING order_totals ON true;",
  "  TRUNCATE staging_rows;",
  "END",
  "$body$;",
].join("\n");

describe("extractStoredProcedureProposals", () => {
  it("extracts deterministic signature-only proposals", () => {
    const result = extractStoredProcedureProposals("test", SIMPLE_ROUTINE);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toHaveLength(1);
    const proposal = result.value[0];
    expect(proposal.name).toBe("count_orders");
    expect(proposal.kind).toBe("function");
    expect(proposal.status).toBe("pending");
    expect(proposal.provenance).toEqual({
      source: "test",
      path: "routine/count_orders",
    });
    expect(proposal.parameters).toEqual([{ name: "p_tenant", type: "TEXT" }]);
    expect(proposal.tables_touched).toEqual([
      "archived_orders",
      "customers",
      "expired_rows",
      "inventory",
      "order_totals",
      "orders",
      "staging_rows",
    ]);
  });

  it("supports CREATE OR REPLACE PROCEDURE and parameter modes and typmods", () => {
    const sql = [
      "CREATE OR REPLACE PROCEDURE sync_rows(IN p_id INTEGER, OUT p_total NUMERIC(10,2), VARIADIC p_flags TEXT[])",
      "LANGUAGE plpgsql AS $do$ BEGIN UPDATE ledger SET ok = true; END $do$;",
    ].join("\n");
    const result = extractStoredProcedureProposals("test", sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const proposal = result.value[0];
    expect(proposal.kind).toBe("procedure");
    expect(proposal.parameters).toEqual([
      { name: "p_id", type: "INTEGER" },
      { name: "p_total", type: "NUMERIC" },
      { name: "p_flags", type: "TEXT" },
    ]);
    expect(proposal.tables_touched).toEqual(["ledger"]);
  });

  it("drops DEFAULT expressions, literals, and comments without echoing them", () => {
    const sql = [
      "-- secret comment",
      "CREATE FUNCTION leaky(p_key TEXT DEFAULT 'hunter2-default')",
      "RETURNS VOID LANGUAGE plpgsql AS $secret_tag$",
      "BEGIN",
      "  /* block comment with secret */",
      "  UPDATE t SET note = 'literal-secret' WHERE id = 42;",
      "END $secret_tag$;",
    ].join("\n");
    const result = extractStoredProcedureProposals("test", sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const json = serializeBriefJson(result.value);
    expect(json).not.toContain("hunter2");
    expect(json).not.toContain("literal-secret");
    expect(json).not.toContain("42");
  });

  it("produces a stable golden review document via serializeBriefJson", () => {
    const result = extractStoredProcedureProposals("test", SIMPLE_ROUTINE);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const serialized = serializeStoredProcedureProposalReview(result.value);
    expect(serialized.success).toBe(true);
    if (!serialized.success) return;
    const parsed = JSON.parse(serialized.value) as Record<string, unknown>;
    expect(parsed).toEqual({
      data_only_notice:
        "Discovery review data: structural metadata only. No sample values, record values, or cell contents are present in this file, and no ontology mutation is performed without explicit human acceptance.",
      proposals: [
        {
          kind: "function",
          name: "count_orders",
          parameters: [{ name: "p_tenant", type: "TEXT" }],
          provenance: { path: "routine/count_orders", source: "test" },
          status: "pending",
          tables_touched: [
            "archived_orders",
            "customers",
            "expired_rows",
            "inventory",
            "order_totals",
            "orders",
            "staging_rows",
          ],
        },
      ],
      schema_version: "1.0",
      target: ".architecture/ontology.discovery-review.json",
    });
    // Byte-stable across runs.
    const again = serializeStoredProcedureProposalReview(result.value);
    expect(again.success && again.value === serialized.value).toBe(true);
  });

  it("refuses hostile options, accessors, throwing proxies, and prototype-pollution keys", () => {
    const accessor = {
      get now(): () => number {
        throw new Error("never invoked");
      },
    };
    const accessorResult = readExtractStoredProcedureOptions(accessor);
    expect(accessorResult.success).toBe(false);
    if (!accessorResult.success) {
      expect(accessorResult.error).toBeInstanceOf(OntologyCodecError);
      expect(accessorResult.error.code).toBe("HOSTILE_INPUT");
    }
    const polluting = readExtractStoredProcedureOptions(
      JSON.parse('{"__proto__": {}}'),
    );
    expect(polluting.success).toBe(false);
    if (!polluting.success) {
      expect(polluting.error.code).toBe("PROTOTYPE_POLLUTION");
    }
    const throwing = new Proxy(
      {},
      {
        getOwnPropertyDescriptor(): never {
          throw new Error("trap");
        },
      },
    );
    const throwingResult = readExtractStoredProcedureOptions(throwing);
    expect(throwingResult.success).toBe(false);
    if (!throwingResult.success) {
      expect(throwingResult.error.code).toBe("HOSTILE_INPUT");
    }
    const arrayResult = readExtractStoredProcedureOptions([]);
    expect(arrayResult.success).toBe(false);
    if (!arrayResult.success) {
      expect(arrayResult.error.code).toBe("HOSTILE_INPUT");
      expect(arrayResult.error.path).toBe("options");
    }
  });

  it("refuses missing optional clock port and hostile clocks", () => {
    const noClock = readExtractStoredProcedureOptions({ useCustomClock: true });
    expect(noClock.success).toBe(false);
    if (!noClock.success) {
      expect(noClock.error).toBeInstanceOf(OntologyCodecError);
      expect(noClock.error.code).toBe("UNSUPPORTED_TYPE");
      expect(noClock.error.path).toBe("now");
    }
    const nonFunction = readExtractStoredProcedureOptions({ now: 42 });
    expect(nonFunction.success).toBe(false);
    if (!nonFunction.success)
      expect(nonFunction.error.code).toBe("HOSTILE_INPUT");
    const throwingClock = extractStoredProcedureProposals(
      "test",
      SIMPLE_ROUTINE,
      {
        now: (): number => {
          throw new Error("clock trap");
        },
      },
    );
    expect(throwingClock.success).toBe(false);
    if (!throwingClock.success) {
      expect(throwingClock.error.code).toBe("HOSTILE_INPUT");
      expect(throwingClock.error.path).toBe("timeout");
    }
    const nanClock = extractStoredProcedureProposals("test", SIMPLE_ROUTINE, {
      now: (): number => Number.NaN,
    });
    expect(nanClock.success).toBe(false);
    if (!nanClock.success) {
      expect(nanClock.error.code).toBe("HOSTILE_INPUT");
      expect(nanClock.error.path).toBe("timeout");
    }
  });

  it("refuses extraction when parse deadline expires", () => {
    let calls = 0;
    const result = extractStoredProcedureProposals("test", SIMPLE_ROUTINE, {
      now: (): number => (calls++ === 0 ? 0 : Number.MAX_SAFE_INTEGER),
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(OntologyCodecError);
    expect(result.error.code).toBe("BOUNDS_EXCEEDED");
    expect(result.error.path).toBe("timeout");
    expect(result.error.message).toContain(String(MAX_PARSE_BUDGET_MS));
  });

  it("checks the parse budget inside the scanning and parsing loops", () => {
    // The clock stays inside the budget for the six STAGE-level checks
    // (build, pre-scan, per-statement, post-tokenize, pre-body, final) and
    // only expires on the SEVENTH read. Before in-loop budget checks exist,
    // extraction never makes a seventh clock read and succeeds; with them,
    // the statement-splitting / tokenization / parameter / body-scanning
    // loops must observe the expired deadline and refuse.
    let calls = 0;
    const lateClock = (): number => {
      calls += 1;
      return calls <= 6 ? 0 : MAX_PARSE_BUDGET_MS + 1;
    };
    const result = extractStoredProcedureProposals("test", SIMPLE_ROUTINE, {
      now: lateClock,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
      expect(result.error.path).toBe("timeout");
      expect(result.error.message).toContain(String(MAX_PARSE_BUDGET_MS));
    }
  });

  it("refuses invalid source/sql inputs and enforces MAX_DISCOVERY_SOURCE_BYTES", () => {
    const cases: Array<[string, string, string]> = [
      ["source", "", "MALFORMED_ONTOLOGY"],
      ["source", "a\0b", "MALFORMED_ONTOLOGY"],
      ["sql", "not a string" as unknown as string, "MALFORMED_ONTOLOGY"],
    ];
    for (const [path, value, code] of cases) {
      const source = path === "source" ? value : "test";
      const sql = path === "sql" ? value : SIMPLE_ROUTINE;
      const result = extractStoredProcedureProposals(source, sql);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBeInstanceOf(OntologyCodecError);
        expect(result.error.code).toBe(code);
        expect(result.error.path).toBe(path);
      }
    }
    const oversized = "x".repeat(MAX_DISCOVERY_SOURCE_BYTES + 1);
    const bytesResult = extractStoredProcedureProposals("test", oversized);
    expect(bytesResult.success).toBe(false);
    if (!bytesResult.success) {
      expect(bytesResult.error.code).toBe("BOUNDS_EXCEEDED");
      expect(bytesResult.error.path).toBe("MAX_DISCOVERY_SOURCE_BYTES");
    }
  });

  it("refuses unterminated or malformed routine definitions without partial success", () => {
    const cases: Array<[string, string]> = [
      [
        "unterminated string",
        "CREATE FUNCTION f() AS $b$ BEGIN UPDATE t SET x = 'open; $b$;",
      ],
      [
        "unterminated dollar block",
        "CREATE FUNCTION f() AS $b$ BEGIN UPDATE t SET x = 1;",
      ],
      [
        "unterminated block comment",
        "CREATE FUNCTION f() /* open AS $b$ BEGIN END $b$;",
      ],
      ["unbalanced parens", "CREATE FUNCTION f( AS $b$ BEGIN END $b$;"],
      [
        "trailing garbage",
        "CREATE FUNCTION f() AS $b$ BEGIN END $b$; DROP TABLE t",
      ],
      ["no dollar-quoted body", "CREATE FUNCTION f() RETURNS VOID;"],
    ];
    for (const [label, sql] of cases) {
      const result = extractStoredProcedureProposals("test", sql);
      expect(result.success, label).toBe(false);
      if (!result.success) {
        expect(result.error, label).toBeInstanceOf(OntologyCodecError);
        expect(result.error.code, label).toBe("MALFORMED_ONTOLOGY");
        expect(result.error.path, label).toBe("sql");
      }
    }
  });

  it("refuses unrecognized routine header tokens instead of skipping them", () => {
    // Tokens between the closing paren and the dollar-quoted body must be
    // parsed strictly: an unrecognized word (e.g. "NOT A KEYWORD") is a
    // malformed header, not an ignorable token.
    const sql = "CREATE FUNCTION f() NOT A KEYWORD AS $b$ SELECT 1 $b$;";
    const result = extractStoredProcedureProposals("test", sql);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(result.error.path).toBe("sql");
      expect(result.error.message).not.toContain("SELECT 1");
    }
  });

  it("does not record SET from DO UPDATE as a table", () => {
    const sql = [
      "CREATE FUNCTION upsert_rows() RETURNS VOID",
      "LANGUAGE plpgsql AS $b$",
      "BEGIN",
      "  INSERT INTO rows (id) VALUES (1) ON CONFLICT DO UPDATE SET v = 1;",
      "END",
      "$b$;",
    ].join("\n");
    const result = extractStoredProcedureProposals("test", sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toHaveLength(1);
    expect(result.value[0].tables_touched).toEqual(["rows"]);
  });

  it("refuses non-routine statements and invalid routine or table identifiers", () => {
    const nonRoutine = extractStoredProcedureProposals(
      "test",
      "CREATE TABLE t (x INTEGER);",
    );
    expect(nonRoutine.success).toBe(false);
    if (!nonRoutine.success) {
      expect(nonRoutine.error).toBeInstanceOf(OntologyCodecError);
      expect(nonRoutine.error.code).toBe("UNSUPPORTED_TYPE");
      expect(nonRoutine.error.path).toBe("sql");
      expect(nonRoutine.error.message).not.toContain(
        "CREATE TABLE t (x INTEGER",
      );
    }
    const badRoutineName = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION 1bad() AS $b$ BEGIN END $b$;",
    );
    expect(badRoutineName.success).toBe(false);
    if (!badRoutineName.success) {
      expect(badRoutineName.error.code).toBe("MALFORMED_ONTOLOGY");
    }
    const badTable = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION ok() AS $b$ BEGIN SELECT * FROM 9bad; END $b$;",
    );
    expect(badTable.success).toBe(false);
    if (!badTable.success) {
      expect(badTable.error.code).toBe("MALFORMED_ONTOLOGY");
    }
  });

  it("refuses routines exceeding depth, parameter, table, or proposal bounds", () => {
    const tooDeep = `CREATE FUNCTION deep() AS $b$ BEGIN ${"(".repeat(MAX_NESTING_DEPTH + 1)} SELECT 1 ${")".repeat(MAX_NESTING_DEPTH + 1)} END $b$;`;
    const depthResult = extractStoredProcedureProposals("test", tooDeep);
    expect(depthResult.success).toBe(false);
    if (!depthResult.success) {
      expect(depthResult.error.code).toBe("BOUNDS_EXCEEDED");
      expect(depthResult.error.path).toBe("MAX_NESTING_DEPTH");
    }
    const params = Array.from(
      { length: MAX_ROUTINE_PARAMS + 1 },
      (_, i) => `p_${i} INTEGER`,
    ).join(", ");
    const paramResult = extractStoredProcedureProposals(
      "test",
      `CREATE FUNCTION many(${params}) AS $b$ BEGIN END $b$;`,
    );
    expect(paramResult.success).toBe(false);
    if (!paramResult.success) {
      expect(paramResult.error.code).toBe("BOUNDS_EXCEEDED");
      expect(paramResult.error.path).toBe("MAX_ROUTINE_PARAMS");
    }
    const tables = Array.from(
      { length: MAX_TOUCHED_TABLES + 1 },
      (_, i) => `SELECT * FROM t_${i};`,
    ).join(" ");
    const tableResult = extractStoredProcedureProposals(
      "test",
      `CREATE FUNCTION toucher() AS $b$ BEGIN ${tables} END $b$;`,
    );
    expect(tableResult.success).toBe(false);
    if (!tableResult.success) {
      expect(tableResult.error.code).toBe("BOUNDS_EXCEEDED");
      expect(tableResult.error.path).toBe("MAX_TOUCHED_TABLES");
    }
    const routines = Array.from(
      { length: MAX_PROPOSALS + 1 },
      (_, i) => `CREATE FUNCTION r_${i}() AS $b$ BEGIN END $b$;`,
    ).join("\n");
    const proposalResult = extractStoredProcedureProposals("test", routines);
    expect(proposalResult.success).toBe(false);
    if (!proposalResult.success) {
      expect(proposalResult.error.code).toBe("BOUNDS_EXCEEDED");
      expect(proposalResult.error.path).toBe("MAX_PROPOSALS");
    }
  });

  it("refuses duplicate routine names", () => {
    const sql = [
      "CREATE FUNCTION dup() AS $b$ BEGIN END $b$;",
      "CREATE FUNCTION dup() AS $b$ BEGIN END $b$;",
    ].join("\n");
    const result = extractStoredProcedureProposals("test", sql);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("DUPLICATE_NAME");
      expect(result.error.path).toBe("routines");
    }
  });

  it("sorts proposals and tables deterministically with compareCodePoint", () => {
    const sql = [
      "CREATE FUNCTION zeta() AS $b$ BEGIN SELECT * FROM b; SELECT * FROM a; END $b$;",
      "CREATE FUNCTION alpha() AS $b$ BEGIN SELECT * FROM z; END $b$;",
    ].join("\n");
    const result = extractStoredProcedureProposals("test", sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.map((p) => p.name)).toEqual(["alpha", "zeta"]);
    expect(result.value[1].tables_touched).toEqual(["a", "b"]);
  });

  it("refuses a revoked Proxy instead of throwing", () => {
    const revoked = Proxy.revocable({ now: (): number => 0 }, {});
    revoked.revoke();
    const result = readExtractStoredProcedureOptions(revoked.proxy);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("HOSTILE_INPUT");
      expect(result.error.path).toBe("options");
    }
  });

  it("refuses a transparent Proxy options bag via the injected proxy detector", () => {
    // A Proxy whose traps forward ordinary descriptors defeats throwing
    // reflection and descriptor-only reads alike. When the caller injects a
    // proxy detector (the Node adapter injects `util.types.isProxy`), the
    // validator must consult it BEFORE reading any other descriptor and
    // refuse the bag outright.
    const transparent = new Proxy(
      { now: (): number => 0, isProxy: types.isProxy },
      {
        getOwnPropertyDescriptor: (target, key) =>
          Reflect.getOwnPropertyDescriptor(target, key),
      },
    );
    const result = readExtractStoredProcedureOptions(transparent);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("HOSTILE_INPUT");
      expect(result.error.path).toBe("options");
    }
    // A plain bag carrying the detector stays accepted — the detector must
    // not turn honest callers away.
    const plain = readExtractStoredProcedureOptions({
      now: (): number => 0,
      isProxy: types.isProxy,
    });
    expect(plain.success).toBe(true);
  });

  it("refuses unbalanced closing parens and trailing tokens after the body", () => {
    // A stray `)` after the parameter list must be refused by the scanner,
    // not clamped back to depth zero.
    const extraClose = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION f()) AS $b$ BEGIN END $b$;",
    );
    expect(extraClose.success).toBe(false);
    if (!extraClose.success) {
      expect(extraClose.error).toBeInstanceOf(OntologyCodecError);
      expect(extraClose.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(extraClose.error.path).toBe("sql");
    }
    // A second dollar-quoted block after the body is arbitrary trailing
    // input, not an ignored extra body.
    const secondBody = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION f() AS $b$ BEGIN END $b$ $x$ DROP TABLE t $x$;",
    );
    expect(secondBody.success).toBe(false);
    if (!secondBody.success) {
      expect(secondBody.error).toBeInstanceOf(OntologyCodecError);
      expect(secondBody.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(secondBody.error.path).toBe("sql");
    }
    // Tokens after the single body are unconsumed input: refused.
    const trailingTokens = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION f() AS $b$ BEGIN END $b$ LANGUAGE plpgsql;",
    );
    expect(trailingTokens.success).toBe(false);
    if (!trailingTokens.success) {
      expect(trailingTokens.error).toBeInstanceOf(OntologyCodecError);
      expect(trailingTokens.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(trailingTokens.error.path).toBe("sql");
    }
  });

  it("refuses unbalanced routine bodies instead of clamping the body scan depth", () => {
    // The body scanner must refuse an unbalanced body: a `(` opened inside
    // the dollar-quoted body is invisible to the statement splitter (the
    // block is copied verbatim), so the body scanner itself must reject a
    // depth that never returns to zero — never accept it as a proposal.
    const unclosedParen = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION f() AS $b$ BEGIN SELECT (1; END $b$;",
    );
    expect(unclosedParen.success).toBe(false);
    if (!unclosedParen.success) {
      expect(unclosedParen.error).toBeInstanceOf(OntologyCodecError);
      expect(unclosedParen.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(unclosedParen.error.path).toBe("sql");
    }
    // A closing parenthesis at depth zero must also be refused by the body
    // scanner instead of being clamped back to zero.
    const strayClose = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION f() AS $b$ BEGIN SELECT 1) FROM orders; END $b$;",
    );
    expect(strayClose.success).toBe(false);
    if (!strayClose.success) {
      expect(strayClose.error).toBeInstanceOf(OntologyCodecError);
      expect(strayClose.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(strayClose.error.path).toBe("sql");
    }
  });

  it("does not tokenize body comments as table-touching clauses", () => {
    const sql = [
      "CREATE FUNCTION sneaky() AS $b$",
      "BEGIN",
      "  -- FROM secret_table",
      "  /* FROM secret_table2 */",
      "  UPDATE public.real_table SET x = 1;",
      "END $b$;",
    ].join("\n");
    const result = extractStoredProcedureProposals("test", sql);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toHaveLength(1);
    expect(result.value[0].tables_touched).toEqual(["real_table"]);
    const serialized = serializeStoredProcedureProposalReview(result.value);
    expect(serialized.success).toBe(true);
    if (!serialized.success) return;
    expect(serialized.value).not.toContain("secret");
  });

  it("collects every table in comma-separated table lists", () => {
    const truncate = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION wiper() AS $b$ BEGIN TRUNCATE TABLE alpha_t, beta_t; END $b$;",
    );
    expect(truncate.success).toBe(true);
    if (!truncate.success) return;
    expect(truncate.value[0].tables_touched).toEqual(["alpha_t", "beta_t"]);

    const fromList = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION reader() AS $b$ BEGIN SELECT * FROM one_t AS a, two_t AS b; END $b$;",
    );
    expect(fromList.success).toBe(true);
    if (!fromList.success) return;
    expect(fromList.value[0].tables_touched).toEqual(["one_t", "two_t"]);

    const bareAlias = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION scanner() AS $b$ BEGIN SELECT * FROM orders_t o, customers_t c WHERE o.cid = c.id; END $b$;",
    );
    expect(bareAlias.success).toBe(true);
    if (!bareAlias.success) return;
    expect(bareAlias.value[0].tables_touched).toEqual([
      "customers_t",
      "orders_t",
    ]);

    // A detected list that cannot be parsed is refused, never truncated.
    const malformed = extractStoredProcedureProposals(
      "test",
      "CREATE FUNCTION broken() AS $b$ BEGIN TRUNCATE TABLE alpha_t, 9bad; END $b$;",
    );
    expect(malformed.success).toBe(false);
    if (!malformed.success) {
      expect(malformed.error).toBeInstanceOf(OntologyCodecError);
      expect(malformed.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(malformed.error.path).toBe("sql");
    }
  });
});
