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
  markValidated,
  validatedBrand,
  type OntologyDocument,
  type OntologyPropertyType,
  type Validated,
} from "../src/index.js";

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

describe("PostgresTargetEmitter — positive emission", () => {
  it("postgres_emitter_emits_tenant_id_and_provenance_columns", () => {
    const result = emitter.emit(decodeFixture());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const schema = result.value.find((f) => f.path === "schema.ts");
    expect(schema).toBeDefined();
    const tables = (schema!.content.match(/pgTable\(/g) ?? []).length;
    expect(tables).toBeGreaterThan(0);
    for (const column of [
      'tenant_id: uuid("tenant_id").notNull()',
      'source_system: text("source_system").notNull()',
      'source_record_id: text("source_record_id").notNull()',
      'source_location: text("source_location").notNull()',
    ]) {
      expect(schema!.content).toContain(column);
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
    expect(schema!.content).toBe(readFileSync(SCHEMA_SNAPSHOT_URL, "utf8"));
    expect(contracts!.content).toBe(
      readFileSync(CONTRACTS_SNAPSHOT_URL, "utf8"),
    );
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
