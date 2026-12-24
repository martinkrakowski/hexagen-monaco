// packages/ontology/__tests__/PostgresTargetEmitter.test.ts
//
// HXO2: PostgreSQL target emitter — tenant/provenance columns, Zod contracts,
// byte stability, golden snapshots, and every fail-closed refusal path. Each
// title states what the test asserts; each refusal test pins the SPECIFIC
// error code of its hostile path.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import {
  MAX_ENUM_VALUES,
  MAX_SERIALIZE_NODES,
  OntologyCodecError,
  createPostgresTargetEmitter,
  decodeOntologySource,
  type OntologyDocument,
  type OntologyPropertyType,
  type Validated,
} from "../src/index.js";
import { markValidated, validatedBrand } from "../src/core/OntologyAst.js";

const KNOWN_BOUNDED_CONTEXTS = new Set(["intake", "projects", "billing"]);
const FIXTURE_URL = new URL(
  "./fixtures/customer-project.ontology.json",
  import.meta.url,
);
const SCHEMA_SNAPSHOT_URL = new URL(
  "./snapshots/customer-project.schema.ts.snap",
  import.meta.url,
);
const CONTRACTS_SNAPSHOT_URL = new URL(
  "./snapshots/customer-project.contracts.ts.snap",
  import.meta.url,
);
const RLS_SNAPSHOT_URL = new URL(
  "./snapshots/customer-project.rls-file.sql.snap",
  import.meta.url,
);

function decodeFixture(source: string = readFileSync(FIXTURE_URL, "utf8")) {
  const result = decodeOntologySource(source, {
    parse: JSON.parse,
    isProxy: types.isProxy,
    knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
  });
  if (!result.success) {
    throw new Error(`fixture refused: ${String(result.error)}`);
  }
  return result.value;
}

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
) {
  return {
    name,
    sensitivity_group: "general",
    identity_keys: [],
    properties,
  };
}

const emitter = createPostgresTargetEmitter({ isProxy: types.isProxy });

/** Split the emitted schema into per-pgTable source blocks (header included). */
function pgTableBlocks(schemaContent: string): string[] {
  const blocks: string[] = [];
  const re = /export const \w+ = pgTable\(/g;
  const starts: number[] = [];
  for (const match of schemaContent.matchAll(re)) {
    starts.push(match.index ?? 0);
  }
  for (let i = 0; i < starts.length; i++) {
    blocks.push(
      schemaContent.slice(starts[i]!, starts[i + 1] ?? schemaContent.length),
    );
  }
  return blocks;
}

/** Syntax-check generated TypeScript source as JavaScript (imports and
 * type-only declarations stripped, `export const` demoted). */
function assertParsesAsTypeScript(content: string, label: string): void {
  const body = content
    .split("\n")
    .filter((line) => !/^import \{/.test(line) && !/^\s*export type/.test(line))
    .map((line) => line.replace(/^export const/, "const"))
    .map((line) => line.replace("): PgTableExtraConfigValue[] =>", ") =>"))
    .join("\n");
  // `new Function` throws a SyntaxError on any parse failure.
  expect(() => new Function(body), label).not.toThrow();
}

describe("PostgresTargetEmitter — positive emission", () => {
  it("postgres_emitter_emits_tenant_id_and_provenance_columns", () => {
    const result = emitter.emit(decodeFixture());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const schema = result.value.find((f) => f.path === "schema.ts");
    expect(schema).toBeDefined();
    const tables = (schema!.content.match(/pgTable\(/g) ?? []).length;
    expect(tables).toBeGreaterThan(0);
    const blocks = pgTableBlocks(schema!.content);
    expect(blocks).toHaveLength(tables);
    // EVERY emitted table (entity tables AND junction tables) carries all
    // four system columns — not merely one table somewhere in the file.
    for (const block of blocks) {
      for (const column of [
        'tenant_id: uuid("tenant_id").notNull()',
        'source_system: text("source_system").notNull()',
        'source_record_id: text("source_record_id").notNull()',
        'source_location: text("source_location").notNull()',
      ]) {
        expect(block).toContain(column);
      }
    }
  });

  it("postgres_emitter_emits_zod_entity_and_action_contracts", () => {
    const result = emitter.emit(decodeFixture());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const contracts = result.value.find((f) => f.path === "contracts.ts");
    expect(contracts).toBeDefined();
    for (const symbol of [
      "CustomerSchema",
      "ProjectSchema",
      "StageInvoiceEntryPayloadSchema",
    ]) {
      expect(contracts!.content).toContain(`export const ${symbol}`);
    }
    expect(contracts!.content).toContain("tenant_id");
    expect(contracts!.content).toContain("source_system");
    expect(contracts!.content).toContain("source_record_id");
    expect(contracts!.content).toContain("source_location");
  });

  it("postgres_emitter_is_byte_stable_across_input_ordering", () => {
    const fixture = readFileSync(FIXTURE_URL, "utf8");
    const plain = emitter.emit(decodeFixture(fixture));
    const shuffled = emitter.emit(
      decodeFixture(JSON.stringify(reverseKeyOrder(JSON.parse(fixture)))),
    );
    expect(shuffled.success).toBe(true);
    if (!plain.success || !shuffled.success) return;
    expect(shuffled.value.map((f) => f.path)).toEqual(
      plain.value.map((f) => f.path),
    );
    expect(shuffled.value.map((f) => f.content)).toEqual(
      plain.value.map((f) => f.content),
    );
    expect(JSON.stringify(shuffled.value)).toBe(JSON.stringify(plain.value));
  });

  it("postgres_emitter_matches_golden_snapshots", () => {
    const result = emitter.emit(decodeFixture());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const schema = result.value.find((f) => f.path === "schema.ts");
    const contracts = result.value.find((f) => f.path === "contracts.ts");
    const rls = result.value.find((f) => f.path === "rls.sql");
    expect(schema!.content).toBe(readFileSync(SCHEMA_SNAPSHOT_URL, "utf8"));
    expect(contracts!.content).toBe(
      readFileSync(CONTRACTS_SNAPSHOT_URL, "utf8"),
    );
    expect(rls!.content).toBe(readFileSync(RLS_SNAPSHOT_URL, "utf8"));
  });

  it("postgres_emitter_escapes_enum_values_in_generated_source", () => {
    // Enum values containing quotes, backslashes, newlines, and U+2028 must
    // be emitted through ONE escaping path (JSON.stringify) in BOTH the
    // Drizzle pgEnum block and the Zod z.enum(...) call, and the generated
    // source must still parse.
    const hostileValues = [
      'he said "hi"',
      "back\\slash",
      "line\nbreak",
      "separator\u2028char",
    ];
    const doc = markValidated(
      entityDoc([
        minimalEntity("Customer", {
          status: { type: "enum", enum_values: hostileValues },
        }),
      ]) as unknown as OntologyDocument,
    );
    const result = emitter.emit(doc);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const schema = result.value.find((f) => f.path === "schema.ts")!;
    const contracts = result.value.find((f) => f.path === "contracts.ts")!;
    for (const value of hostileValues) {
      const literal = JSON.stringify(value);
      expect(schema.content).toContain(literal);
      expect(contracts.content).toContain(literal);
    }
    // Raw interpolation would terminate the string literal early — the
    // escaped source must parse cleanly instead.
    assertParsesAsTypeScript(schema.content, "schema.ts must parse");
    assertParsesAsTypeScript(contracts.content, "contracts.ts must parse");
  });

  it("postgres_emitter_marks_declared_id_primary_key_for_every_type", () => {
    // A DECLARED id is the primary key whatever its type — not just uuid.
    const doc = markValidated(
      entityDoc([
        minimalEntity("StringId", {
          id: { type: "string" },
          note: { type: "string" },
        }),
        minimalEntity("NumberId", { id: { type: "number" } }),
        minimalEntity("BooleanId", { id: { type: "boolean" } }),
        minimalEntity("EnumId", {
          id: { type: "enum", enum_values: ["a", "b"] },
        }),
      ]) as unknown as OntologyDocument,
    );
    const result = emitter.emit(doc);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const blocks = pgTableBlocks(
      result.value.find((f) => f.path === "schema.ts")!.content,
    );
    expect(blocks).toHaveLength(4);
    for (const block of blocks) {
      expect(block).toMatch(/^\s{2}id: .+\.primaryKey\(\),$/m);
      // Non-id columns remain plain NOT NULL — no stray .primaryKey().
      expect(block).not.toMatch(/^.+notNull\(\)\.primaryKey\(\),$/m);
    }
    expect(blocks.find((b) => b.includes('pgTable("string_id"'))).toContain(
      'note: text("note").notNull()',
    );
  });

  it("postgres_emitter_declared_enum_id_emits_pgenum_pk_zod_and_fk", () => {
    // A DECLARED id with type enum must emit the pgEnum block, an
    // `enumX("id").primaryKey()` column, the full z.enum values in contracts,
    // and enum-typed foreign-key columns referencing it.
    const doc = markValidated({
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [
        minimalEntity("Color", {
          id: { type: "enum", enum_values: ["red", "green", "blue"] },
        }),
        minimalEntity("Paint", {
          id: { type: "string" },
        }),
      ],
      links: [
        {
          name: "USES",
          from: "Paint",
          to: "Color",
          cardinality: "many_to_one",
          join: { from_field: "id", to_field: "id" },
        },
      ],
      kinetic_actions: [],
    } as unknown as OntologyDocument);
    const result = emitter.emit(doc);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const schema = result.value.find((f) => f.path === "schema.ts")!;
    // The pgEnum block for the declared enum id is emitted with its values.
    expect(schema.content).toContain(
      'export const colorIdEnum = pgEnum("color_id_enum", [\n  "blue",\n  "green",\n  "red",\n]);',
    );
    const colorBlock = pgTableBlocks(schema.content).find((b) =>
      b.includes('pgTable("color"'),
    )!;
    expect(colorBlock).toContain('id: colorIdEnum("id").primaryKey(),');
    const paintBlock = pgTableBlocks(schema.content).find((b) =>
      b.includes('pgTable("paint"'),
    )!;
    expect(paintBlock).toContain(
      'color_id: colorIdEnum("color_id").notNull(),',
    );
    expect(schema.content).toContain(
      "foreignColumns: [color.tenant_id, color.id],",
    );
    expect(schema.content).not.toContain('undefined("id")');
    assertParsesAsTypeScript(schema.content, "schema.ts must parse");
    // Contracts carry the full z.enum values for the declared enum id.
    const contracts = result.value.find((f) => f.path === "contracts.ts")!;
    expect(contracts.content).toContain(
      'id: z.enum(["blue", "green", "red"]),',
    );
    assertParsesAsTypeScript(contracts.content, "contracts.ts must parse");
  });

  it("postgres_emitter_fk_columns_match_referenced_id_type", () => {
    // Foreign-key (and junction) columns must use the referenced table's
    // declared id column type — doublePrecision, boolean, and pgEnum —
    // never a blanket uuid/text fallback.
    const doc = markValidated({
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [
        minimalEntity("Target", {
          id: { type: "number" },
          name: { type: "string" },
        }),
        minimalEntity("Holder", { id: { type: "string" } }),
        minimalEntity("LeftSide", {
          id: { type: "enum", enum_values: ["x", "y"] },
        }),
        minimalEntity("RightSide", { id: { type: "boolean" } }),
      ],
      links: [
        {
          name: "CROSSES",
          from: "LeftSide",
          to: "RightSide",
          cardinality: "many_to_many",
          join: { from_field: "id", to_field: "id" },
        },
        {
          name: "HOLDS",
          from: "Holder",
          to: "Target",
          cardinality: "many_to_one",
          join: { from_field: "id", to_field: "id" },
        },
      ],
      kinetic_actions: [],
    } as unknown as OntologyDocument);
    const result = emitter.emit(doc);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const schema = result.value.find((f) => f.path === "schema.ts")!;
    // many_to_one FK column mirrors Target's doublePrecision id...
    expect(schema.content).toContain(
      'target_id: doublePrecision("target_id").notNull(),',
    );
    expect(schema.content).toContain(
      "foreignColumns: [target.tenant_id, target.id],",
    );
    expect(schema.content).not.toContain('target_id: text("target_id")');
    // ...and the junction columns mirror each side's id type (pgEnum, boolean).
    expect(schema.content).toContain(
      'left_side_id: leftSideIdEnum("left_side_id").notNull(),',
    );
    expect(schema.content).toContain(
      "foreignColumns: [leftSide.tenant_id, leftSide.id],",
    );
    expect(schema.content).toContain(
      'right_side_id: boolean("right_side_id").notNull(),',
    );
    expect(schema.content).toContain(
      "foreignColumns: [rightSide.tenant_id, rightSide.id],",
    );
    expect(schema.content).not.toContain("left_side_id: uuid(");
    expect(schema.content).not.toContain("right_side_id: uuid(");
    // The enum-referencing junction imports the target's pgEnum variable.
    expect(schema.content).toContain("leftSideIdEnum");
    assertParsesAsTypeScript(schema.content, "schema.ts must parse");
  });
});

describe("PostgresTargetEmitter — fail-closed refusals", () => {
  it("postgres_emitter_refuses_hostile_or_accessor_input", () => {
    // A Proxy is detected via the injected util.types.isProxy — never thrown.
    const proxyDoc = new Proxy(
      { [validatedBrand]: "OntologyAst", value: entityDoc([]) },
      {},
    ) as unknown as Validated<OntologyDocument>;
    expectErr(emitter.emit(proxyDoc), "HOSTILE_INPUT");

    // An accessor-backed document is refused WITHOUT invoking the getter.
    let getterInvoked = false;
    const accessorDoc = {} as Record<PropertyKey, unknown>;
    Object.defineProperty(accessorDoc, validatedBrand, {
      value: "OntologyAst",
      enumerable: true,
    });
    Object.defineProperty(accessorDoc, "value", {
      enumerable: true,
      get() {
        getterInvoked = true;
        return entityDoc([]);
      },
    });
    const accessorResult = emitter.emit(
      accessorDoc as unknown as Validated<OntologyDocument>,
    );
    expectErr(accessorResult, "HOSTILE_INPUT");
    expect(getterInvoked).toBe(false);

    // A prototype-polluting own key is refused with PROTOTYPE_POLLUTION.
    const polluted = Object.assign({}, markValidated(entityDoc([]))) as Record<
      PropertyKey,
      unknown
    >;
    Object.defineProperty(polluted, "__proto__", {
      value: {},
      enumerable: true,
      writable: true,
    });
    expectErr(
      emitter.emit(polluted as unknown as Validated<OntologyDocument>),
      "PROTOTYPE_POLLUTION",
    );
  });

  it("postgres_emitter_rejects_unvalidated_or_malformed_ast", () => {
    // A raw OntologyDocument cast to Validated lacks the validatedBrand.
    const raw = entityDoc([]) as unknown as Validated<OntologyDocument>;
    expectErr(emitter.emit(raw), "HOSTILE_INPUT");

    // A branded but structurally malformed AST is refused.
    const malformed = markValidated({
      schema_version: "1.0",
    } as unknown as OntologyDocument);
    expectErr(emitter.emit(malformed), "MALFORMED_ONTOLOGY");

    // An invalid schema_version is refused.
    const badVersion = markValidated({
      ...entityDoc([]),
      schema_version: "9.9",
    } as unknown as OntologyDocument);
    expectErr(emitter.emit(badVersion), "MALFORMED_ONTOLOGY");
  });

  it("postgres_emitter_never_invokes_inherited_ast_getters", () => {
    // The structural check reads own-property descriptors only: an inherited
    // getter must never be invoked (fail closed as MALFORMED_ONTOLOGY).
    let getterInvoked = false;
    const astProto = {
      get schema_version(): string {
        getterInvoked = true;
        return "1.0";
      },
    };
    const inherited = Object.assign(Object.create(astProto), {
      access: { roles: { owner: ["general"] } },
      entities: [],
      links: [],
      kinetic_actions: [],
    }) as unknown as OntologyDocument;
    expectErr(emitter.emit(markValidated(inherited)), "MALFORMED_ONTOLOGY");
    expect(getterInvoked).toBe(false);
  });

  it("postgres_emitter_fails_on_emitted_identifier_collision", () => {
    // `UserProfile` and `user_profile` both snake-case to `user_profile`.
    const colliding = markValidated(
      entityDoc([
        minimalEntity("UserProfile", { display_name: { type: "string" } }),
        minimalEntity("user_profile", { email: { type: "string" } }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(emitter.emit(colliding), "DUPLICATE_NAME");

    // A declared property colliding with a reserved system column.
    const reserved = markValidated(
      entityDoc([
        minimalEntity("Customer", {
          tenant_id: { type: "string" },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(emitter.emit(reserved), "DUPLICATE_NAME");
  });

  it("postgres_emitter_rejects_unsupported_property_type", () => {
    const unknownType = markValidated(
      entityDoc([
        minimalEntity("Customer", {
          embedding: { type: "vector" as unknown as OntologyPropertyType },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(emitter.emit(unknownType), "UNSUPPORTED_TYPE");

    const emptyEnum = markValidated(
      entityDoc([
        minimalEntity("Customer", {
          status: { type: "enum", enum_values: [] },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(emitter.emit(emptyEnum), "UNSUPPORTED_TYPE");
  });

  it("postgres_emitter_fails_closed_on_size_bounds_exceeded", () => {
    // A Validated<OntologyDocument> whose total leaf count exceeds
    // MAX_SERIALIZE_NODES (2048) — every individual array stays inside its
    // per-array bound, mirroring the budget test in OntologyCodec.budget.test.ts.
    const enumValues = Array.from(
      { length: MAX_ENUM_VALUES },
      (_, i) => `value_${i}`,
    );
    const properties: Record<string, { type: "enum"; enum_values: string[] }> =
      {};
    const propertyCount = Math.floor(MAX_SERIALIZE_NODES / MAX_ENUM_VALUES) + 8;
    for (let i = 0; i < propertyCount; i++) {
      properties[`enum_field_${i}`] = {
        type: "enum",
        enum_values: [...enumValues],
      };
    }
    const oversized = markValidated(
      entityDoc([
        {
          name: "Customer",
          sensitivity_group: "general",
          identity_keys: [],
          properties,
        },
      ]) as unknown as OntologyDocument,
    );
    expectErr(emitter.emit(oversized), "BOUNDS_EXCEEDED");
  });

  it("postgres_emitter_refuses_missing_proxy_detector", () => {
    const detectorless = createPostgresTargetEmitter({
      isProxy: undefined,
    } as unknown as { isProxy: typeof types.isProxy });
    // Constructing without a valid detector must not throw...
    expect(() => detectorless).not.toThrow();
    // ...but emitting ANY document is refused, fail closed.
    expectErr(detectorless.emit(markValidated(entityDoc([]))), "HOSTILE_INPUT");
  });
});
