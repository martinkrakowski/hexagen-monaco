// packages/ontology/__tests__/McpReadToolTarget.test.ts
//
// HXO5: MCP read tool descriptors — golden snapshot, byte stability, role
// gating, provenance citations, and every fail-closed refusal path. Each
// title states what the test asserts; each refusal test pins the SPECIFIC
// error code of its hostile path.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import {
  MAX_ENUM_VALUES,
  MAX_OBJECT_FIELDS,
  MAX_SERIALIZE_NODES,
  OntologyCodecError,
  compileMcpReadTools,
  createMcpReadToolEmitter,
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
const SNAPSHOT_URL = new URL(
  "./snapshots/customer-project.mcp-read-tools.json.snap",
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

const emitter = createMcpReadToolEmitter({ isProxy: types.isProxy });

describe("McpReadToolTarget — positive compilation", () => {
  it("mcp_read_tools_matches_golden_snapshot", () => {
    const result = emitter.emit(decodeFixture());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toHaveLength(1);
    expect(result.value[0].path).toBe("mcp-read-tools.json");
    expect(result.value[0].content).toBe(readFileSync(SNAPSHOT_URL, "utf8"));
  });

  it("mcp_read_tools_is_byte_stable_across_input_ordering", () => {
    const fixture = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as object;
    const plain = emitter.emit(decodeFixture());
    const shuffled = emitter.emit(
      decodeFixture(JSON.stringify(reverseKeyOrder(fixture))),
    );
    expect(shuffled.success).toBe(true);
    expect(plain.success).toBe(true);
    if (!plain.success || !shuffled.success) return;
    expect(shuffled.value[0].content).toBe(plain.value[0].content);
  });

  it("mcp_read_tools_gates_roles_by_sensitivity_group", () => {
    const result = compileMcpReadTools(decodeFixture(), {
      isProxy: types.isProxy,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const customer = result.value.find((d) => d.entity === "Customer");
    const project = result.value.find((d) => d.entity === "Project");
    // `general` is granted to both roles; `restricted` only to `owner`.
    expect(customer?.allowedRoles).toEqual(["finance_clerk", "owner"]);
    expect(project?.allowedRoles).toEqual(["owner"]);
    expect(customer?.readOnly).toBe(true);
    expect(project?.readOnly).toBe(true);
  });

  it("mcp_read_tools_omits_provenance_and_cites_provenance_fields", () => {
    const result = compileMcpReadTools(decodeFixture(), {
      isProxy: types.isProxy,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    for (const descriptor of result.value) {
      expect("provenance" in descriptor).toBe(false);
      expect(descriptor.provenanceFields).toEqual([
        "source_system",
        "source_record_id",
        "source_location",
      ]);
    }
  });

  it("mcp_read_tools_names_tools_read_snake_case_with_uuid_enum_filters", () => {
    const result = compileMcpReadTools(decodeFixture(), {
      isProxy: types.isProxy,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const names = result.value.map((d) => d.name);
    expect(names).toEqual(["read_customer", "read_project"]);
    const project = result.value.find((d) => d.name === "read_project");
    expect(project?.boundedContext).toBe("projects");
    expect(project?.sensitivityGroup).toBe("restricted");
    const status = project?.inputSchema.properties.filters.properties.status;
    expect(status).toEqual({ type: "enum", enum: ["closed", "open"] });
    const id = project?.inputSchema.properties.filters.properties.id;
    expect(id).toEqual({ type: "uuid", format: "uuid" });
    expect(project?.inputSchema.properties.limit).toEqual({
      type: "integer",
      minimum: 1,
      maximum: 100,
    });
    expect(project?.inputSchema.properties.offset).toEqual({
      type: "integer",
      minimum: 0,
    });
    expect(project?.inputSchema.required).toEqual([]);
    expect(project?.inputSchema.additionalProperties).toBe(false);
  });

  it("mcp_read_tools_returns_ok_empty_for_empty_entities", () => {
    const compiled = compileMcpReadTools(markValidated(entityDoc([])), {
      isProxy: types.isProxy,
    });
    expect(compiled).toEqual({ success: true, value: [] });
    const emitted = emitter.emit(markValidated(entityDoc([])));
    expect(emitted).toEqual({
      success: true,
      value: [{ path: "mcp-read-tools.json", content: "[]\n" }],
    });
  });
});

describe("McpReadToolTarget — fail-closed refusals", () => {
  it("refuses_unbranded_raw_ontology_document_with_HOSTILE_INPUT", () => {
    const raw = entityDoc([]) as unknown as Validated<OntologyDocument>;
    expectErr(
      compileMcpReadTools(raw, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    expectErr(emitter.emit(raw), "HOSTILE_INPUT");
  });

  it("refuses_malformed_ast_structure_with_MALFORMED_ONTOLOGY", () => {
    const malformed = markValidated({
      schema_version: "1.0",
    } as unknown as OntologyDocument);
    expectErr(
      compileMcpReadTools(malformed, { isProxy: types.isProxy }),
      "MALFORMED_ONTOLOGY",
    );
    const badVersion = markValidated({
      ...entityDoc([]),
      schema_version: "9.9",
    } as unknown as OntologyDocument);
    expectErr(
      compileMcpReadTools(badVersion, { isProxy: types.isProxy }),
      "MALFORMED_ONTOLOGY",
    );
  });

  it("refuses_invalid_entity_identifier_with_INVALID_IDENTIFIER", () => {
    const bad = markValidated(
      entityDoc([
        minimalEntity("9bad_name", { email: { type: "string" } }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(bad, { isProxy: types.isProxy }),
      "INVALID_IDENTIFIER",
    );
  });

  it("refuses_unsupported_property_type_with_UNSUPPORTED_TYPE", () => {
    const unknownType = markValidated(
      entityDoc([
        minimalEntity("Customer", {
          embedding: { type: "vector" as unknown as OntologyPropertyType },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(unknownType, { isProxy: types.isProxy }),
      "UNSUPPORTED_TYPE",
    );
    const emptyEnum = markValidated(
      entityDoc([
        minimalEntity("Customer", {
          status: { type: "enum", enum_values: [] },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(emptyEnum, { isProxy: types.isProxy }),
      "UNSUPPORTED_TYPE",
    );
  });

  it("refuses_unreadable_sensitivity_group_with_UNREADABLE_SENSITIVITY_GROUP", () => {
    const unreadable = markValidated(
      entityDoc([
        {
          name: "Customer",
          sensitivity_group: "classified",
          identity_keys: [],
          properties: { email: { type: "string" } },
        },
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(unreadable, { isProxy: types.isProxy }),
      "UNREADABLE_SENSITIVITY_GROUP",
    );
  });

  it("refuses_colliding_tool_names_with_DUPLICATE_NAME", () => {
    // `UserProfile` and `user_profile` both produce `read_user_profile`.
    const colliding = markValidated(
      entityDoc([
        minimalEntity("UserProfile", { display_name: { type: "string" } }),
        minimalEntity("user_profile", { email: { type: "string" } }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(colliding, { isProxy: types.isProxy }),
      "DUPLICATE_NAME",
    );
    // A declared property colliding with a reserved system column.
    const reserved = markValidated(
      entityDoc([
        minimalEntity("Customer", {
          tenant_id: { type: "string" },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(reserved, { isProxy: types.isProxy }),
      "DUPLICATE_NAME",
    );
  });

  it("refuses_non_array_entities_or_enum_values", () => {
    // entities: a non-array fails the structural AST gate.
    const nonArrayEntities = markValidated({
      ...entityDoc([]),
      entities: "nope",
    } as unknown as OntologyDocument);
    expectErr(
      compileMcpReadTools(nonArrayEntities, { isProxy: types.isProxy }),
      "MALFORMED_ONTOLOGY",
    );
    // enum_values: a non-array leaf list is refused by the normaliser.
    const nonArrayEnum = markValidated(
      entityDoc([
        minimalEntity("Customer", {
          status: { type: "enum", enum_values: "open" as never },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(nonArrayEnum, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    // identity_keys: a non-array leaf list is refused by the normaliser.
    const nonArrayIdentity = markValidated(
      entityDoc([
        {
          name: "Customer",
          sensitivity_group: "general",
          identity_keys: "email" as never,
          properties: { email: { type: "string" } },
        },
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(nonArrayIdentity, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    // provenance: a non-array leaf list is refused by the normaliser.
    const nonArrayProvenance = markValidated(
      entityDoc([
        {
          name: "Customer",
          sensitivity_group: "general",
          identity_keys: [],
          provenance: "seed" as never,
          properties: { email: { type: "string" } },
        },
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(nonArrayProvenance, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    // access.roles[role]: a non-array group list is refused by the normaliser.
    const nonArrayRole = markValidated({
      ...entityDoc([]),
      access: { roles: { owner: "general" } },
    } as unknown as OntologyDocument);
    expectErr(
      compileMcpReadTools(nonArrayRole, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_null_document_and_nested_null_nodes_with_HOSTILE_INPUT", () => {
    expectErr(
      compileMcpReadTools(null as unknown as Validated<OntologyDocument>, {
        isProxy: types.isProxy,
      }),
      "HOSTILE_INPUT",
    );
    const nestedNull = markValidated(
      entityDoc([
        {
          name: "Customer",
          sensitivity_group: "general",
          identity_keys: [],
          properties: { email: null as never },
        },
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(nestedNull, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_throwing_or_accessor_getter_without_invoking_it", () => {
    // An accessor-backed entity field is refused WITHOUT invoking the getter.
    let getterInvoked = false;
    const entity: Record<string, unknown> = {
      sensitivity_group: "general",
      identity_keys: [],
      properties: { email: { type: "string" } },
    };
    Object.defineProperty(entity, "name", {
      enumerable: true,
      get() {
        getterInvoked = true;
        return "Customer";
      },
    });
    const accessorDoc = markValidated(
      entityDoc([entity as never]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(accessorDoc, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    expect(getterInvoked).toBe(false);
  });

  it("refuses_proxy_node_with_HOSTILE_INPUT", () => {
    const proxyDoc = new Proxy(
      { [validatedBrand]: "OntologyAst", value: entityDoc([]) },
      {},
    ) as unknown as Validated<OntologyDocument>;
    expectErr(
      compileMcpReadTools(proxyDoc, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    // A Proxy nested inside an entity is refused as well.
    const nestedProxy = markValidated(
      entityDoc([
        new Proxy(
          {
            name: "Customer",
            sensitivity_group: "general",
            identity_keys: [],
            properties: { email: { type: "string" } },
          },
          {},
        ) as never,
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(nestedProxy, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_prototype_polluting_key_with_PROTOTYPE_POLLUTION", () => {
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
      compileMcpReadTools(polluted as unknown as Validated<OntologyDocument>, {
        isProxy: types.isProxy,
      }),
      "PROTOTYPE_POLLUTION",
    );
  });

  it("refuses_oversized_document_exceeding_bounds_with_BOUNDS_EXCEEDED", () => {
    // An entity whose properties object carries more own keys than
    // MAX_OBJECT_FIELDS is refused before any per-key work.
    const tooManyKeys = markValidated(
      entityDoc([
        {
          name: "Customer",
          sensitivity_group: "general",
          identity_keys: [],
          properties: Object.fromEntries(
            Array.from({ length: MAX_OBJECT_FIELDS + 1 }, (_, i) => [
              `field_${i}`,
              { type: "string" as const },
            ]),
          ),
        },
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpReadTools(tooManyKeys, { isProxy: types.isProxy }),
      "BOUNDS_EXCEEDED",
    );

    // A document whose total leaf count exceeds MAX_SERIALIZE_NODES — every
    // individual array stays inside its per-array bound.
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
    expectErr(
      compileMcpReadTools(oversized, { isProxy: types.isProxy }),
      "BOUNDS_EXCEEDED",
    );
  });

  it("refuses_missing_or_throwing_isProxy_detector_with_HOSTILE_INPUT", () => {
    // A missing detector is refused per-emit, fail closed.
    expectErr(
      compileMcpReadTools(markValidated(entityDoc([])), {
        isProxy: undefined as never,
      }),
      "HOSTILE_INPUT",
    );
    // A throwing detector is a refusal — fail closed.
    expectErr(
      compileMcpReadTools(markValidated(entityDoc([])), {
        isProxy: () => {
          throw new Error("detector exploded");
        },
      }),
      "HOSTILE_INPUT",
    );
    // The emitter refuses the same way: construction does not throw, and
    // `.emit(...)` fails closed per-emit.
    let detectorless!: ReturnType<typeof createMcpReadToolEmitter>;
    expect(() => {
      detectorless = createMcpReadToolEmitter({
        isProxy: undefined,
      } as unknown as { isProxy: typeof types.isProxy });
    }).not.toThrow();
    expectErr(detectorless.emit(markValidated(entityDoc([]))), "HOSTILE_INPUT");
    // A throwing detector is stored as-is at construction and refused
    // per-emit with the same HOSTILE_INPUT code.
    let throwingDetector!: ReturnType<typeof createMcpReadToolEmitter>;
    expect(() => {
      throwingDetector = createMcpReadToolEmitter({
        isProxy: () => {
          throw new Error("detector exploded");
        },
      } as unknown as { isProxy: typeof types.isProxy });
    }).not.toThrow();
    expectErr(
      throwingDetector.emit(markValidated(entityDoc([]))),
      "HOSTILE_INPUT",
    );
  });
});
