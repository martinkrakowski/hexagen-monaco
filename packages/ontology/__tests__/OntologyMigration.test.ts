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

  it("refuses changed links, field type changes, and removed enum values even with allowDestructive; a link drop is allowed with an explicit { link } allowance", () => {
    const allow = { allowDestructive: [{ entity: "Whatever" }] };
    const linkDoc = (
      link: Record<string, unknown>,
      entities: OntologyDocument["entities"] = [CUSTOMER_V1, PROJECT_V1],
    ): OntologyDocument => ({
      ...entityDoc(entities),
      links: [link] as unknown as OntologyDocument["links"],
    });
    const HAS_PROJECT = {
      name: "HAS_PROJECT",
      from: "Customer",
      to: "Project",
      cardinality: "one_to_many",
      join: { from_field: "id", to_field: "id" },
    };
    // A CHANGED link (retarget / cardinality / join) is refused in place,
    // even with a covering allowDestructive entry.
    expectErr(
      diff(
        linkDoc(HAS_PROJECT),
        linkDoc({ ...HAS_PROJECT, cardinality: "many_to_many" }),
        allow,
      ),
      "UNSUPPORTED_TYPE",
    );
    // A dropped link is destructive: refused without an explicit allowance.
    expectErr(
      diff(linkDoc(HAS_PROJECT), entityDoc([CUSTOMER_V1, PROJECT_V1])),
      "DESTRUCTIVE_CHANGE_REFUSED",
    );
    // ... and allowed with an explicit { link: link-name } allowance. The
    // drop_link change records the ACTUAL table acted on: the holder table
    // of the FK column (one_to_many Customer->Project => project).
    const dropped = diff(
      linkDoc(HAS_PROJECT),
      entityDoc([CUSTOMER_V1, PROJECT_V1]),
      {
        allowDestructive: [{ link: "HAS_PROJECT" }],
      },
    );
    expect(dropped.success).toBe(true);
    if (dropped.success) {
      expect(dropped.value.changes).toContainEqual({
        kind: "drop_link",
        entity: "HAS_PROJECT",
        tableId: "project",
        destructive: true,
      });
      expect(dropped.value.files[0]!.content).toContain(
        'ALTER TABLE "project" DROP COLUMN "customer_id";',
      );
    }
    // Field type changes are still out of scope.
    const fromString = entityDoc([
      minimalEntity("Customer", { email: { type: "string" } }),
    ]);
    const toNumber = entityDoc([
      minimalEntity("Customer", { email: { type: "number" } }),
    ]);
    expectErr(diff(fromString, toNumber, allow), "UNSUPPORTED_TYPE");
    // Removed existing-enum values are ALWAYS refused: PostgreSQL cannot
    // drop a value from an existing enum type.
    const fromEnum = entityDoc([
      minimalEntity("Project", {
        status: { type: "enum", enum_values: ["open", "closed", "archived"] },
      }),
    ]);
    const toEnum = entityDoc([
      minimalEntity("Project", {
        status: { type: "enum", enum_values: ["open", "closed"] },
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

// ---------------------------------------------------------------------------
// Link and enum emission (fix round 2)
// ---------------------------------------------------------------------------

const LINK = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  name: "LINK",
  from: "Customer",
  to: "Project",
  cardinality: "one_to_many",
  join: { from_field: "id", to_field: "id" },
  ...overrides,
});

function linksDoc(
  entities: OntologyDocument["entities"],
  links: Record<string, unknown>[],
): OntologyDocument {
  return {
    ...entityDoc(entities),
    links,
  } as unknown as OntologyDocument;
}

const CUSTOMER = minimalEntity("Customer", {
  id: { type: "uuid" },
  email: { type: "string" },
});
const PROJECT = minimalEntity("Project", {
  id: { type: "uuid" },
  status: { type: "enum", enum_values: ["open", "closed"] },
});
const ITEM = minimalEntity("Item", { id: { type: "uuid" } });

describe("OntologyMigration — link and enum emission (fix round 2)", () => {
  const BASE = [CUSTOMER, PROJECT, ITEM];

  it("added link on an EXISTING holder table emits a NULLABLE FK column and records the holder tableId", () => {
    const result = diff(linksDoc(BASE, []), linksDoc(BASE, [LINK({})]));
    expect(result.success).toBe(true);
    if (!result.success) return;
    // one_to_many Customer->Project: the FK column lives on `project`.
    expect(result.value.files[0]!.content).toContain(
      'ALTER TABLE "project" ADD COLUMN "customer_id" uuid, ADD CONSTRAINT "project_tenant_id_customer_id_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customer"("tenant_id", "id"); -- nullable: safe add on existing rows',
    );
    expect(result.value.files[0]!.content).not.toContain("NOT NULL");
    expect(result.value.changes).toEqual([
      {
        kind: "add_link",
        entity: "LINK",
        tableId: "project",
        destructive: false,
      },
    ]);
  });

  it("added link on a NEW holder table (created in the same migration) keeps NOT NULL", () => {
    const from = linksDoc([CUSTOMER], []);
    const to = linksDoc([CUSTOMER, PROJECT], [LINK({})]);
    const result = diff(from, to);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.files[0]!.content).toContain(
      'ALTER TABLE "project" ADD COLUMN "customer_id" uuid NOT NULL, ADD CONSTRAINT "project_tenant_id_customer_id_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customer"("tenant_id", "id");',
    );
  });

  it("link-add output matches the golden snapshot (junction tables, FK columns, enum value)", () => {
    const from = linksDoc(
      [CUSTOMER, PROJECT, ITEM],
      [
        LINK({
          name: "ZLegacy",
          cardinality: "one_to_one",
        }),
      ],
    );
    const toProject = minimalEntity("Project", {
      id: { type: "uuid" },
      status: {
        type: "enum",
        enum_values: ["open", "closed", "archived"],
      },
    });
    const to = linksDoc(
      [CUSTOMER, toProject, ITEM],
      [
        LINK({ name: "HAS_PROJECT" }),
        LINK({
          name: "ItemPeers",
          from: "Item",
          to: "Item",
          cardinality: "many_to_many",
        }),
        LINK({
          name: "BELONGS_TO",
          from: "Item",
          to: "Customer",
          cardinality: "many_to_one",
        }),
        LINK({
          name: "ITEM_SELF",
          from: "Item",
          to: "Item",
          cardinality: "one_to_one",
        }),
        LINK({
          name: "CUSTOMER_PROJECT",
          cardinality: "many_to_many",
        }),
      ],
    );
    const result = diff(from, to, {
      allowDestructive: [{ link: "ZLegacy" }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.files[0]!.content).toBe(
      readFileSync(
        new URL("./snapshots/migration-link-enum.sql.snap", import.meta.url),
        "utf8",
      ),
    );
    // The change list records the actual tables acted on.
    expect(result.value.changes).toEqual([
      {
        kind: "add_enum_value",
        entity: "Project",
        tableId: "project",
        field: "status",
        destructive: false,
      },
      {
        kind: "add_link",
        entity: "BELONGS_TO",
        tableId: "item",
        destructive: false,
      },
      {
        kind: "add_link",
        entity: "CUSTOMER_PROJECT",
        tableId: "customer_project",
        destructive: false,
      },
      {
        kind: "add_link",
        entity: "HAS_PROJECT",
        tableId: "project",
        destructive: false,
      },
      {
        kind: "add_link",
        entity: "ITEM_SELF",
        tableId: "item",
        destructive: false,
      },
      {
        kind: "add_link",
        entity: "ItemPeers",
        tableId: "item_item_item_peers",
        destructive: false,
      },
      {
        kind: "drop_link",
        entity: "ZLegacy",
        tableId: "customer",
        destructive: true,
      },
    ]);
  });

  it("ALTER TYPE ... ADD VALUE emits the statement and an add_enum_value change record", () => {
    const result = diff(
      entityDoc([PROJECT]),
      entityDoc([
        minimalEntity("Project", {
          id: { type: "uuid" },
          status: {
            type: "enum",
            enum_values: ["open", "closed", "archived"],
          },
        }),
      ]),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.files[0]!.content).toContain(
      `ALTER TYPE "project_status_enum" ADD VALUE 'archived';`,
    );
    expect(result.value.changes).toEqual([
      {
        kind: "add_enum_value",
        entity: "Project",
        tableId: "project",
        field: "status",
        destructive: false,
      },
    ]);
  });

  it("UNCHANGED links reserve their generated FK column: an added link generating the same column is refused", () => {
    // HAS_PROJECT (Customer->Project one_to_many) is unchanged and owns
    // project.customer_id; the added OWNS_PROJECT generates the same column.
    const hasProject = LINK({ name: "HAS_PROJECT" });
    const from = linksDoc(BASE, [hasProject]);
    const to = linksDoc(BASE, [hasProject, LINK({ name: "OWNS_PROJECT" })]);
    const error = expectErr(diff(from, to), "DUPLICATE_NAME");
    expect(error.message).toContain('"customer_id"');
  });

  it("UNCHANGED links reserve their junction table name: an added m2m link generating the same name is refused", () => {
    // A unchanged m2m Customer<->Project link owns the junction
    // customer_project; the added LINK also maps to customer_project.
    const pairLink = LINK({ name: "PAIR", cardinality: "many_to_many" });
    const from = linksDoc(BASE, [pairLink]);
    const to = linksDoc(BASE, [
      pairLink,
      LINK({ cardinality: "many_to_many" }),
    ]);
    const error = expectErr(diff(from, to), "DUPLICATE_NAME");
    expect(error.message).toContain('"customer_project"');
  });

  it("UNCHANGED links refuse a NEW property claiming their FK column on the holder table", () => {
    // HAS_PROJECT (Customer->Project one_to_many) is unchanged and owns the
    // FK column project.customer_id; the newly added Project.customer_id
    // property would emit ADD COLUMN for a column the link already created
    // in the live schema — refused as a collision, before any property
    // diff runs.
    const hasProject = LINK({ name: "HAS_PROJECT" });
    const from = linksDoc(BASE, [hasProject]);
    const toProject = minimalEntity("Project", {
      id: { type: "uuid" },
      status: { type: "enum", enum_values: ["open", "closed"] },
      customer_id: { type: "uuid" },
    });
    const to = linksDoc([CUSTOMER, toProject, ITEM], [hasProject]);
    const error = expectErr(diff(from, to), "DUPLICATE_NAME");
    expect(error.path).toBe("links[HAS_PROJECT]");
    expect(error.message).toContain('"customer_id"');
    expect(error.message).toContain('table "project"');
  });

  it("UNCHANGED links refuse a NEW entity claiming their junction table name", () => {
    // PAIR (m2m Customer<->Project) is unchanged and owns the junction
    // customer_project; the added CustomerProject entity maps to the same
    // table id — its CREATE TABLE would collide with the live junction —
    // so the ENTITY claim is refused as a collision.
    const pair = LINK({ name: "PAIR", cardinality: "many_to_many" });
    const from = linksDoc(BASE, [pair]);
    const to = linksDoc(
      [...BASE, minimalEntity("CustomerProject", { name: { type: "string" } })],
      [pair],
    );
    const error = expectErr(diff(from, to), "DUPLICATE_NAME");
    expect(error.path).toBe("entities[CustomerProject]");
    expect(error.message).toContain('"customer_project"');
  });

  it("dropping an entity together with its link skips the redundant column drop and emits the junction drop before the entity drop", () => {
    // Column form: Project is dropped AND the FK column holder is Project —
    // the ALTER TABLE ... DROP COLUMN is redundant with DROP TABLE project.
    const result = diff(
      linksDoc(BASE, [LINK({})]),
      linksDoc([CUSTOMER, ITEM], []),
      { allowDestructive: [{ link: "LINK" }, { entity: "Project" }] },
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const content = result.value.files[0]!.content;
    expect(content).toContain('DROP TABLE "project";');
    expect(content).not.toContain('DROP COLUMN "customer_id"');
    expect(result.value.changes).toContainEqual({
      kind: "drop_link",
      entity: "LINK",
      tableId: "project",
      destructive: true,
    });
    // Junction form: the junction table drop precedes the dropped
    // endpoint's own DROP TABLE.
    const pair = LINK({
      name: "PAIR",
      cardinality: "many_to_many",
    });
    const junctionResult = diff(
      linksDoc(BASE, [pair]),
      linksDoc([PROJECT, ITEM], []),
      { allowDestructive: [{ link: "PAIR" }, { entity: "Customer" }] },
    );
    expect(junctionResult.success).toBe(true);
    if (!junctionResult.success) return;
    const junctionContent = junctionResult.value.files[0]!.content;
    const junctionAt = junctionContent.indexOf(
      'DROP TABLE "customer_project";',
    );
    const entityAt = junctionContent.indexOf('DROP TABLE "customer";');
    expect(junctionAt).toBeGreaterThanOrEqual(0);
    expect(entityAt).toBeGreaterThanOrEqual(0);
    expect(junctionAt).toBeLessThan(entityAt);
    expect(junctionResult.value.changes).toContainEqual({
      kind: "drop_link",
      entity: "PAIR",
      tableId: "customer_project",
      destructive: true,
    });
  });

  it("orders link drops BEFORE link adds: a replaced link reusing the same junction table name drops before it creates", () => {
    // PAIR (m2m Customer<->Project) is dropped and a DIFFERENTLY named m2m
    // link between the same entities is added — both generate the junction
    // table "customer_project", so the DROP must precede the CREATE.
    const pair = LINK({ name: "PAIR", cardinality: "many_to_many" });
    const replacement = LINK({
      name: "ZLINK",
      cardinality: "many_to_many",
    });
    const result = diff(linksDoc(BASE, [pair]), linksDoc(BASE, [replacement]), {
      allowDestructive: [{ link: "PAIR" }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const content = result.value.files[0]!.content;
    const dropAt = content.indexOf('DROP TABLE "customer_project";');
    const createAt = content.indexOf('CREATE TABLE "customer_project" (');
    expect(dropAt).toBeGreaterThanOrEqual(0);
    expect(createAt).toBeGreaterThan(dropAt);
    // Same for the FK-column form: the dropped one_to_many's column drop
    // precedes the added link's ADD COLUMN on the same holder table.
    const fkDrop = LINK({ name: "HAS_PROJECT" });
    const fkAdd = LINK({ name: "OWNS_PROJECT" });
    const fkResult = diff(linksDoc(BASE, [fkDrop]), linksDoc(BASE, [fkAdd]), {
      allowDestructive: [{ link: "HAS_PROJECT" }],
    });
    expect(fkResult.success).toBe(true);
    if (!fkResult.success) return;
    const fkContent = fkResult.value.files[0]!.content;
    const columnDropAt = fkContent.indexOf(
      'ALTER TABLE "project" DROP COLUMN "customer_id";',
    );
    const columnAddAt = fkContent.indexOf(
      'ALTER TABLE "project" ADD COLUMN "customer_id"',
    );
    expect(columnDropAt).toBeGreaterThanOrEqual(0);
    expect(columnAddAt).toBeGreaterThan(columnDropAt);
  });

  it("fix round 3: a dropped link's FK column drop precedes an added property's ADD COLUMN with the same name", () => {
    // HAS_PROJECT (Customer->Project one_to_many) is dropped AND the
    // Project entity gains a `customer_id` property — both act on the
    // column project."customer_id". The DROP COLUMN must run before the
    // ADD COLUMN, or the ADD would fail on the live schema.
    const from = linksDoc(BASE, [LINK({ name: "HAS_PROJECT" })]);
    const toProjectWithColumn = minimalEntity("Project", {
      id: { type: "uuid" },
      status: { type: "enum", enum_values: ["open", "closed"] },
      customer_id: { type: "uuid" },
    });
    const to = linksDoc([CUSTOMER, toProjectWithColumn, ITEM], []);
    const result = diff(from, to, {
      allowDestructive: [{ link: "HAS_PROJECT" }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const content = result.value.files[0]!.content;
    const dropAt = content.indexOf(
      'ALTER TABLE "project" DROP COLUMN "customer_id";',
    );
    const addAt = content.indexOf(
      'ALTER TABLE "project" ADD COLUMN "customer_id"',
    );
    expect(dropAt).toBeGreaterThanOrEqual(0);
    expect(addAt).toBeGreaterThan(dropAt);
    expect(result.value.changes).toEqual(
      expect.arrayContaining([
        {
          kind: "drop_link",
          entity: "HAS_PROJECT",
          tableId: "project",
          destructive: true,
        },
        {
          kind: "add_field",
          entity: "Project",
          tableId: "project",
          field: "customer_id",
          destructive: false,
        },
      ]),
    );
  });

  it("fix round 3: a dropped m2m link's junction DROP TABLE precedes a new entity's CREATE TABLE with the junction's name", () => {
    // PAIR (m2m Customer<->Project) is dropped AND a new entity
    // CustomerProject maps to the same table id customer_project — the
    // junction's name. The DROP TABLE must precede the CREATE TABLE.
    const pair = LINK({ name: "PAIR", cardinality: "many_to_many" });
    const from = linksDoc(BASE, [pair]);
    const to = linksDoc(
      [...BASE, minimalEntity("CustomerProject", { name: { type: "string" } })],
      [],
    );
    const result = diff(from, to, {
      allowDestructive: [{ link: "PAIR" }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const content = result.value.files[0]!.content;
    const dropAt = content.indexOf('DROP TABLE "customer_project";');
    const createAt = content.indexOf('CREATE TABLE "customer_project" (');
    expect(dropAt).toBeGreaterThanOrEqual(0);
    expect(createAt).toBeGreaterThan(dropAt);
    expect(result.value.changes).toEqual(
      expect.arrayContaining([
        {
          kind: "drop_link",
          entity: "PAIR",
          tableId: "customer_project",
          destructive: true,
        },
        {
          kind: "add_entity",
          entity: "CustomerProject",
          tableId: "customer_project",
          destructive: false,
        },
      ]),
    );
  });

  it("refuses a malformed { link } allowance (extra key, empty, unsafe, non-string)", () => {
    const from = linksDoc(BASE, [LINK({ name: "HAS_PROJECT" })]);
    const to = linksDoc(BASE, []);
    // A link allowance rides with no other key.
    expectErr(
      diff(from, to, {
        allowDestructive: [{ link: "HAS_PROJECT", entity: "HAS_PROJECT" }],
      }),
      "MALFORMED_ONTOLOGY",
    );
    // An empty link name is refused.
    expectErr(
      diff(from, to, { allowDestructive: [{ link: "" }] }),
      "MALFORMED_ONTOLOGY",
    );
    // A non-string link name is refused.
    expectErr(
      diff(from, to, {
        allowDestructive: [{ link: 42 }],
      } as unknown as Partial<OntologyMigrationOptions>),
      "MALFORMED_ONTOLOGY",
    );
    // A link name outside the safe-identifier rule is refused.
    const unsafe = expectErr(
      diff(from, to, { allowDestructive: [{ link: "bad name" }] }),
      "INVALID_IDENTIFIER",
    );
    expect(unsafe.path).toBe("options.allowDestructive[0].link");
  });

  it("a { entity } allowance does NOT authorise a link drop", () => {
    const from = linksDoc(BASE, [LINK({ name: "HAS_PROJECT" })]);
    const to = linksDoc(BASE, []);
    expectErr(
      diff(from, to, { allowDestructive: [{ entity: "HAS_PROJECT" }] }),
      "DESTRUCTIVE_CHANGE_REFUSED",
    );
  });
});

// ---------------------------------------------------------------------------
// Row-level security statements for added entity tables
// ---------------------------------------------------------------------------

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("OntologyMigration — row-level security of added entity tables", () => {
  it("a new entity table emits row security and both policies after its create", () => {
    const result = diff(FROM_V1, TO_V2);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const sql = result.value.files[0]!.content;
    expect(sql).toContain('ALTER TABLE "invoice" FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain("AS RESTRICTIVE");
    const at = [
      'CREATE TABLE "invoice"',
      'ALTER TABLE "invoice" ENABLE ROW LEVEL SECURITY;',
      'ALTER TABLE "invoice" FORCE ROW LEVEL SECURITY;',
      'CREATE POLICY "invoice_tenant_isolation"',
      'CREATE POLICY "invoice_role_read"',
    ].map((needle) => sql.indexOf(needle));
    for (const index of at) expect(index).toBeGreaterThanOrEqual(0);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
  });

  it("an unchanged entity emits no row security statements", () => {
    const result = diff(FROM_V1, TO_V2);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const sql = result.value.files[0]!.content;
    expect(sql).not.toContain('ALTER TABLE "project" ENABLE ROW LEVEL');
    expect(sql).not.toContain("project_tenant_isolation");
    expect(sql).not.toContain("customer_role_read");
  });

  it("the change list is unchanged by the added statements", () => {
    const result = diff(FROM_V1, TO_V2);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.changes.map((c) => c.kind)).toEqual([
      "add_field",
      "add_entity",
    ]);
  });

  it("a new entity plus a new link emits each policy once", () => {
    const from = linksDoc([CUSTOMER], []);
    const to = linksDoc(
      [CUSTOMER, PROJECT, ITEM],
      [LINK({ name: "CUSTOMER_PROJECT", cardinality: "many_to_many" })],
    );
    const result = diff(from, to);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const sql = result.value.files[0]!.content;
    for (const table of ["project", "item", "customer_project"]) {
      expect(countOf(sql, `ALTER TABLE "${table}" ENABLE ROW LEVEL`)).toBe(1);
      expect(countOf(sql, `CREATE POLICY "${table}_tenant_isolation"`)).toBe(1);
      expect(countOf(sql, `CREATE POLICY "${table}_role_read"`)).toBe(1);
    }
    expect(sql).not.toContain('ALTER TABLE "customer" ENABLE ROW LEVEL');
  });

  it("new entity tables are emitted in code-point order", () => {
    const result = diff(
      entityDoc([CUSTOMER]),
      entityDoc([CUSTOMER, PROJECT, ITEM]),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const sql = result.value.files[0]!.content;
    const item = sql.indexOf('ALTER TABLE "item" ENABLE ROW LEVEL SECURITY;');
    const project = sql.indexOf(
      'ALTER TABLE "project" ENABLE ROW LEVEL SECURITY;',
    );
    expect(item).toBeGreaterThanOrEqual(0);
    expect(project).toBeGreaterThanOrEqual(0);
    expect(item).toBeLessThan(project);
  });
});
