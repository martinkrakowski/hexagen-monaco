// packages/ontology/__tests__/EntityProposals.test.ts
//
// HXO15b: refusal contract, allowlist boundary, determinism, and sample-value
// exclusion tests for the pure core EntityProposals module.

import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
  markValidated,
  OntologyCodecError,
  type OntologyDocument,
  type Result,
  type Validated,
} from "../src/core/OntologyAst.js";
import {
  MAX_PARSE_BUDGET_MS,
  MAX_PROPOSALS,
  decodeSchemaSnapshot,
} from "../src/core/LinkProposals.js";
import {
  mapColumnTypeToOntologyType,
  proposeEntities,
  readSnapshotInput,
  refuseOverMaxProposals,
  runDiscoveryCommandPort,
  serializeEntityProposalReview,
} from "../src/core/EntityProposals.js";

const isProxy = (): boolean => false;

function expectErr(
  result: Result<unknown>,
  code: string,
  path?: string,
): OntologyCodecError {
  assert.equal(
    result.success,
    false,
    `expected err, got ${JSON.stringify(result)}`,
  );
  const error = (result as { error: OntologyCodecError }).error;
  assert.equal(error.code, code);
  if (path !== undefined) assert.equal(error.path, path);
  return error;
}

function emptyDoc(): OntologyDocument {
  return {
    schema_version: "1.0",
    access: { roles: { admin: ["admin"] } },
    entities: [],
    links: [],
    kinetic_actions: [],
  };
}

function validOntology(
  doc: OntologyDocument = emptyDoc(),
): Validated<OntologyDocument> {
  return markValidated(doc);
}

function snapshotRaw(): Record<string, unknown> {
  return {
    source: "test-dump",
    tables: [
      {
        name: "user_account",
        columns: [
          { name: "uid", type: "uuid" },
          { name: "email", type: "varchar(255)" },
          { name: "age", type: "integer" },
        ],
        primary_key: ["uid"],
      },
      {
        name: "order_item",
        columns: [
          { name: "order_id", type: "uuid" },
          { name: "item_id", type: "uuid" },
          { name: "price", type: "numeric(10,2)" },
          { name: "active", type: "bool" },
        ],
        primary_key: ["order_id", "item_id"],
      },
    ],
  };
}

function decode(raw: unknown, now?: () => number) {
  return decodeSchemaSnapshot(raw, { isProxy, ...(now ? { now } : {}) });
}

function decodeOk(raw: unknown) {
  const decoded = decode(raw);
  assert.equal(decoded.success, true);
  if (!decoded.success) throw new Error("unreachable");
  return decoded.value;
}

function proposeOk(
  raw: unknown,
  doc: OntologyDocument = emptyDoc(),
  options?: Parameters<typeof proposeEntities>[2],
) {
  const proposals = proposeEntities(validOntology(doc), decodeOk(raw), options);
  assert.equal(proposals.success, true);
  if (!proposals.success) throw new Error("unreachable");
  return proposals.value;
}

function serializeOk(proposals: readonly unknown[]): string {
  const json = serializeEntityProposalReview(
    proposals as Parameters<typeof serializeEntityProposalReview>[0],
  );
  assert.equal(json.success, true);
  if (!json.success) throw new Error("unreachable");
  return json.value;
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe("EntityProposals", () => {
  it("proposes pending entities for unmapped tables with mapped column types, sorted properties, canonical identity keys, and sorted evidence", () => {
    const proposals = proposeOk(snapshotRaw());
    assert.equal(proposals.length, 2);

    const byTable = new Map(proposals.map((p) => [p.source_table, p]));
    const account = byTable.get("user_account");
    const item = byTable.get("order_item");
    assert.ok(account && item);

    // Sorted by (provenance.source, name, source_table).
    assert.deepEqual(
      proposals.map((p) => p.name),
      ["OrderItem", "UserAccount"],
    );

    assert.equal(account.name, "UserAccount");
    assert.equal(account.status, "pending");
    assert.deepEqual(account.identity_keys, ["uid"]);
    assert.equal(account.provenance.source, "test-dump");
    assert.equal(account.provenance.path, "tables.user_account");
    // Properties sorted by column name; types mapped from raw types.
    assert.deepEqual(Object.keys(account.properties), ["age", "email", "uid"]);
    assert.deepEqual(account.properties.email, {
      type: "string",
      source_type: "varchar(255)",
    });
    assert.deepEqual(account.properties.age, {
      type: "number",
      source_type: "integer",
    });
    // Evidence: table_schema plus one primary_key entry per identity key.
    assert.equal(account.evidence.length, 2);
    assert.ok(account.evidence.some((e) => e.kind === "table_schema"));
    assert.ok(
      account.evidence.some(
        (e) => e.kind === "primary_key" && e.column === "uid",
      ),
    );

    assert.equal(item.name, "OrderItem");
    // identity_keys are emitted sorted by code point (canonical), even though
    // the input primary_key is ["order_id", "item_id"].
    assert.deepEqual(item.identity_keys, ["item_id", "order_id"]);
    assert.deepEqual(Object.keys(item.properties), [
      "active",
      "item_id",
      "order_id",
      "price",
    ]);
    assert.deepEqual(item.properties.active, {
      type: "boolean",
      source_type: "bool",
    });
    assert.deepEqual(item.properties.order_id, {
      type: "uuid",
      source_type: "uuid",
    });
    assert.deepEqual(item.properties.price, {
      type: "number",
      source_type: "numeric(10,2)",
    });
  });

  it("skips a table whose name or PascalCase name matches an existing entity", () => {
    const doc = emptyDoc();
    (doc.entities as unknown) = [
      {
        name: "UserAccount",
        sensitivity_group: "public",
        identity_keys: ["uid"],
        properties: { uid: { type: "uuid" } },
      },
      {
        name: "orderitem",
        sensitivity_group: "public",
        identity_keys: ["id"],
        properties: { id: { type: "uuid" } },
      },
    ];
    // "user_account" folds uniquely onto "UserAccount" via the PascalCase
    // derivation; "order_item" folds uniquely onto "orderitem" directly.
    const proposals = proposeOk(snapshotRaw(), doc);
    assert.equal(proposals.length, 0);

    // Case-insensitive fold on the raw table name also skips.
    const doc2 = emptyDoc();
    (doc2.entities as unknown) = [
      {
        name: "user_account",
        sensitivity_group: "public",
        identity_keys: ["uid"],
        properties: { uid: { type: "uuid" } },
      },
    ];
    assert.equal(proposeOk(snapshotRaw(), doc2).length, 1);
    assert.equal(proposeOk(snapshotRaw(), doc2)[0].source_table, "order_item");
  });

  it("honours a custom type mapper when opted in", () => {
    const raw = {
      source: "s",
      tables: [{ name: "thing", columns: [{ name: "blob", type: "bytea" }] }],
    };
    const proposals = proposeOk(raw, emptyDoc(), {
      useCustomTypeMapper: true,
      mapColumnType: () => "number",
    });
    assert.equal(proposals[0].properties.blob.type, "number");
    assert.equal(proposals[0].properties.blob.source_type, "bytea");
  });

  it('refuses a custom type mapper that returns "enum" (unrepresentable in a proposal property)', () => {
    const raw = {
      source: "s",
      tables: [{ name: "thing", columns: [{ name: "blob", type: "bytea" }] }],
    };
    const refused = proposeEntities(validOntology(), decodeOk(raw), {
      useCustomTypeMapper: true,
      mapColumnType: () => "enum",
    });
    const error = expectErr(refused, "UNSUPPORTED_TYPE", "mapColumnType");
    assert.match(error.message, /enum/);
  });

  it("maps base column types deterministically", () => {
    assert.equal(mapColumnTypeToOntologyType("  UUID "), "uuid");
    assert.equal(mapColumnTypeToOntologyType("BOOLEAN"), "boolean");
    assert.equal(mapColumnTypeToOntologyType("bool"), "boolean");
    assert.equal(mapColumnTypeToOntologyType("bigint"), "number");
    assert.equal(mapColumnTypeToOntologyType("decimal(10,2)"), "number");
    assert.equal(
      mapColumnTypeToOntologyType("character varying(64)"),
      "string",
    );
    assert.equal(mapColumnTypeToOntologyType("citext"), "string");
    assert.equal(mapColumnTypeToOntologyType("timestamptz"), "string");
    // The default mapper never returns "enum": a proposal property has no
    // enum_values, so the enum base falls back to the safe string fallback.
    assert.equal(mapColumnTypeToOntologyType("enum"), "string");
    // Safe structural fallback for unknown types.
    assert.equal(mapColumnTypeToOntologyType("bytea"), "string");
  });

  // -------------------------------------------------------------------------
  // Sample-value exclusion
  // -------------------------------------------------------------------------

  it("ignores sample_values, rows, and examples and never leaks sentinels", () => {
    const SENTINEL = "SECRET-SAMPLE-VALUE-7c2d";
    const raw = snapshotRaw();
    (raw.tables as Record<string, unknown>[])[0].sample_values = {
      email: SENTINEL,
    };
    (raw.tables as Record<string, unknown>[])[0].rows = [[SENTINEL]];
    (raw.tables as Record<string, unknown>[])[1].examples = SENTINEL;
    raw.sample_values = SENTINEL;

    const snapshot = decodeOk(raw);
    const snapshotValue = snapshot.value as unknown as Record<string, unknown>;
    assert.ok(!("sample_values" in snapshotValue));
    assert.ok(
      !("rows" in (snapshotValue.tables as Record<string, unknown>[])[0]),
    );
    assert.ok(
      !("examples" in (snapshotValue.tables as Record<string, unknown>[])[1]),
    );

    const proposals = proposeEntities(validOntology(), snapshot);
    assert.equal(proposals.success, true);
    if (!proposals.success) return;
    assert.ok(!JSON.stringify(proposals.value).includes(SENTINEL));
    const json = serializeEntityProposalReview(proposals.value);
    assert.equal(json.success, true);
    if (!json.success) return;
    assert.ok(!json.value.includes(SENTINEL));
  });

  it("serializes only the allow-listed proposal fields", () => {
    const proposals = proposeOk(snapshotRaw()) as unknown as Record<
      string,
      unknown
    >[];
    const polluted = proposals.map((proposal) => ({
      ...proposal,
      extra_field: "EXTRA_TOP",
      properties: Object.fromEntries(
        Object.entries(
          proposal.properties as Record<string, Record<string, unknown>>,
        ).map(([key, value]) => [key, { ...value, extra_prop: "EXTRA_PROP" }]),
      ),
      provenance: {
        ...(proposal.provenance as Record<string, unknown>),
        extra_prov: "EXTRA_PROV",
      },
      evidence: (proposal.evidence as Record<string, unknown>[]).map((e) => ({
        ...e,
        extra_evidence: "EXTRA_EV",
      })),
    }));
    const json = serializeEntityProposalReview(
      polluted as unknown as Parameters<
        typeof serializeEntityProposalReview
      >[0],
    );
    assert.equal(json.success, true);
    if (!json.success) return;
    assert.ok(!json.value.includes("EXTRA_"));
    assert.ok(!json.value.includes("extra_"));
  });

  // -------------------------------------------------------------------------
  // Determinism / golden
  // -------------------------------------------------------------------------

  it("produces byte-identical review JSON for reversed table, column, and primary_key order", () => {
    const forwardJson = serializeOk(proposeOk(snapshotRaw()));

    const reversedRaw = snapshotRaw();
    const tables = (reversedRaw.tables as Record<string, unknown>[])
      .slice()
      .reverse();
    for (const table of tables) {
      table.columns = (table.columns as unknown[]).slice().reverse();
      if (Array.isArray(table.primary_key)) {
        // Composite key reversed: identity_keys must still come out sorted by
        // code point (canonical), so the output is byte-identical.
        table.primary_key = (table.primary_key as unknown[]).slice().reverse();
      }
    }
    reversedRaw.tables = tables;

    const reversedJson = serializeOk(proposeOk(reversedRaw));

    // Golden sanity: well-formed review document.
    const parsed = JSON.parse(forwardJson) as Record<string, unknown>;
    assert.equal(parsed.schema_version, "1.0");
    assert.equal(parsed.target, ".architecture/ontology.discovery-review.json");
    assert.equal(typeof parsed.data_only_notice, "string");
    assert.ok(Array.isArray(parsed.proposals));

    assert.equal(reversedJson, forwardJson);
  });

  it("serialises a well-formed review document with pending proposals", () => {
    const json = serializeOk(proposeOk(snapshotRaw()));
    const parsed = JSON.parse(json) as {
      proposals: {
        name: string;
        status: string;
        provenance: { path: string };
      }[];
    };
    assert.equal(parsed.proposals.length, 2);
    for (const proposal of parsed.proposals) {
      assert.equal(proposal.status, "pending");
      assert.match(proposal.provenance.path, /^tables\./);
    }
  });
});

// ---------------------------------------------------------------------------
// Refusal contract
// ---------------------------------------------------------------------------

describe("EntityProposals refusals", () => {
  it("refuses failed or empty discovery command", () => {
    const thrown = runDiscoveryCommandPort(() => {
      throw new Error("boom");
    });
    expectErr(thrown, "MALFORMED_ONTOLOGY", "command");

    const errResult = runDiscoveryCommandPort(() => ({
      success: false as const,
      error: new OntologyCodecError("HOSTILE_INPUT", "cmd", "nope"),
    }));
    expectErr(errResult, "MALFORMED_ONTOLOGY", "command");

    expectErr(
      runDiscoveryCommandPort(() => ""),
      "MALFORMED_ONTOLOGY",
      "command",
    );
    expectErr(
      runDiscoveryCommandPort(() => "   \n\t "),
      "MALFORMED_ONTOLOGY",
      "command",
    );

    const okRun = runDiscoveryCommandPort(() => "output");
    assert.equal(okRun.success, true);
    if (okRun.success) assert.equal(okRun.value, "output");
  });

  it("refuses unreadable discovery file instead of treating as missing", () => {
    const path = "discovery/snapshot.json";

    const notExists = readSnapshotInput(path, () => ({ exists: false }));
    expectErr(notExists, "HOSTILE_INPUT", path);

    const thrown = readSnapshotInput(path, () => {
      throw new Error("EACCES");
    });
    expectErr(thrown, "HOSTILE_INPUT", path);

    const errRead = readSnapshotInput(path, () => ({
      success: false as const,
      error: new OntologyCodecError("HOSTILE_INPUT", path, "EIO"),
    }));
    expectErr(errRead, "HOSTILE_INPUT", path);

    const okRead = readSnapshotInput(path, () => ({
      exists: true,
      content: "{}",
    }));
    assert.equal(okRead.success, true);
    if (okRead.success) assert.equal(okRead.value, "{}");

    // A record that exists but has missing or non-string content is a
    // typed failure, never a success with "".
    const noContent = readSnapshotInput(
      path,
      () => ({ exists: true }) as never,
    );
    expectErr(noContent, "HOSTILE_INPUT", path);
    const nonStringContent = readSnapshotInput(
      path,
      () => ({ exists: true, content: 42 }) as never,
    );
    expectErr(nonStringContent, "HOSTILE_INPUT", path);
  });

  it("refuses malformed discovery record with typed error", () => {
    // Missing table name.
    expectErr(
      decode({ source: "s", tables: [{ columns: [] }] }),
      "MALFORMED_ONTOLOGY",
      "snapshot.tables[0].name",
    );
    // Missing columns.
    expectErr(
      decode({ source: "s", tables: [{ name: "User" }] }),
      "MALFORMED_ONTOLOGY",
      "snapshot.tables[0].columns",
    );
    // Missing column type.
    expectErr(
      decode({
        source: "s",
        tables: [{ name: "User", columns: [{ name: "id" }] }],
      }),
      "MALFORMED_ONTOLOGY",
      "snapshot.tables[0].columns[0].type",
    );
    // Invalid identifier.
    expectErr(
      decode({
        source: "s",
        tables: [{ name: "not a valid name", columns: [] }],
      }),
      "INVALID_IDENTIFIER",
      "snapshot.tables[0].name",
    );
  });

  it("refuses non-array or sparse array in discovery input", () => {
    expectErr(
      decode({ source: "s", tables: "not-an-array" }),
      "MALFORMED_ONTOLOGY",
      "snapshot.tables",
    );
    // Sparse array: index 1 is a hole.
    const sparse: unknown[] = [{ name: "User", columns: [] }];
    sparse.length = 2;
    const result = decode({ source: "s", tables: sparse });
    assert.equal(result.success, false);
    if (!result.success) {
      assert.ok(
        result.error.code === "MALFORMED_ONTOLOGY" ||
          result.error.code === "HOSTILE_INPUT",
        `unexpected code ${result.error.code}`,
      );
      assert.match(result.error.path, /snapshot\.tables/);
    }
  });

  it("refuses null root or required discovery field", () => {
    expectErr(decode(null), "MALFORMED_ONTOLOGY", "snapshot");
    expectErr(decode(undefined), "MALFORMED_ONTOLOGY", "snapshot");
    expectErr(decode({ tables: [] }), "MALFORMED_ONTOLOGY", "snapshot.source");
  });

  it("refuses throwing getter and proxy trap without throwing", () => {
    const withGetter: Record<string, unknown> = {};
    Object.defineProperty(withGetter, "source", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    withGetter.tables = [];
    expectErr(decode(withGetter), "HOSTILE_INPUT", "snapshot.source");

    // The fail-closed detector refuses before any reflection — the gate now
    // runs at the root own-key probe, before the first field read.
    const proxied = new Proxy({ source: "s", tables: [] }, {});
    const proxyResult = decodeSchemaSnapshot(proxied, {
      isProxy: (value) => value === proxied,
    });
    expectErr(proxyResult, "HOSTILE_INPUT", "snapshot");

    // Missing detector fails closed too — refused at options validation,
    // before the snapshot itself is examined (main's stricter signature).
    const noDetector = decodeSchemaSnapshot({ source: "s", tables: [] }, {});
    expectErr(noDetector, "HOSTILE_INPUT", "decodeSchemaSnapshot.options");
  });

  it("refuses discovery parse on timeout", () => {
    let calls = 0;
    const now = (): number => {
      calls += 1;
      return calls === 1 ? 0 : MAX_PARSE_BUDGET_MS + 1;
    };
    expectErr(decode(snapshotRaw(), now), "BOUNDS_EXCEEDED", "timeout");
  });

  it("refuses discovery input when size or node budget is exhausted", () => {
    // 65 tables exceed MAX_DISCOVERY_TABLES = 64.
    expectErr(
      decode({
        source: "s",
        tables: Array.from({ length: 65 }, (_, i) => ({
          name: `Table${i}`,
          columns: [],
        })),
      }),
      "BOUNDS_EXCEEDED",
      "snapshot.tables",
    );

    // 65 columns exceed MAX_COLUMNS_PER_TABLE = 64.
    expectErr(
      decode({
        source: "s",
        tables: [
          {
            name: "User",
            columns: Array.from({ length: 65 }, (_, i) => ({
              name: `col${i}`,
              type: "string",
            })),
          },
        ],
      }),
      "BOUNDS_EXCEEDED",
      "snapshot.tables[0].columns",
    );
  });

  it("refuses a table with two columns of the same name (DUPLICATE_NAME)", () => {
    const dupe = (order: "int-first" | "text-first"): unknown => ({
      source: "s",
      tables: [
        {
          name: "user_account",
          columns:
            order === "int-first"
              ? [
                  { name: "id", type: "integer" },
                  { name: "id", type: "text" },
                ]
              : [
                  { name: "id", type: "text" },
                  { name: "id", type: "integer" },
                ],
        },
      ],
    });
    expectErr(
      proposeEntities(validOntology(), decodeOk(dupe("int-first"))),
      "DUPLICATE_NAME",
      "tables.user_account.columns",
    );
    expectErr(
      proposeEntities(validOntology(), decodeOk(dupe("text-first"))),
      "DUPLICATE_NAME",
      "tables.user_account.columns",
    );
  });

  it("refuses duplicate table names in the snapshot (exact and case-folded)", () => {
    const dupe = (second: string): unknown => ({
      source: "s",
      tables: [
        {
          name: "user_account",
          columns: [{ name: "id", type: "uuid" }],
          primary_key: ["id"],
        },
        {
          name: second,
          columns: [{ name: "id", type: "text" }],
          primary_key: ["id"],
        },
      ],
    });
    expectErr(
      proposeEntities(validOntology(), decodeOk(dupe("user_account"))),
      "DUPLICATE_NAME",
      "tables",
    );
    // Folded duplicates would derive the same PascalCase proposal name.
    expectErr(
      proposeEntities(validOntology(), decodeOk(dupe("User_Account"))),
      "DUPLICATE_NAME",
      "tables",
    );
  });

  it("gives byte-identical output for a shuffled table order", () => {
    const tables = [
      {
        name: "alpha_thing",
        columns: [{ name: "id", type: "uuid" }],
        primary_key: ["id"],
      },
      {
        name: "beta_thing",
        columns: [{ name: "code", type: "text" }],
        primary_key: ["code"],
      },
      {
        name: "gamma_thing",
        columns: [{ name: "count", type: "integer" }],
        primary_key: ["count"],
      },
      {
        name: "delta_thing",
        columns: [{ name: "flag", type: "bool" }],
        primary_key: ["flag"],
      },
    ];
    const forward = serializeOk(proposeOk({ source: "s", tables }));
    const shuffled = serializeOk(
      proposeOk({
        source: "s",
        tables: [tables[2], tables[0], tables[3], tables[1]],
      }),
    );
    assert.equal(shuffled, forward);
  });

  it("refuses a primary key naming a column the table does not have", () => {
    const raw = {
      source: "s",
      tables: [
        {
          name: "user_account",
          columns: [{ name: "uid", type: "uuid" }],
          primary_key: ["ghost"],
        },
      ],
    };
    expectErr(
      proposeEntities(validOntology(), decodeOk(raw)),
      "UNKNOWN_FIELD",
      "tables.user_account.primary_key.ghost",
    );
  });

  it("refuses a throwing or non-finite injected clock at initialisation", () => {
    expectErr(
      proposeEntities(validOntology(), decodeOk(snapshotRaw()), {
        now: () => {
          throw new Error("clock boom");
        },
      }),
      "HOSTILE_INPUT",
      "now",
    );
    expectErr(
      proposeEntities(validOntology(), decodeOk(snapshotRaw()), {
        now: () => Number.NaN,
      }),
      "HOSTILE_INPUT",
      "now",
    );
    expectErr(
      proposeEntities(validOntology(), decodeOk(snapshotRaw()), {
        now: () => Number.POSITIVE_INFINITY,
      }),
      "HOSTILE_INPUT",
      "now",
    );
  });

  it("refuses distinct table names that derive the same proposal name", () => {
    for (const pair of [
      ["foo_bar", "fooBar"],
      ["foo_bar", "foo__bar"],
    ]) {
      const raw = {
        source: "s",
        tables: pair.map((name) => ({
          name,
          columns: [{ name: "id", type: "int" }],
        })),
      };
      expectErr(
        proposeEntities(validOntology(), decodeOk(raw)),
        "DUPLICATE_NAME",
        "tables",
      );
    }
  });

  it("refuses an options object with accessor or throwing fields", () => {
    const accessor = {
      get now(): () => number {
        throw new Error("getter boom");
      },
    };
    expectErr(
      proposeEntities(validOntology(), decodeOk(snapshotRaw()), accessor),
      "HOSTILE_INPUT",
      "options.now",
    );
    const proxied = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("trap boom");
        },
      },
    );
    expectErr(
      proposeEntities(validOntology(), decodeOk(snapshotRaw()), proxied),
      "HOSTILE_INPUT",
      "options.now",
    );
    const mapperAccessor = {
      useCustomTypeMapper: true,
      get mapColumnType(): (rawType: string) => never {
        throw new Error("getter boom");
      },
    };
    expectErr(
      proposeEntities(validOntology(), decodeOk(snapshotRaw()), mapperAccessor),
      "HOSTILE_INPUT",
      "options.mapColumnType",
    );
  });

  it("refuses a throwing or non-string custom type mapper", () => {
    const raw = {
      source: "s",
      tables: [{ name: "thing", columns: [{ name: "blob", type: "bytea" }] }],
    };
    expectErr(
      proposeEntities(validOntology(), decodeOk(raw), {
        useCustomTypeMapper: true,
        mapColumnType: () => {
          throw new Error("mapper boom");
        },
      }),
      "UNSUPPORTED_TYPE",
      "mapColumnType",
    );
    expectErr(
      proposeEntities(validOntology(), decodeOk(raw), {
        useCustomTypeMapper: true,
        mapColumnType: () => 42 as never,
      }),
      "UNSUPPORTED_TYPE",
      "mapColumnType",
    );
  });

  it("refuses a reader or command outcome whose reads throw (hostile Proxy or getter)", () => {
    const path = "discovery/snapshot.json";
    // Proxy whose `has` trap throws — the `"success" in` probe must not escape.
    const hostileHas: unknown = new Proxy(
      {},
      {
        has(): boolean {
          throw new Error("boom");
        },
      },
    );
    expectErr(
      readSnapshotInput(path, () => hostileHas as never),
      "HOSTILE_INPUT",
      path,
    );
    expectErr(
      runDiscoveryCommandPort(() => hostileHas as string),
      "MALFORMED_ONTOLOGY",
      "command",
    );

    // Result-like object with a throwing `error` getter — the `.error` read
    // must not escape either.
    const hostileGetter = {
      success: false as const,
      get error(): OntologyCodecError {
        throw new Error("boom");
      },
    };
    expectErr(
      readSnapshotInput(path, () => hostileGetter),
      "HOSTILE_INPUT",
      path,
    );
    expectErr(
      runDiscoveryCommandPort(() => hostileGetter),
      "MALFORMED_ONTOLOGY",
      "command",
    );

    // Throwing `exists` getter on the file record is caught the same way.
    expectErr(
      readSnapshotInput(
        path,
        () =>
          ({
            get exists(): boolean {
              throw new Error("boom");
            },
          }) as unknown as {
            exists: false;
          },
      ),
      "HOSTILE_INPUT",
      path,
    );
  });

  it("refuses proposeEntities on an empty snapshot when the parse budget is exhausted", () => {
    let calls = 0;
    const now = (): number => {
      calls += 1;
      return calls === 1 ? 0 : MAX_PARSE_BUDGET_MS + 1;
    };
    expectErr(
      proposeEntities(validOntology(), decodeOk({ source: "s", tables: [] }), {
        now,
      }),
      "BOUNDS_EXCEEDED",
      "timeout",
    );
  });

  it("refuses at MAX_PROPOSALS (guard tested directly: unreachable through the decoder's table cap)", () => {
    // The snapshot decoder caps tables at MAX_DISCOVERY_TABLES (64), which is
    // below MAX_PROPOSALS (128), so the bound cannot be reached through
    // proposeEntities — the guard is exercised directly instead.
    expectErr(
      refuseOverMaxProposals(MAX_PROPOSALS, "tables.too_many"),
      "BOUNDS_EXCEEDED",
      "MAX_PROPOSALS",
    );
    const under = refuseOverMaxProposals(MAX_PROPOSALS - 1, "tables.ok");
    assert.equal(under.success, true);
  });

  it("refuses missing optional port method when invoked", () => {
    expectErr(
      proposeEntities(validOntology(), decodeOk(snapshotRaw()), {
        useCustomTypeMapper: true,
      }),
      "UNSUPPORTED_TYPE",
      "mapColumnType",
    );
    expectErr(
      runDiscoveryCommandPort(),
      "UNSUPPORTED_TYPE",
      "runDiscoveryCommand",
    );
  });

  it("refuses an own __proto__ key on the snapshot root (prototype pollution)", () => {
    const polluted: Record<string, unknown> = { tables: [] };
    Object.defineProperty(polluted, "__proto__", {
      value: { hostile: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    polluted.source = "s";
    expectErr(decode(polluted), "PROTOTYPE_POLLUTION", "snapshot");
  });
});
