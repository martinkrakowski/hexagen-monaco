// packages/ontology/__tests__/LinkProposals.test.ts
//
// HXO15 slice 1: refusal contract, allowlist boundary, and determinism tests
// for the pure core LinkProposals module.

import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
  markValidated,
  OntologyCodecError,
  type OntologyDocument,
  type OntologyEntity,
  type Validated,
} from "../src/core/OntologyAst.js";
import {
  MAX_PARSE_BUDGET_MS,
  decodeSchemaSnapshot,
  proposeLinks,
  serializeLinkProposalReview,
} from "../src/core/LinkProposals.js";

const isProxy = (): boolean => false;

function expectErr(
  result: Result_like,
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

// Structural alias to keep the helper signature light.
type Result_like =
  | { success: true; value: unknown }
  | { success: false; error: OntologyCodecError };

function entityDoc(): OntologyDocument {
  return {
    schema_version: "1.0",
    access: { roles: { admin: ["admin"] } },
    entities: [
      {
        name: "User",
        sensitivity_group: "public",
        identity_keys: ["uid"],
        properties: { uid: { type: "uuid" } },
      },
      {
        name: "Order",
        sensitivity_group: "public",
        identity_keys: ["oid"],
        properties: { oid: { type: "uuid" } },
      },
    ],
    links: [],
    kinetic_actions: [],
  };
}

function snapshotRaw(): Record<string, unknown> {
  return {
    source: "test-dump",
    tables: [
      {
        name: "User",
        columns: [
          { name: "uid", type: "uuid" },
          { name: "email", type: "string" },
        ],
        primary_key: ["uid"],
      },
      {
        name: "Order",
        columns: [
          { name: "oid", type: "uuid" },
          { name: "user_id", type: "uuid" },
        ],
        primary_key: ["oid"],
        foreign_keys: [
          { from_column: "user_id", to_table: "User", to_column: "uid" },
        ],
      },
    ],
  };
}

function decode(raw: unknown, now?: () => number) {
  return decodeSchemaSnapshot(raw, { isProxy, ...(now ? { now } : {}) });
}

function validOntology(): Validated<OntologyDocument> {
  return markValidated(entityDoc());
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe("LinkProposals", () => {
  it("decodes a snapshot, proposes declared_key and name_match links, and serialises a sorted review file", () => {
    const decoded = decode(snapshotRaw());
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const snapshot = decoded.value;

    const proposals = proposeLinks(validOntology(), snapshot);
    assert.equal(proposals.success, true);
    if (!proposals.success) return;
    // declared_key: Order.user_id -> User.id (score 1.0). name_match would be
    // the same pair, so it must MERGE into one proposal with both evidences.
    assert.equal(proposals.value.length, 1);
    const proposal = proposals.value[0];
    assert.equal(proposal.from, "Order");
    assert.equal(proposal.to, "User");
    assert.deepEqual(proposal.join, { from_field: "user_id", to_field: "uid" });
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.score, 1.0);
    assert.equal(proposal.evidence.length, 2);
    assert.deepEqual(
      proposal.evidence.map((e) => e.kind),
      ["declared_key", "name_match"],
    );

    const serialised = serializeLinkProposalReview(proposals.value);
    assert.equal(serialised.success, true);
    if (!serialised.success) return;
    const parsed = JSON.parse(serialised.value) as Record<string, unknown>;
    assert.equal(parsed.schema_version, "1.0");
    assert.equal(parsed.target, ".architecture/ontology.discovery-review.json");
    assert.equal(typeof parsed.data_only_notice, "string");
    assert.ok(Array.isArray(parsed.proposals));
  });

  it("does not propose a link for <entity>_id when the target declares no identity key", () => {
    // The target entity declares no identity keys and its table declares no
    // primary key: there is nothing to anchor `to_field` to, so the former
    // fallback to a guessed "id" column must not fire.
    const raw = snapshotRaw();
    delete (raw.tables as Record<string, unknown>[])[0].primary_key;
    delete (raw.tables as Record<string, unknown>[])[1].foreign_keys;
    const doc: OntologyDocument = {
      ...entityDoc(),
      entities: entityDoc().entities.map((e) =>
        e.name === "User" ? { ...e, identity_keys: [] } : e,
      ),
    };
    const decoded = decode(raw);
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const proposals = proposeLinks(markValidated(doc), decoded.value);
    assert.equal(proposals.success, true);
    if (!proposals.success) return;
    assert.equal(proposals.value.length, 0);
  });

  it("no_proposal_when_identity_keys_property_is_omitted", () => {
    // Same setup as the no-identity-key case above, but the target entity
    // object omits the `identity_keys` property entirely: the proposal
    // pass must treat it as empty (no crash on `declared.length`) and
    // return a successful Result with no proposals.
    const raw = snapshotRaw();
    delete (raw.tables as Record<string, unknown>[])[0].primary_key;
    delete (raw.tables as Record<string, unknown>[])[1].foreign_keys;
    const doc: OntologyDocument = {
      ...entityDoc(),
      entities: entityDoc().entities.map((e) =>
        e.name === "User"
          ? ({
              name: e.name,
              sensitivity_group: e.sensitivity_group,
              properties: e.properties,
            } as OntologyEntity)
          : e,
      ),
    };
    const decoded = decode(raw);
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const proposals = proposeLinks(markValidated(doc), decoded.value);
    assert.equal(proposals.success, true);
    if (!proposals.success) return;
    assert.equal(proposals.value.length, 0);
  });

  it("does not propose a link for <entity>_id when the target key is composite", () => {
    // Composite identity keys are ambiguous for a singular `_id` column:
    // exactly one declared field is required, otherwise no proposal.
    const raw = snapshotRaw();
    (raw.tables as Record<string, unknown>[])[0].primary_key = [
      "uid",
      "tenant",
    ];
    delete (raw.tables as Record<string, unknown>[])[1].foreign_keys;
    const doc: OntologyDocument = {
      ...entityDoc(),
      entities: entityDoc().entities.map((e) =>
        e.name === "User" ? { ...e, identity_keys: ["uid", "tenant"] } : e,
      ),
    };
    const decoded = decode(raw);
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const proposals = proposeLinks(markValidated(doc), decoded.value);
    assert.equal(proposals.success, true);
    if (!proposals.success) return;
    assert.equal(proposals.value.length, 0);
  });

  it("proposes a name_match link with score 0.75 when no foreign key declares it", () => {
    const raw = snapshotRaw();
    const orderTable = (raw.tables as Record<string, unknown>[])[1];
    delete orderTable.foreign_keys;
    const decoded = decode(raw);
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const proposals = proposeLinks(validOntology(), decoded.value);
    assert.equal(proposals.success, true);
    if (!proposals.success) return;
    assert.equal(proposals.value.length, 1);
    assert.equal(proposals.value[0].score, 0.75);
    assert.equal(proposals.value[0].evidence[0].kind, "name_match");
  });

  it("does not propose a name_match link already present in the ontology", () => {
    // Remove the declared foreign key so only the name_match path runs.
    const raw = snapshotRaw();
    delete (raw.tables as Record<string, unknown>[])[1].foreign_keys;
    const doc: OntologyDocument = {
      ...entityDoc(),
      links: [
        {
          name: "orders_user",
          from: "Order",
          to: "User",
          cardinality: "many_to_one",
          join: { from_field: "user_id", to_field: "uid" },
        },
      ],
    };
    const decoded = decode(raw);
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const proposals = proposeLinks(markValidated(doc), decoded.value);
    assert.equal(proposals.success, true);
    if (!proposals.success) return;
    assert.equal(proposals.value.length, 0);
  });

  // -------------------------------------------------------------------------
  // Refusals (HXO15 slice: no I/O ports — command/file/port rows removed per
  // the review addendum)
  // -------------------------------------------------------------------------

  it("refuses malformed discovery record with typed error", () => {
    const missingName = decode({ source: "s", tables: [{ columns: [] }] });
    expectErr(missingName, "MALFORMED_ONTOLOGY", "snapshot.tables[0].name");

    const missingColumns = decode({ source: "s", tables: [{ name: "User" }] });
    expectErr(
      missingColumns,
      "MALFORMED_ONTOLOGY",
      "snapshot.tables[0].columns",
    );

    const missingType = decode({
      source: "s",
      tables: [{ name: "User", columns: [{ name: "id" }] }],
    });
    expectErr(
      missingType,
      "MALFORMED_ONTOLOGY",
      "snapshot.tables[0].columns[0].type",
    );

    const badIdentifier = decode({
      source: "s",
      tables: [{ name: "1bad", columns: [] }],
    });
    expectErr(badIdentifier, "INVALID_IDENTIFIER", "snapshot.tables[0].name");
  });

  it("refuses non-array or sparse array in discovery input", () => {
    const nonArray = decode({ source: "s", tables: { notAnArray: true } });
    expectErr(nonArray, "MALFORMED_ONTOLOGY", "snapshot.tables");

    const sparse = decode({
      source: "s",
      tables: [{ name: "User", columns: [{ name: "id", type: "uuid" }] }],
    });
    assert.equal(sparse.success, true);
    if (!sparse.success) return;
    const hole = [sparse.value.value.tables[0]];
    Object.defineProperty(hole, "length", { value: 3 });
    const sparseResult = decode({ source: "s", tables: hole });
    expectErr(sparseResult, "HOSTILE_INPUT", "snapshot.tables");

    // Non-array `columns`.
    const nonArrayColumns = decode({
      source: "s",
      tables: [{ name: "User", columns: { notAnArray: true } }],
    });
    expectErr(
      nonArrayColumns,
      "MALFORMED_ONTOLOGY",
      "snapshot.tables[0].columns",
    );

    // Sparse `columns`.
    const sparseColumnsSource = decode({
      source: "s",
      tables: [{ name: "User", columns: [{ name: "id", type: "uuid" }] }],
    });
    assert.equal(sparseColumnsSource.success, true);
    if (!sparseColumnsSource.success) return;
    const sparseColumns = [
      (sparseColumnsSource.value.value.tables[0].columns as unknown[])[0],
    ];
    Object.defineProperty(sparseColumns, "length", { value: 2 });
    expectErr(
      decode({
        source: "s",
        tables: [{ name: "User", columns: sparseColumns }],
      }),
      "HOSTILE_INPUT",
      "snapshot.tables[0].columns",
    );

    // Non-array `primary_key`.
    const nonArrayPrimaryKey = decode({
      source: "s",
      tables: [
        {
          name: "User",
          columns: [{ name: "id", type: "uuid" }],
          primary_key: { notAnArray: true },
        },
      ],
    });
    expectErr(
      nonArrayPrimaryKey,
      "MALFORMED_ONTOLOGY",
      "snapshot.tables[0].primary_key",
    );

    // Sparse `primary_key`.
    const sparsePrimaryKey = ["uid"];
    Object.defineProperty(sparsePrimaryKey, "length", { value: 2 });
    expectErr(
      decode({
        source: "s",
        tables: [
          {
            name: "User",
            columns: [{ name: "id", type: "uuid" }],
            primary_key: sparsePrimaryKey,
          },
        ],
      }),
      "HOSTILE_INPUT",
      "snapshot.tables[0].primary_key",
    );

    // Non-array `foreign_keys`.
    const nonArrayForeignKeys = decode({
      source: "s",
      tables: [
        {
          name: "User",
          columns: [{ name: "id", type: "uuid" }],
          foreign_keys: { notAnArray: true },
        },
      ],
    });
    expectErr(
      nonArrayForeignKeys,
      "MALFORMED_ONTOLOGY",
      "snapshot.tables[0].foreign_keys",
    );

    // Sparse `foreign_keys`.
    const sparseForeignKeys = [
      { from_column: "a", to_table: "B", to_column: "c" },
    ];
    Object.defineProperty(sparseForeignKeys, "length", { value: 2 });
    expectErr(
      decode({
        source: "s",
        tables: [
          {
            name: "User",
            columns: [{ name: "id", type: "uuid" }],
            foreign_keys: sparseForeignKeys,
          },
        ],
      }),
      "HOSTILE_INPUT",
      "snapshot.tables[0].foreign_keys",
    );
  });

  it("refuses null root or required discovery field", () => {
    expectErr(decode(null), "MALFORMED_ONTOLOGY", "snapshot");
    expectErr(decode(undefined), "MALFORMED_ONTOLOGY", "snapshot");
    expectErr(decode({ tables: [] }), "MALFORMED_ONTOLOGY", "snapshot.source");
    expectErr(
      decode({
        source: "s",
        tables: [{ name: "User", columns: [{ type: "uuid" }] }],
      }),
      "MALFORMED_ONTOLOGY",
      "snapshot.tables[0].columns[0].name",
    );
  });

  it("refuses throwing getter and proxy trap without throwing", () => {
    // Accessor property: the getter is NEVER invoked, the read is refused.
    const withGetter: Record<string, unknown> = {};
    Object.defineProperty(withGetter, "source", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    withGetter.tables = [];
    const getterResult = decode(withGetter);
    expectErr(getterResult, "HOSTILE_INPUT", "snapshot.source");

    // Proxy: the fail-closed detector refuses before any reflection — the
    // gate now runs at the root own-key probe, before the first field read.
    const proxied = new Proxy({ source: "s", tables: [] }, {});
    const proxyResult = decodeSchemaSnapshot(proxied, {
      isProxy: (value) => value === proxied,
    });
    expectErr(proxyResult, "HOSTILE_INPUT", "snapshot");

    // Missing detector fails closed at the options boundary now.
    const noDetector = decodeSchemaSnapshot({ source: "s", tables: [] }, {});
    expectErr(noDetector, "HOSTILE_INPUT", "decodeSchemaSnapshot.options");
  });

  it("refuses discovery parse on timeout", () => {
    let calls = 0;
    const now = (): number => {
      calls += 1;
      return calls === 1 ? 0 : MAX_PARSE_BUDGET_MS + 1;
    };
    const result = decode(snapshotRaw(), now);
    expectErr(result, "BOUNDS_EXCEEDED", "timeout");
  });

  it("refuses discovery parse when the budget expires after the first table's columns", () => {
    // The clock exceeds the limit exactly at the first table's post-column
    // and post-key budget walls and stays within budget at every
    // table-loop check, so only one of these two walls can catch the
    // overrun: removing either wall still refuses, removing both lets the
    // decode succeed and fails the test.
    let calls = 0;
    const now = (): number => {
      calls += 1;
      // Call 1 is the start stamp; call 2 is the first table-loop check;
      // calls 3 and 4 are the post-column and post-key walls of the first
      // table.
      return calls === 3 || calls === 4 ? MAX_PARSE_BUDGET_MS + 1 : 0;
    };
    const result = decode(snapshotRaw(), now);
    expectErr(result, "BOUNDS_EXCEEDED", "timeout");
  });

  it("refuses discovery input when size or node budget is exhausted", () => {
    // 65 tables exceed MAX_DISCOVERY_TABLES = 64.
    const tooManyTables = decode({
      source: "s",
      tables: Array.from({ length: 65 }, (_, i) => ({
        name: `Table${i}`,
        columns: [],
      })),
    });
    expectErr(tooManyTables, "BOUNDS_EXCEEDED", "snapshot.tables");

    // 65 columns exceed MAX_COLUMNS_PER_TABLE = 64.
    const tooManyColumns = decode({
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
    });
    expectErr(tooManyColumns, "BOUNDS_EXCEEDED", "snapshot.tables[0].columns");

    // More distinct proposals than MAX_PROPOSALS = 128: 64 tables (within the
    // table bound), each linking to every lower-indexed entity via name_match
    // columns — 64*63/2 = 2016 distinct proposals.
    const entities: OntologyEntity[] = [];
    const tables: Record<string, unknown>[] = [];
    for (let i = 0; i < 64; i++) {
      entities.push({
        name: `E${i}`,
        sensitivity_group: "public",
        identity_keys: ["id"],
        properties: { id: { type: "uuid" } },
      });
      const columns: Record<string, unknown>[] = [{ name: "id", type: "uuid" }];
      for (let j = 0; j < i; j++) {
        columns.push({ name: `e${j}_id`, type: "uuid" });
      }
      tables.push({ name: `E${i}`, columns, primary_key: ["id"] });
    }
    const decoded = decode({ source: "s", tables });
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const proposals = proposeLinks(
      markValidated({ ...entityDoc(), entities }),
      decoded.value,
    );
    expectErr(proposals, "BOUNDS_EXCEEDED", "MAX_PROPOSALS");
  });

  it("refuses an own __proto__, constructor or prototype key on any snapshot object", () => {
    const polluted: Record<string, unknown> = { tables: [] };
    Object.defineProperty(polluted, "__proto__", {
      value: { hostile: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    // Plain `source` is fine, but the own __proto__ key is refused outright.
    polluted.source = "s";
    const result = decode(polluted);
    expectErr(result, "PROTOTYPE_POLLUTION", "snapshot");
  });

  it("refuses an own polluting key on the tables array", () => {
    const tables: unknown[] = [];
    Object.defineProperty(tables, "__proto__", {
      value: { hostile: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expectErr(
      decode({ source: "s", tables }),
      "PROTOTYPE_POLLUTION",
      "snapshot.tables",
    );
  });

  it("refuses an own polluting key on a columns array", () => {
    const columns: unknown[] = [{ name: "id", type: "uuid" }];
    Object.defineProperty(columns, "constructor", {
      value: { hostile: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expectErr(
      decode({ source: "s", tables: [{ name: "User", columns }] }),
      "PROTOTYPE_POLLUTION",
      "snapshot.tables[0].columns",
    );
  });

  it("refuses an own polluting key on a primary_key array", () => {
    const primary_key: unknown[] = ["uid"];
    Object.defineProperty(primary_key, "prototype", {
      value: { hostile: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expectErr(
      decode({
        source: "s",
        tables: [
          {
            name: "User",
            columns: [{ name: "id", type: "uuid" }],
            primary_key,
          },
        ],
      }),
      "PROTOTYPE_POLLUTION",
      "snapshot.tables[0].primary_key",
    );
  });

  it("refuses an own polluting key on a foreign_keys array", () => {
    const foreign_keys: unknown[] = [
      { from_column: "a", to_table: "B", to_column: "c" },
    ];
    Object.defineProperty(foreign_keys, "__proto__", {
      value: { hostile: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expectErr(
      decode({
        source: "s",
        tables: [
          {
            name: "User",
            columns: [{ name: "id", type: "uuid" }],
            foreign_keys,
          },
        ],
      }),
      "PROTOTYPE_POLLUTION",
      "snapshot.tables[0].foreign_keys",
    );
  });

  // -------------------------------------------------------------------------
  // Allowlist & sample-value exclusion
  // -------------------------------------------------------------------------

  it("ignores unknown keys (sample_values, rows, examples) and never leaks sentinels", () => {
    const SENTINEL = "SECRET-SAMPLE-VALUE-9f3a";
    const raw = snapshotRaw();
    (raw.tables as Record<string, unknown>[])[0].sample_values = {
      email: SENTINEL,
    };
    (raw.tables as Record<string, unknown>[])[0].rows = [[SENTINEL]];
    (raw.tables as Record<string, unknown>[])[1].examples = SENTINEL;
    raw.sample_values = SENTINEL;

    const decoded = decode(raw);
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const snapshotValue = decoded.value.value as unknown as Record<
      string,
      unknown
    >;
    assert.ok(!("sample_values" in snapshotValue));
    assert.ok(
      !("rows" in (snapshotValue.tables as Record<string, unknown>[])[0]),
    );
    assert.ok(
      !("examples" in (snapshotValue.tables as Record<string, unknown>[])[1]),
    );

    const proposals = proposeLinks(validOntology(), decoded.value);
    assert.equal(proposals.success, true);
    if (!proposals.success) return;
    const serialised = serializeLinkProposalReview(proposals.value);
    assert.equal(serialised.success, true);
    if (!serialised.success) return;
    assert.ok(!serialised.value.includes(SENTINEL));
    assert.ok(!JSON.stringify(proposals.value).includes(SENTINEL));
  });

  // -------------------------------------------------------------------------
  // Determinism / golden snapshots
  // -------------------------------------------------------------------------

  it("produces byte-identical review JSON for reversed table/column/key order", () => {
    const forward = decode(snapshotRaw());
    assert.equal(forward.success, true);
    if (!forward.success) return;
    const forwardProposals = proposeLinks(validOntology(), forward.value);
    assert.equal(forwardProposals.success, true);
    if (!forwardProposals.success) return;
    const forwardJson = serializeLinkProposalReview(forwardProposals.value);
    assert.equal(forwardJson.success, true);
    if (!forwardJson.success) return;

    const reversedRaw = snapshotRaw();
    const tables = (reversedRaw.tables as Record<string, unknown>[])
      .slice()
      .reverse();
    for (const table of tables) {
      table.columns = (table.columns as unknown[]).slice().reverse();
      if (Array.isArray(table.primary_key)) {
        table.primary_key = (table.primary_key as unknown[]).slice().reverse();
      }
      if (Array.isArray(table.foreign_keys)) {
        table.foreign_keys = (table.foreign_keys as unknown[])
          .slice()
          .reverse();
      }
    }
    reversedRaw.tables = tables;
    const reversed = decode(reversedRaw);
    assert.equal(reversed.success, true);
    if (!reversed.success) return;
    const reversedProposals = proposeLinks(validOntology(), reversed.value);
    assert.equal(reversedProposals.success, true);
    if (!reversedProposals.success) return;
    const reversedJson = serializeLinkProposalReview(reversedProposals.value);
    assert.equal(reversedJson.success, true);
    if (!reversedJson.success) return;

    assert.equal(reversedJson.value, forwardJson.value);
  });

  it("produces byte-identical review JSON with two foreign keys and a composite primary key in both orders", () => {
    const twoFkRaw = (): Record<string, unknown> => ({
      source: "order-dump",
      tables: [
        {
          name: "User",
          columns: [
            { name: "uid", type: "uuid" },
            { name: "org", type: "string" },
          ],
          primary_key: ["uid", "org"],
        },
        {
          name: "Order",
          columns: [
            { name: "user_id", type: "uuid" },
            { name: "uid", type: "uuid" },
          ],
          foreign_keys: [
            { from_column: "user_id", to_table: "User", to_column: "uid" },
            { from_column: "uid", to_table: "User", to_column: "uid" },
          ],
        },
      ],
    });

    const run = (raw: Record<string, unknown>): string | null => {
      const decoded = decode(raw);
      assert.equal(decoded.success, true);
      if (!decoded.success) return null;
      const proposals = proposeLinks(validOntology(), decoded.value);
      assert.equal(proposals.success, true);
      if (!proposals.success) return null;
      const json = serializeLinkProposalReview(proposals.value);
      assert.equal(json.success, true);
      if (!json.success) return null;
      return json.value;
    };

    const forwardJson = run(twoFkRaw());
    assert.ok(forwardJson !== null);

    const reversedRaw = twoFkRaw();
    const tables = (reversedRaw.tables as Record<string, unknown>[])
      .slice()
      .reverse();
    for (const table of tables) {
      table.columns = (table.columns as unknown[]).slice().reverse();
      if (Array.isArray(table.primary_key)) {
        table.primary_key = (table.primary_key as unknown[]).slice().reverse();
      }
      if (Array.isArray(table.foreign_keys)) {
        table.foreign_keys = (table.foreign_keys as unknown[])
          .slice()
          .reverse();
      }
    }
    reversedRaw.tables = tables;
    const reversedJson = run(reversedRaw);
    assert.ok(reversedJson !== null);

    assert.equal(reversedJson, forwardJson);
  });

  // -------------------------------------------------------------------------
  // HXO16: options validation hardening
  // -------------------------------------------------------------------------

  it("refuses null, undefined, non-object, and array options on decodeSchemaSnapshot", () => {
    const raw = snapshotRaw();
    expectErr(
      decodeSchemaSnapshot(raw, null as never),
      "HOSTILE_INPUT",
      "decodeSchemaSnapshot.options",
    );
    expectErr(
      decodeSchemaSnapshot(raw, undefined as never),
      "HOSTILE_INPUT",
      "decodeSchemaSnapshot.options",
    );
    expectErr(
      decodeSchemaSnapshot(raw, 42 as never),
      "HOSTILE_INPUT",
      "decodeSchemaSnapshot.options",
    );
    expectErr(
      decodeSchemaSnapshot(raw, [] as never),
      "HOSTILE_INPUT",
      "decodeSchemaSnapshot.options",
    );
  });

  it("refuses null, non-object, and array options on proposeLinks", () => {
    const decoded = decode(snapshotRaw());
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const snapshot = decoded.value;
    expectErr(
      proposeLinks(validOntology(), snapshot, null as never),
      "HOSTILE_INPUT",
      "proposeLinks.options",
    );
    expectErr(
      proposeLinks(validOntology(), snapshot, 42 as never),
      "HOSTILE_INPUT",
      "proposeLinks.options",
    );
    expectErr(
      proposeLinks(validOntology(), snapshot, [] as never),
      "HOSTILE_INPUT",
      "proposeLinks.options",
    );
  });

  it("refuses throwing getter on options.isProxy in decodeSchemaSnapshot", () => {
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "isProxy", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    expectErr(
      decodeSchemaSnapshot(snapshotRaw(), hostile as never),
      "HOSTILE_INPUT",
      "decodeSchemaSnapshot.options",
    );
  });

  it("refuses throwing getter on options.now in proposeLinks", () => {
    const decoded = decode(snapshotRaw());
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "now", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    expectErr(
      proposeLinks(validOntology(), decoded.value, hostile as never),
      "HOSTILE_INPUT",
      "proposeLinks.options",
    );
  });

  it("refuses non-function options.now in proposeLinks", () => {
    const decoded = decode(snapshotRaw());
    assert.equal(decoded.success, true);
    if (!decoded.success) return;
    expectErr(
      proposeLinks(validOntology(), decoded.value, { now: 42 as never }),
      "HOSTILE_INPUT",
      "proposeLinks.options",
    );
  });

  it("refuses a throwing injected clock in decodeSchemaSnapshot", () => {
    const result = decode(snapshotRaw(), () => {
      throw new Error("clock boom");
    });
    expectErr(result, "HOSTILE_INPUT", "timeout");
  });
});
