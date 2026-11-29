// packages/ontology/__tests__/OntologyMigration.test.ts
//
// HXO9: ontology schema-version diff and PostgreSQL migration emission.
// Golden snapshot, byte stability, declared-id primary-key handling, SQL
// literal escaping, authorised destructive drops, and every fail-closed
// refusal path. Each title states what the test asserts; each refusal test
// pins the SPECIFIC error code of its hostile path.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import {
  MAX_ENTITIES,
  MAX_FIELDS_PER_ENTITY,
  OntologyCodecError,
  diffOntologyMigrations,
  sqlStringLiteral,
  type OntologyDocument,
  type OntologyPropertyType,
  type OntologyMigrationOptions,
  type Validated,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

const MIGRATION_SNAPSHOT_URL = new URL(
  "./snapshots/customer-project-v1-to-v2.migration.sql.snap",
  import.meta.url,
);

function expectErr(
  result: { success: boolean; error?: unknown },
  code: string,
): OntologyCodecError {
  expect(result.success).toBe(false);
  const error = result.error as OntologyCodecError;
  expect(error).toBeInstanceOf(OntologyCodecError);
  expect(error.code).toBe(code);
  return error;
}

/** Re-orders every object's keys (reversed) and every array (reversed) —
 * byte-stable emission must be insensitive to this permutation. */
function reverseKeyOrder(value: unknown): unknown {
  if (Array.isArray(value)) {
    return [...value].reverse().map(reverseKeyOrder);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .reverse()
        .map(([k, v]) => [k, reverseKeyOrder(v)]),
    );
  }
  return value;
}

function entityDoc(entities: OntologyDocument["entities"]): OntologyDocument {
  return {
    schema_version: "1.0",
    access: { roles: { owner: ["general"] } },
    entities,
    links: [],
    kinetic_actions: [],
  };
}

function minimalEntity(
  name: string,
  properties: Record<
    string,
    { type: OntologyPropertyType; enum_values?: string[] }
  >,
  identityKeys: string[] = [],
) {
  return {
    name,
    sensitivity_group: "general",
    identity_keys: identityKeys,
    properties,
  };
}

/** Wrap a RAW OntologyDocument in the `Validated` brand (test-side stand-in
 * for the boundary codec's decoder output). */
function validated(doc: OntologyDocument): Validated<OntologyDocument> {
  return markValidated(doc);
}

/** Typed happy-path call. */
function diff(
  from: OntologyDocument,
  to: OntologyDocument,
  options?: Partial<OntologyMigrationOptions>,
) {
  return diffOntologyMigrations(validated(from), validated(to), {
    isProxy: types.isProxy,
    ...options,
  });
}

/** Untyped call for hostile-input tests (bad brands, nulls, bad options). */
function diffRaw(
  from: unknown,
  to: unknown,
  options: unknown,
): ReturnType<typeof diffOntologyMigrations> {
  return diffOntologyMigrations(
    from as Validated<OntologyDocument>,
    to as Validated<OntologyDocument>,
    options as OntologyMigrationOptions,
  );
}

// ---------------------------------------------------------------------------
// Golden fixtures: Customer/Project v1 -> v2
// ---------------------------------------------------------------------------

const CUSTOMER_V1 = minimalEntity(
  "Customer",
  {
    id: { type: "uuid" },
    email: { type: "string" },
    display_name: { type: "string" },
    is_active: { type: "boolean" },
  },
  ["email"],
);
const PROJECT_V1 = minimalEntity(
  "Project",
  {
    id: { type: "uuid" },
    project_code: { type: "string" },
    title: { type: "string" },
    status: { type: "enum", enum_values: ["open", "closed"] },
    budget: { type: "number" },
  },
  ["project_code"],
);
const INVOICE_V2 = minimalEntity(
  "Invoice",
  {
    id: { type: "uuid" },
    invoice_number: { type: "string" },
    taxRegion: { type: "enum", enum_values: ["reduced", "standard", "zero"] },
  },
  ["invoice_number"],
);
const CUSTOMER_V2 = minimalEntity(
  "Customer",
  {
    id: { type: "uuid" },
    email: { type: "string" },
    display_name: { type: "string" },
    is_active: { type: "boolean" },
    credit_limit: { type: "number" },
  },
  ["email"],
);

const FROM_V1 = entityDoc([CUSTOMER_V1, PROJECT_V1]);
const TO_V2 = entityDoc([CUSTOMER_V2, PROJECT_V1, INVOICE_V2]);

// ---------------------------------------------------------------------------
// Positive emission
// ---------------------------------------------------------------------------

describe("OntologyMigration — positive emission", () => {
  it("migration_matches_golden_snapshot", () => {
    const result = diff(FROM_V1, TO_V2);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.files).toHaveLength(1);
    const file = result.value.files[0]!;
    expect(file.path).toBe("migrations/0001_ontology_diff.sql");
    expect(file.content).toBe(readFileSync(MIGRATION_SNAPSHOT_URL, "utf8"));
    // The change list mirrors the SQL deterministically.
    expect(result.value.changes).toEqual([
      {
        kind: "add_field",
        entity: "Customer",
        tableId: "customer",
        field: "credit_limit",
        destructive: false,
      },
      {
        kind: "add_entity",
        entity: "Invoice",
        tableId: "invoice",
        destructive: false,
      },
    ]);
  });

  it("reversed_input_key_and_array_order_produces_identical_sql", () => {
    const forward = diff(FROM_V1, TO_V2);
    expect(forward.success).toBe(true);
    const reversedFrom = markValidated(
      reverseKeyOrder(FROM_V1) as OntologyDocument,
    );
    const reversedTo = markValidated(
      reverseKeyOrder(TO_V2) as OntologyDocument,
    );
    const reversed = diffOntologyMigrations(reversedFrom, reversedTo, {
      isProxy: types.isProxy,
    });
    expect(reversed.success).toBe(true);
    if (!forward.success || !reversed.success) return;
    expect(reversed.value.files[0]!.content).toBe(
      forward.value.files[0]!.content,
    );
    expect(reversed.value.changes).toEqual(forward.value.changes);
  });

  it("declared_id_primary_key_is_emitted_once_and_skipped_in_the_property_loop", () => {
    // A NEWLY ADDED entity with a declared `id`: the id is emitted once as
    // the PRIMARY KEY and the ordinary property loop skips it.
    const to = entityDoc([
      minimalEntity("Widget", {
        id: { type: "uuid" },
        name: { type: "string" },
        label: { type: "string" },
      }),
    ]);
    const result = diff(entityDoc([]), to);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const content = result.value.files[0]!.content;
    // The declared `id` is the PRIMARY KEY ...
    expect(content).toContain('CREATE TABLE "widget" (');
    expect(content).toContain('  "id" uuid PRIMARY KEY,');
    // ... and the ordinary property loop did NOT emit a duplicate id column.
    expect(content).not.toContain('  "id" uuid NOT NULL');
    expect(content.match(/"id" uuid PRIMARY KEY/g)).toHaveLength(1);
  });

  it("undeclared_id_falls_back_to_gen_random_uuid", () => {
    const result = diff(
      entityDoc([]),
      entityDoc([minimalEntity("Widget", { name: { type: "string" } })]),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.files[0]!.content).toContain(
      '  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),',
    );
  });

  it("sqlStringLiteral_escapes_single_quotes_and_the_enum_type_uses_snake_case_naming", () => {
    // The helper itself: single quotes doubled, everything else untouched.
    expect(sqlStringLiteral("O'Brien")).toBe("'O''Brien'");
    expect(sqlStringLiteral("plain")).toBe("'plain'");
    // The emitter naming: a camelCase property maps through snakeCase —
    // never the raw property name — for the enum type identifier.
    const to = entityDoc([
      minimalEntity("Ticket", {
        priorityTier: {
          type: "enum",
          enum_values: ["O'Brien's choice", "low"],
        },
      }),
    ]);
    const result = diff(entityDoc([]), to);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const content = result.value.files[0]!.content;
    expect(content).toContain(
      `CREATE TYPE "ticket_priority_tier_enum" AS ENUM ('O''Brien''s choice', 'low');`,
    );
    expect(content).not.toContain("priorityTier_enum");
  });

  it("authorised_drop_entity_and_drop_field_emit_DROP_TABLE_and_DROP_COLUMN", () => {
    const from = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        email: { type: "string" },
        legacy_flag: { type: "boolean" },
      }),
      minimalEntity("Archive", { id: { type: "uuid" } }),
    ]);
    const to = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        email: { type: "string" },
      }),
    ]);
    const result = diff(from, to, {
      allowDestructive: [
        { entity: "Archive" },
        { entity: "Customer", field: "legacy_flag" },
      ],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const content = result.value.files[0]!.content;
    expect(content).toContain('DROP TABLE "archive";');
    expect(content).toContain(
      'ALTER TABLE "customer" DROP COLUMN "legacy_flag";',
    );
    expect(result.value.changes).toEqual([
      {
        kind: "drop_entity",
        entity: "Archive",
        tableId: "archive",
        destructive: true,
      },
      {
        kind: "drop_field",
        entity: "Customer",
        tableId: "customer",
        field: "legacy_flag",
        destructive: true,
      },
    ]);
  });

  it("empty_diff_produces_no_schema_changes_and_empty_changes_list", () => {
    const result = diff(FROM_V1, FROM_V1);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.changes).toEqual([]);
    expect(result.value.files[0]!.content).toBe(
      "-- GENERATED by @hexagen/ontology OntologyMigration — do not edit.\n-- No schema changes.\n",
    );
  });
});

// ---------------------------------------------------------------------------
// Refusals — every failure path returns err(OntologyCodecError), never throws
// ---------------------------------------------------------------------------

describe("OntologyMigration — refusals", () => {
  it("refuses missing or non-function isProxy detector", () => {
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), {}),
      "HOSTILE_INPUT",
    );
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), {
        isProxy: "not-a-function",
      }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses Proxy inputs and throwing isProxy detector", () => {
    const proxyDoc = new Proxy(
      entityDoc([CUSTOMER_V1]),
      {},
    ) as OntologyDocument;
    expectErr(
      diffRaw(validated(proxyDoc), validated(TO_V2), {
        isProxy: types.isProxy,
      }),
      "HOSTILE_INPUT",
    );
    const proxyOptions = new Proxy(
      { isProxy: types.isProxy },
      {},
    ) as unknown as Record<string, unknown>;
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), proxyOptions),
      "HOSTILE_INPUT",
    );
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), {
        isProxy: () => {
          throw new Error("detector exploded");
        },
      }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses unbranded raw OntologyDocument", () => {
    expectErr(
      diffRaw(FROM_V1, validated(TO_V2), { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses null documents, options, and nested null nodes", () => {
    expectErr(
      diffRaw(null, validated(TO_V2), { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), null),
      "HOSTILE_INPUT",
    );
    const brokenEntity = {
      name: "Broken",
      sensitivity_group: "general",
      identity_keys: [],
      properties: { email: null },
    } as unknown as OntologyDocument["entities"][number];
    const nestedNull = markValidated(
      entityDoc([brokenEntity]) as unknown as OntologyDocument,
    );
    expectErr(
      diffRaw(nestedNull, validated(TO_V2), { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses accessor properties and throwing getters without invoking them", () => {
    // A throwing getter on the AST is refused by its DESCRIPTOR — the
    // getter body would throw if it were ever invoked.
    const hostile = entityDoc([CUSTOMER_V1]);
    Object.defineProperty(hostile, "entities", {
      get() {
        throw new Error("getter must never be invoked");
      },
      enumerable: true,
    });
    expectErr(
      diffRaw(
        markValidated(hostile as unknown as OntologyDocument),
        validated(TO_V2),
        { isProxy: types.isProxy },
      ),
      "HOSTILE_INPUT",
    );
    // An accessor `isProxy` on options is likewise refused unread.
    const accessorOptions: Record<string, unknown> = {};
    Object.defineProperty(accessorOptions, "isProxy", {
      get() {
        throw new Error("getter must never be invoked");
      },
      enumerable: true,
    });
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), accessorOptions),
      "HOSTILE_INPUT",
    );
  });

  it("refuses prototype-polluting keys", () => {
    const polluted = JSON.parse(
      '{"schema_version":"1.0","access":{"roles":{}},"entities":[],"links":[],"kinetic_actions":[],"__proto__":{}}',
    ) as unknown as OntologyDocument;
    expectErr(
      diffRaw(markValidated(polluted), validated(TO_V2), {
        isProxy: types.isProxy,
      }),
      "PROTOTYPE_POLLUTION",
    );
    // Also on an allowDestructive entry (nested under options).
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), {
        isProxy: types.isProxy,
        allowDestructive: JSON.parse('[{"entity":"X","__proto__":{}}]'),
      }),
      "PROTOTYPE_POLLUTION",
    );
  });

  it("refuses non-array or sparse allowDestructive", () => {
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), {
        isProxy: types.isProxy,
        allowDestructive: {},
      }),
      "MALFORMED_ONTOLOGY",
    );
    const sparse: Array<{ entity: string }> = new Array(2);
    sparse[1] = { entity: "Archive" };
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), {
        isProxy: types.isProxy,
        allowDestructive: sparse,
      }),
      "MALFORMED_ONTOLOGY",
    );
  });

  it("refuses malformed AST or allowDestructive records", () => {
    const badVersion = markValidated({
      ...FROM_V1,
      schema_version: "2.0",
    } as unknown as OntologyDocument);
    expectErr(
      diffRaw(badVersion, validated(TO_V2), { isProxy: types.isProxy }),
      "MALFORMED_ONTOLOGY",
    );
    const missingLinks = markValidated({
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [],
      kinetic_actions: [],
    } as unknown as OntologyDocument);
    expectErr(
      diffRaw(validated(FROM_V1), missingLinks, { isProxy: types.isProxy }),
      "MALFORMED_ONTOLOGY",
    );
    // Invalid allowDestructive entries: non-string entity, missing entity,
    // and an unexpected extra key.
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), {
        isProxy: types.isProxy,
        allowDestructive: [{ entity: 42 }],
      }),
      "MALFORMED_ONTOLOGY",
    );
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), {
        isProxy: types.isProxy,
        allowDestructive: [{ field: "x" }],
      }),
      "MALFORMED_ONTOLOGY",
    );
    expectErr(
      diffRaw(validated(FROM_V1), validated(TO_V2), {
        isProxy: types.isProxy,
        allowDestructive: [{ entity: "X", extra: true }],
      }),
      "MALFORMED_ONTOLOGY",
    );
  });

  it("refuses documents exceeding node or entity bounds", () => {
    // Entity bound: MAX_ENTITIES + 1 entities (each small enough to pass the
    // node walk) is refused with BOUNDS_EXCEEDED at the entity-count gate.
    const many = Array.from({ length: MAX_ENTITIES + 1 }, (_, i) =>
      minimalEntity(`Entity${i}Z`, { name: { type: "string" } }),
    );
    const entityBound = diff(entityDoc(many), entityDoc([]));
    const errEntities = expectErr(entityBound, "BOUNDS_EXCEEDED");
    expect(errEntities.message).toContain("MAX_ENTITIES");
    // Node bound: 64 entities x 40 properties exceeds MAX_SERIALIZE_NODES
    // during the hostile walk — before the entity-count gate.
    const heavy = Array.from({ length: MAX_ENTITIES }, (_, i) =>
      minimalEntity(
        `Heavy${i}Z`,
        Object.fromEntries(
          Array.from({ length: 40 }, (_, j) => [
            `field_${j}x`,
            { type: "string" as const },
          ]),
        ),
      ),
    );
    const nodeBound = diff(entityDoc(heavy), entityDoc([]));
    const errNodes = expectErr(nodeBound, "BOUNDS_EXCEEDED");
    expect(errNodes.message).toContain("MAX_SERIALIZE_NODES");
  });

  it("refuses NUL byte in enum SQL literal", () => {
    // The helper throws directly (typed OntologyCodecError) ...
    expect(() => sqlStringLiteral("bad\u0000value")).toThrow(
      OntologyCodecError,
    );
    try {
      sqlStringLiteral("bad\u0000value");
    } catch (cause) {
      expect((cause as OntologyCodecError).code).toBe("HOSTILE_INPUT");
    }
    // ... and the migration API catches the throw and returns err(...).
    const to = entityDoc([
      minimalEntity("Ticket", {
        status: { type: "enum", enum_values: ["open", "bad\u0000value"] },
      }),
    ]);
    expectErr(diff(entityDoc([]), to), "HOSTILE_INPUT");
  });

  it("refuses entity removal without allowDestructive entry", () => {
    const from = entityDoc([
      CUSTOMER_V1,
      minimalEntity("Archive", { id: { type: "uuid" } }),
    ]);
    const to = entityDoc([CUSTOMER_V1]);
    const result = diff(from, to);
    const error = expectErr(result, "DESTRUCTIVE_CHANGE_REFUSED");
    expect(error.path).toBe("entities[Archive]");
  });

  it("refuses field removal without allowDestructive entry", () => {
    const from = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        email: { type: "string" },
        legacy_flag: { type: "boolean" },
      }),
    ]);
    const to = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        email: { type: "string" },
      }),
    ]);
    const result = diff(from, to);
    const error = expectErr(result, "DESTRUCTIVE_CHANGE_REFUSED");
    expect(error.path).toBe("entities[Customer].properties.legacy_flag");
  });

  it("refuses link diffs, field type changes, and existing enum value diffs even with allowDestructive", () => {
    const allow = { allowDestructive: [{ entity: "Whatever" }] };
    // Link diffs are out of scope.
    const toWithLinks = markValidated({
      ...entityDoc([CUSTOMER_V1]),
      links: [
        {
          name: "HAS_PROJECT",
          from: "Customer",
          to: "Project",
          cardinality: "one_to_many",
          join: { from_field: "id", to_field: "id" },
        },
      ],
    } as unknown as OntologyDocument);
    expectErr(
      diffRaw(validated(FROM_V1), toWithLinks, {
        isProxy: types.isProxy,
        ...allow,
      }),
      "UNSUPPORTED_TYPE",
    );
    // Field type changes are out of scope.
    const fromString = entityDoc([
      minimalEntity("Customer", { email: { type: "string" } }),
    ]);
    const toNumber = entityDoc([
      minimalEntity("Customer", { email: { type: "number" } }),
    ]);
    expectErr(diff(fromString, toNumber, allow), "UNSUPPORTED_TYPE");
    // Existing-enum value diffs are deferred.
    const fromEnum = entityDoc([
      minimalEntity("Project", {
        status: { type: "enum", enum_values: ["open", "closed"] },
      }),
    ]);
    const toEnum = entityDoc([
      minimalEntity("Project", {
        status: { type: "enum", enum_values: ["open", "closed", "archived"] },
      }),
    ]);
    expectErr(diff(fromEnum, toEnum, allow), "UNSUPPORTED_TYPE");
  });

  it("refuses declared properties colliding with reserved system columns", () => {
    const to = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        tenant_id: { type: "uuid" },
      }),
    ]);
    const result = diff(entityDoc([]), to);
    const error = expectErr(result, "DUPLICATE_NAME");
    expect(error.path).toBe("to.entities[Customer].properties.tenant_id");
  });

  it("refuses SQL-name collisions between new tables and enum types", () => {
    // Two ADDED entities whose names snake-case to the same table id.
    const to = entityDoc([
      minimalEntity("UserProfile", { name: { type: "string" } }),
      minimalEntity("user_profile", { name: { type: "string" } }),
    ]);
    expectErr(diff(entityDoc([]), to), "DUPLICATE_NAME");
    // An added entity whose table id collides with an EXISTING pgEnum id
    // seeded from the `from` document is refused by the shared registry.
    const from = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        status: { type: "enum", enum_values: ["open", "closed"] },
      }),
    ]);
    const collidingTo = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        status: { type: "enum", enum_values: ["open", "closed"] },
      }),
      minimalEntity("CustomerStatusEnum", { name: { type: "string" } }),
    ]);
    expectErr(diff(from, collidingTo), "DUPLICATE_NAME");
  });

  it("refuses a declared id added to an entity that previously had none", () => {
    const from = entityDoc([
      minimalEntity("Widget", { name: { type: "string" } }),
    ]);
    const to = entityDoc([
      minimalEntity("Widget", {
        id: { type: "uuid" },
        name: { type: "string" },
      }),
    ]);
    expectErr(diff(from, to), "UNSUPPORTED_TYPE");
  });

  it("refuses dropping the id primary key column", () => {
    const from = entityDoc([
      minimalEntity("Widget", {
        id: { type: "uuid" },
        name: { type: "string" },
      }),
    ]);
    const to = entityDoc([
      minimalEntity("Widget", { name: { type: "string" } }),
    ]);
    expectErr(
      diff(from, to, {
        allowDestructive: [{ entity: "Widget", field: "id" }],
      }),
      "UNSUPPORTED_TYPE",
    );
  });
});

// ---------------------------------------------------------------------------
// Safe identifiers, allowance shape, and SQL-name limits (fix round 1)
// ---------------------------------------------------------------------------

describe("OntologyMigration — safe identifiers and SQL-name limits", () => {
  it("refuses unsafe property keys on a new entity (quote, whitespace, empty)", () => {
    // A double quote and a semicolon would terminate/extend a SQL identifier.
    const quoted = entityDoc([
      minimalEntity("Ticket", { 'bad";drop': { type: "string" } }),
    ]);
    const quotedError = expectErr(
      diff(entityDoc([]), quoted),
      "INVALID_IDENTIFIER",
    );
    expect(quotedError.message).toContain("safe-identifier rule");
    // Whitespace is likewise outside ^[A-Za-z][A-Za-z0-9_]{0,62}$.
    const whitespace = entityDoc([
      minimalEntity("Ticket", { "bad key": { type: "string" } }),
    ]);
    expectErr(diff(entityDoc([]), whitespace), "INVALID_IDENTIFIER");
    // An empty property key is refused as well.
    const empty = entityDoc([
      minimalEntity("Ticket", { "": { type: "string" } }),
    ]);
    expectErr(diff(entityDoc([]), empty), "INVALID_IDENTIFIER");
  });

  it("refuses an unsafe key on an added field", () => {
    const from = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        email: { type: "string" },
      }),
    ]);
    const to = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        email: { type: "string" },
        "bad key": { type: "string" },
      }),
    ]);
    const error = expectErr(diff(from, to), "INVALID_IDENTIFIER");
    expect(error.path).toBe("to.entities[Customer].properties.bad key");
  });

  it("refuses an unsafe entity name", () => {
    const to = entityDoc([
      minimalEntity("bad name", { email: { type: "string" } }),
    ]);
    expectErr(diff(entityDoc([]), to), "INVALID_IDENTIFIER");
  });

  it("refuses an own field: undefined allowDestructive entry", () => {
    // `{ entity, field: undefined }` must NOT degrade into an entity-level
    // allowance: the presence of the own "field" key demands a real string.
    const from = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        email: { type: "string" },
        legacy_flag: { type: "boolean" },
      }),
    ]);
    const to = entityDoc([
      minimalEntity("Customer", {
        id: { type: "uuid" },
        email: { type: "string" },
      }),
    ]);
    const undefinedField = [
      { entity: "Customer", field: undefined },
    ] as unknown as Array<{ entity: string; field?: string }>;
    const error = expectErr(
      diff(from, to, { allowDestructive: undefinedField }),
      "MALFORMED_ONTOLOGY",
    );
    expect(error.path).toBe("options.allowDestructive[0].field");
  });

  it("refuses an enum type name exceeding the PostgreSQL 63-byte limit", () => {
    const longKey = `field_${"x".repeat(50)}aaa`; // 59 chars — valid identifier
    const to = entityDoc([
      minimalEntity("Ticket", {
        id: { type: "uuid" },
        [longKey]: { type: "enum", enum_values: ["open", "closed"] },
      }),
    ]);
    const error = expectErr(diff(entityDoc([]), to), "INVALID_IDENTIFIER");
    expect(error.message).toContain("63-byte identifier limit");
  });

  it("refuses two long enum type names that collide after byte 63", () => {
    // Both full names are 71 bytes and share their first 63 bytes —
    // PostgreSQL would truncate them to the SAME type identifier.
    const keyA = `field_${"x".repeat(50)}aaa`;
    const keyB = `field_${"x".repeat(50)}bbb`;
    const to = entityDoc([
      minimalEntity("Ticket", {
        id: { type: "uuid" },
        [keyA]: { type: "enum", enum_values: ["open", "closed"] },
        [keyB]: { type: "enum", enum_values: ["open", "closed"] },
      }),
    ]);
    const error = expectErr(diff(entityDoc([]), to), "DUPLICATE_NAME");
    expect(error.message).toContain("63-byte identifier limit");
  });

  it("refuses a Proxy or null document passed as the `to` side", () => {
    const proxyDoc = new Proxy(
      entityDoc([INVOICE_V2]),
      {},
    ) as unknown as OntologyDocument;
    expectErr(
      diffRaw(validated(FROM_V1), validated(proxyDoc), {
        isProxy: types.isProxy,
      }),
      "HOSTILE_INPUT",
    );
    expectErr(
      diffRaw(validated(FROM_V1), null, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses a document exceeding MAX_SERIALIZE_DEPTH", () => {
    // A 40-object chain hung off the validated wrapper as an own key: the
    // hostile-input walk covers it and refuses beyond MAX_SERIALIZE_DEPTH.
    const root: Record<string, unknown> = {};
    let cursor = root;
    for (let i = 0; i < 40; i++) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }
    const deep = {
      ...markValidated(entityDoc([CUSTOMER_V1])),
      deep: root,
    } as unknown as Validated<OntologyDocument>;
    const error = expectErr(
      diffRaw(deep, validated(TO_V2), { isProxy: types.isProxy }),
      "BOUNDS_EXCEEDED",
    );
    expect(error.message).toContain("MAX_SERIALIZE_DEPTH");
  });

  it("refuses an entity exceeding MAX_FIELDS_PER_ENTITY", () => {
    const properties = Object.fromEntries(
      Array.from({ length: MAX_FIELDS_PER_ENTITY + 1 }, (_, i) => [
        `f_${String(i).padStart(2, "0")}_x`,
        { type: "string" as const },
      ]),
    );
    const to = entityDoc([minimalEntity("Bloated", properties)]);
    const error = expectErr(diff(entityDoc([]), to), "BOUNDS_EXCEEDED");
    expect(error.message).toContain("MAX_FIELDS_PER_ENTITY");
  });
});
