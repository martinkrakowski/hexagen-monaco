// packages/ontology/__tests__/SourceChangeDetection.test.ts
//
// HXO16: golden diff tests, provenance matching, deterministic serialisation,
// and the refusal contract for the pure core SourceChangeDetection module.

import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
  markValidated,
  OntologyCodecError,
  type OntologyDocument,
  type Validated,
} from "../src/core/OntologyAst.js";
import { decodeSchemaSnapshot } from "../src/core/LinkProposals.js";
import {
  detectSourceChanges,
  MAX_SOURCE_CHANGES,
  MAX_SOURCE_DIFF_BUDGET_MS,
  serializeSourceChangeReport,
} from "../src/core/SourceChangeDetection.js";

const isProxy = (): boolean => false;

type Result_like =
  | { success: true; value: unknown }
  | { success: false; error: OntologyCodecError };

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

function entity(
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    sensitivity_group: "public",
    identity_keys: [`${name.slice(0, 1).toLowerCase()}id`],
    properties: { [`${name.slice(0, 1).toLowerCase()}id`]: { type: "uuid" } },
    ...extra,
  };
}

function ontologyDoc(): OntologyDocument {
  return {
    schema_version: "1.0",
    access: { roles: { admin: ["admin"] } },
    entities: [
      entity("User", {
        structured_provenance: [
          { connector: "test-dump", table: "User", key_column: "uid" },
        ],
      }),
      entity("Order", { provenance: ["test-dump:Order"] }),
    ],
    links: [
      {
        name: "user_orders",
        from: "User",
        to: "Order",
        cardinality: "one_to_many",
        join: { from_field: "uid", to_field: "user_id" },
      },
    ],
    kinetic_actions: [
      {
        name: "create_order",
        bounded_context: "shop",
        target: "Order",
        allowed_roles: ["admin"],
        payload: {},
        invariants: [],
      },
    ],
  } as never;
}

function table(
  name: string,
  columns: [string, string][],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    columns: columns.map(([columnName, type]) => ({ name: columnName, type })),
    ...extra,
  };
}

function beforeRaw(): Record<string, unknown> {
  return {
    source: "test-dump",
    tables: [
      table(
        "User",
        [
          ["uid", "uuid"],
          ["email", "string"],
        ],
        { primary_key: ["uid"] },
      ),
      table(
        "Order",
        [
          ["oid", "uuid"],
          ["user_id", "uuid"],
        ],
        {
          primary_key: ["oid"],
          foreign_keys: [
            { from_column: "user_id", to_table: "User", to_column: "uid" },
          ],
        },
      ),
      table("Legacy", [["id", "int"]], { primary_key: ["id"] }),
    ],
  };
}

function afterRaw(): Record<string, unknown> {
  return {
    source: "test-dump",
    tables: [
      table(
        "User",
        [
          ["uid", "uuid"],
          ["email", "text"],
          ["phone", "string"],
        ],
        { primary_key: ["uid", "email"] },
      ),
      table(
        "Order",
        [
          ["oid", "uuid"],
          ["user_id", "uuid"],
        ],
        {
          primary_key: ["oid"],
          foreign_keys: [
            { from_column: "user_id", to_table: "User", to_column: "uid" },
            { from_column: "oid", to_table: "Meta", to_column: "mid" },
          ],
        },
      ),
      table("Audit", [["id", "int"]], { primary_key: ["id"] }),
    ],
  };
}

function decode(raw: unknown): Validated<Record<string, unknown>> {
  const result = decodeSchemaSnapshot(raw, { isProxy });
  assert.equal(
    result.success,
    true,
    `decode failed: ${JSON.stringify(result)}`,
  );
  if (!result.success) throw new Error("unreachable");
  return result.value as never;
}

function detect(
  before: unknown,
  after: unknown,
  ontology?: OntologyDocument,
  now?: () => number,
) {
  return detectSourceChanges(
    markValidated(ontology ?? ontologyDoc()),
    decode(before) as never,
    decode(after) as never,
    { isProxy, ...(now ? { now } : {}) },
  );
}

// ---------------------------------------------------------------------------
// Golden diff + provenance matching
// ---------------------------------------------------------------------------

describe("SourceChangeDetection", () => {
  it("diffs tables, columns, primary keys, and foreign keys with sorted, deterministic changes", () => {
    const result = detect(beforeRaw(), afterRaw());
    assert.equal(result.success, true);
    if (!result.success) return;
    const report = result.value;
    assert.equal(report.status, "changed");
    assert.equal(report.before_source, "test-dump");
    assert.equal(report.after_source, "test-dump");
    assert.deepEqual(
      report.changes.map((c) => [c.kind, c.table, c.column ?? null]),
      [
        ["column_added", "User", "phone"],
        ["column_type_changed", "User", "email"],
        ["foreign_key_added", "Order", "oid"],
        ["primary_key_changed", "User", null],
        ["table_added", "Audit", null],
        ["table_removed", "Legacy", null],
      ],
    );
    const typeChange = report.changes.find(
      (c) => c.kind === "column_type_changed",
    );
    assert.equal(typeChange?.before_type, "string");
    assert.equal(typeChange?.after_type, "text");
  });

  it("matches entities via structured_provenance first and provenance string fallback", () => {
    const result = detect(beforeRaw(), afterRaw());
    assert.equal(result.success, true);
    if (!result.success) return;
    const report = result.value;
    assert.deepEqual(
      report.affected_entities.map((e) => [
        e.name,
        e.match_kind,
        e.provenance_refs,
      ]),
      [
        ["Order", "provenance_string", ["test-dump:Order"]],
        ["User", "structured_provenance", ["test-dump:User:uid"]],
      ],
    );
    const user = report.affected_entities.find((e) => e.name === "User");
    assert.deepEqual(user?.change_kinds, [
      "column_added",
      "column_type_changed",
      "primary_key_changed",
    ]);
    const order = report.affected_entities.find((e) => e.name === "Order");
    assert.deepEqual(order?.change_kinds, ["foreign_key_added"]);
  });

  it("collects affected links and kinetic actions via affected entities", () => {
    const result = detect(beforeRaw(), afterRaw());
    assert.equal(result.success, true);
    if (!result.success) return;
    const report = result.value;
    assert.deepEqual(report.affected_links, [
      { name: "user_orders", via_entity: "User" },
    ]);
    assert.deepEqual(report.affected_kinetic_actions, [
      { name: "create_order", via_entity: "Order" },
    ]);
  });

  it("matches a provenance string in the `${source}.${table}` form", () => {
    const ontology = ontologyDoc();
    const entities = ontology.entities as unknown as Record<string, unknown>[];
    entities[1] = entity("Order", { provenance: ["test-dump.Order"] });
    const result = detect(beforeRaw(), afterRaw(), ontology);
    assert.equal(result.success, true);
    if (!result.success) return;
    const order = result.value.affected_entities.find(
      (e) => e.name === "Order",
    );
    assert.equal(order?.match_kind, "provenance_string");
    assert.deepEqual(order?.provenance_refs, ["test-dump.Order"]);
  });

  it("reports unchanged status with empty collections for identical snapshots", () => {
    const result = detect(beforeRaw(), beforeRaw());
    assert.equal(result.success, true);
    if (!result.success) return;
    const report = result.value;
    assert.equal(report.status, "unchanged");
    assert.equal(report.changes.length, 0);
    assert.equal(report.affected_entities.length, 0);
    assert.equal(report.affected_links.length, 0);
    assert.equal(report.affected_kinetic_actions.length, 0);
  });

  it("serialises byte-identical JSON for reversed input order", () => {
    const run = (raw: unknown): string | null => {
      const result = detect(beforeRaw(), raw);
      if (!result.success) return null;
      const json = serializeSourceChangeReport(result.value, { isProxy });
      assert.equal(json.success, true);
      if (!json.success) return null;
      return json.value;
    };
    const forwardJson = run(afterRaw());
    assert.ok(forwardJson !== null);

    const reversedRaw = afterRaw();
    const tables = (reversedRaw.tables as Record<string, unknown>[])
      .slice()
      .reverse();
    for (const t of tables) {
      t.columns = (t.columns as unknown[]).slice().reverse();
      if (Array.isArray(t.primary_key)) {
        t.primary_key = (t.primary_key as unknown[]).slice().reverse();
      }
      if (Array.isArray(t.foreign_keys)) {
        t.foreign_keys = (t.foreign_keys as unknown[]).slice().reverse();
      }
    }
    reversedRaw.tables = tables;
    const reversedJson = run(reversedRaw);
    assert.ok(reversedJson !== null);

    assert.equal(reversedJson, forwardJson);
  });

  it("never leaks sample values into the report or error messages", () => {
    const raw = afterRaw();
    const firstTable = (raw.tables as Record<string, unknown>[])[0];
    firstTable.sample_values = ["SECRETSAMPLE", "TOPSECRET"];
    const result = detect(beforeRaw(), raw);
    assert.equal(result.success, true);
    if (!result.success) return;
    const json = serializeSourceChangeReport(result.value, { isProxy });
    assert.equal(json.success, true);
    if (!json.success) return;
    assert.ok(!json.value.includes("SECRETSAMPLE"));
    assert.ok(!json.value.includes("TOPSECRET"));
  });

  // -------------------------------------------------------------------------
  // Refusals
  // -------------------------------------------------------------------------

  it("refuses null, undefined, non-object, and array options on detectSourceChanges", () => {
    const before = decode(beforeRaw());
    const after = decode(afterRaw());
    for (const bad of [null, undefined, 42, []]) {
      expectErr(
        detectSourceChanges(
          markValidated(ontologyDoc()),
          before as never,
          after as never,
          bad as never,
        ),
        "HOSTILE_INPUT",
        "detectSourceChanges.options",
      );
    }
  });

  it("refuses null, non-object, and array options on serializeSourceChangeReport", () => {
    const report = {
      schema_version: "1.0",
      status: "unchanged",
      before_source: "a",
      after_source: "a",
      changes: [],
      affected_entities: [],
      affected_links: [],
      affected_kinetic_actions: [],
    };
    for (const bad of [null, 42, []]) {
      expectErr(
        serializeSourceChangeReport(report as never, bad as never),
        "HOSTILE_INPUT",
        "serializeSourceChangeReport.options",
      );
    }
  });

  it("refuses throwing getter on options.isProxy in detectSourceChanges", () => {
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "isProxy", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        decode(beforeRaw()) as never,
        decode(afterRaw()) as never,
        hostile as never,
      ),
      "HOSTILE_INPUT",
      "detectSourceChanges.options",
    );
  });

  it("refuses throwing getter on options.isProxy in serializeSourceChangeReport", () => {
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "isProxy", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    expectErr(
      serializeSourceChangeReport(
        {
          schema_version: "1.0",
          status: "unchanged",
          before_source: "a",
          after_source: "a",
          changes: [],
          affected_entities: [],
          affected_links: [],
          affected_kinetic_actions: [],
        } as never,
        hostile as never,
      ),
      "HOSTILE_INPUT",
      "serializeSourceChangeReport.options",
    );
  });

  it("refuses non-function options.now in detectSourceChanges", () => {
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        decode(beforeRaw()) as never,
        decode(afterRaw()) as never,
        { isProxy, now: 42 as never },
      ),
      "HOSTILE_INPUT",
      "detectSourceChanges.options",
    );
  });

  it("refuses Proxy snapshot or ontology in detectSourceChanges", () => {
    const proxiedOntology = new Proxy(markValidated(ontologyDoc()), {});
    const proxiedSnapshot = new Proxy(decode(beforeRaw()), {});
    const isProxyOf = (value: unknown): boolean =>
      value === proxiedOntology || value === proxiedSnapshot;
    const detector = { isProxy: isProxyOf };
    const after = decode(afterRaw());
    expectErr(
      detectSourceChanges(
        proxiedOntology as never,
        decode(beforeRaw()) as never,
        after as never,
        detector as never,
      ),
      "HOSTILE_INPUT",
      "ontology",
    );
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        proxiedSnapshot as never,
        after as never,
        detector as never,
      ),
      "HOSTILE_INPUT",
      "before",
    );
  });

  it("refuses throwing isProxy detector in detectSourceChanges", () => {
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        decode(beforeRaw()) as never,
        decode(afterRaw()) as never,
        {
          isProxy: () => {
            throw new Error("detector boom");
          },
        },
      ),
      "HOSTILE_INPUT",
      "ontology",
    );
  });

  it("refuses unvalidated or null ontology/snapshots in detectSourceChanges", () => {
    const before = decode(beforeRaw());
    const after = decode(afterRaw());
    // Null ontology.
    expectErr(
      detectSourceChanges(null as never, before as never, after as never, {
        isProxy,
      }),
      "HOSTILE_INPUT",
      "ontology",
    );
    // Wrapper without the validated brand.
    expectErr(
      detectSourceChanges(
        { value: ontologyDoc() } as never,
        before as never,
        after as never,
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "ontology",
    );
    // Null snapshot.
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        null as never,
        after as never,
        { isProxy },
      ),
      "HOSTILE_INPUT",
      "before",
    );
  });

  it("refuses non-array tables in detectSourceChanges", () => {
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        markValidated({ source: "s", tables: {} }) as never,
        decode(afterRaw()) as never,
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "before.tables",
    );
    // Missing tables entirely.
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        markValidated({ source: "s" }) as never,
        decode(afterRaw()) as never,
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "before.tables",
    );
  });

  it("refuses null or malformed report in serializeSourceChangeReport", () => {
    expectErr(
      serializeSourceChangeReport(null as never, { isProxy }),
      "HOSTILE_INPUT",
      "report",
    );
    expectErr(
      serializeSourceChangeReport({} as never, { isProxy }),
      "MALFORMED_ONTOLOGY",
      "report.schema_version",
    );
  });

  it("refuses prototype-polluting keys on options or inputs in detectSourceChanges", () => {
    const before = decode(beforeRaw());
    const after = decode(afterRaw());
    // Polluting key on the options bag.
    const hostileOptions: Record<string, unknown> = { isProxy };
    Object.defineProperty(hostileOptions, "__proto__", {
      value: {},
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        before as never,
        after as never,
        hostileOptions as never,
      ),
      "PROTOTYPE_POLLUTION",
      "detectSourceChanges.options",
    );
    // Polluting key on a snapshot input.
    const polluting = { source: "s", tables: [] };
    Object.defineProperty(polluting, "constructor", {
      value: {},
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        markValidated(polluting) as never,
        after as never,
        { isProxy },
      ),
      "PROTOTYPE_POLLUTION",
      "before",
    );
  });

  it("refuses exhausted time budget in detectSourceChanges", () => {
    let calls = 0;
    const now = (): number => {
      calls += 1;
      return calls === 1 ? 0 : MAX_SOURCE_DIFF_BUDGET_MS + 1;
    };
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        decode(beforeRaw()) as never,
        decode(afterRaw()) as never,
        { isProxy, now },
      ),
      "BOUNDS_EXCEEDED",
      "detectSourceChanges",
    );
  });

  it("refuses exceeding MAX_SOURCE_CHANGES in detectSourceChanges", () => {
    const tableCount = 64;
    const columnsPerTable = 5;
    assert.ok(tableCount * columnsPerTable > MAX_SOURCE_CHANGES);
    const beforeTables: Record<string, unknown>[] = [];
    const afterTables: Record<string, unknown>[] = [];
    for (let i = 0; i < tableCount; i++) {
      beforeTables.push(table(`t${i}`, []));
      afterTables.push(
        table(
          `t${i}`,
          Array.from(
            { length: columnsPerTable },
            (_, j) => [`c${j}`, "int"] as [string, string],
          ),
        ),
      );
    }
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        decode({ source: "s", tables: beforeTables }) as never,
        decode({ source: "s", tables: afterTables }) as never,
        { isProxy },
      ),
      "BOUNDS_EXCEEDED",
      "detectSourceChanges.changes",
    );
  });

  it("refuses a throwing injected clock in detectSourceChanges", () => {
    expectErr(
      detectSourceChanges(
        markValidated(ontologyDoc()),
        decode(beforeRaw()) as never,
        decode(afterRaw()) as never,
        {
          isProxy,
          now: () => {
            throw new Error("clock boom");
          },
        },
      ),
      "HOSTILE_INPUT",
      "timeout",
    );
  });
});
