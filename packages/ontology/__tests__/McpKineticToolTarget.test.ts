// packages/ontology/__tests__/McpKineticToolTarget.test.ts
//
// HXO6: MCP kinetic tool descriptors with human-approval gates — golden
// snapshot, byte stability, `requires_approval` contract semantics,
// deep-freeze immutability, and every fail-closed refusal path. Each title
// states what the test asserts; each refusal test pins the SPECIFIC error
// code of its hostile path.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import {
  MAX_ACTIONS,
  MAX_ENTITIES,
  MAX_ENUM_VALUES,
  MAX_OBJECT_FIELDS,
  MAX_SERIALIZE_NODES,
  OntologyCodecError,
  compileMcpKineticTools,
  createMcpKineticToolEmitter,
  decodeOntologySource,
  type McpKineticToolTargetOptions,
  type OntologyDocument,
  normalizeOntologyAst,
  serializeOntologyAst,
  type Validated,
} from "../src/index.js";
import { markValidated, validatedBrand } from "../src/core/OntologyAst.js";

const KNOWN_BOUNDED_CONTEXTS = new Set(["intake", "projects", "billing"]);
const FIXTURE_URL = new URL(
  "./fixtures/customer-project.ontology.json",
  import.meta.url,
);
const SNAPSHOT_URL = new URL(
  "./snapshots/customer-project.mcp-kinetic-tools.json.snap",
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

function kineticDoc(actions: unknown[]): OntologyDocument {
  return {
    schema_version: "1.0",
    access: { roles: { owner: ["general"] } },
    entities: [
      {
        name: "Invoice",
        sensitivity_group: "general",
        identity_keys: [],
        properties: { amount: { type: "number" }, status: { type: "string" } },
      },
    ],
    links: [],
    kinetic_actions: actions as OntologyDocument["kinetic_actions"],
  };
}

function minimalAction(
  name: string,
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    name,
    bounded_context: "billing",
    target: "Invoice",
    allowed_roles: ["owner"],
    payload: { amount: { type: "number" } },
    invariants: [],
    ...overrides,
  };
}

const emitter = createMcpKineticToolEmitter({ isProxy: types.isProxy });

describe("McpKineticToolTarget — positive compilation", () => {
  it("mcp_kinetic_tools_matches_golden_snapshot", () => {
    const result = emitter.emit(decodeFixture());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toHaveLength(1);
    expect(result.value[0].path).toBe("mcp-kinetic-tools.json");
    expect(result.value[0].content).toBe(readFileSync(SNAPSHOT_URL, "utf8"));
  });

  it("mcp_kinetic_tools_is_byte_stable_across_input_ordering", () => {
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

  it("mcp_kinetic_tools_requires_approval_contract_semantics", () => {
    // Absent `requires_approval` defaults to required (fail closed).
    const absent = compileMcpKineticTools(
      markValidated(kineticDoc([minimalAction("stage_invoice_entry")])),
      { isProxy: types.isProxy },
    );
    expect(absent.success).toBe(true);
    if (!absent.success) return;
    expect(absent.value[0].approvalGate.required).toBe(true);

    // `requires_approval: false` yields an approval-free action.
    const free = compileMcpKineticTools(
      markValidated(
        kineticDoc([
          minimalAction("stage_invoice_entry", { requires_approval: false }),
        ]) as unknown as OntologyDocument,
      ),
      { isProxy: types.isProxy },
    );
    expect(free.success).toBe(true);
    if (!free.success) return;
    expect(free.value[0].approvalGate.required).toBe(false);

    // `requires_approval: true` yields a required action.
    const required = compileMcpKineticTools(
      markValidated(
        kineticDoc([
          minimalAction("stage_invoice_entry", { requires_approval: true }),
        ]) as unknown as OntologyDocument,
      ),
      { isProxy: types.isProxy },
    );
    expect(required.success).toBe(true);
    if (!required.success) return;
    expect(required.value[0].approvalGate.required).toBe(true);
  });

  it("mcp_kinetic_tools_requires_approval_round_trips_through_codec", () => {
    // Present: preserved through normalize + serialize.
    const withField = JSON.stringify(
      kineticDoc([
        minimalAction("stage_invoice_entry", { requires_approval: false }),
      ]),
    );
    const decodedPresent = decodeOntologySource(withField, {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    expect(decodedPresent.success).toBe(true);
    if (!decodedPresent.success) return;
    const normalized = normalizeOntologyAst(decodedPresent.value);
    const serialized = serializeOntologyAst(normalized);
    expect(serialized).toContain('"requires_approval": false');

    // Absent: stays absent (no `requires_approval` key emitted).
    const withoutField = JSON.stringify(
      kineticDoc([minimalAction("stage_invoice_entry")]),
    );
    const decodedAbsent = decodeOntologySource(withoutField, {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    expect(decodedAbsent.success).toBe(true);
    if (!decodedAbsent.success) return;
    const serializedAbsent = serializeOntologyAst(
      normalizeOntologyAst(decodedAbsent.value),
    );
    expect(serializedAbsent).not.toContain("requires_approval");
  });

  it("refuses_forged_non_boolean_requires_approval_with_HOSTILE_INPUT_on_serialise", () => {
    // A `Validated`-branded document forged outside the codec must still be
    // refused by the serialiser: `requires_approval` present but not boolean.
    const forged = markValidated(
      kineticDoc([
        minimalAction("stage_invoice_entry", { requires_approval: "yes" }),
      ]),
    );
    let error: OntologyCodecError | undefined;
    try {
      serializeOntologyAst(forged);
    } catch (caught) {
      error = caught as OntologyCodecError;
    }
    expect(error).toBeInstanceOf(OntologyCodecError);
    expect(error?.code).toBe("HOSTILE_INPUT");
    expect(error?.path).toBe("ontology.kinetic_actions[0].requires_approval");
  });

  it("mcp_kinetic_tools_descriptors_are_deep_frozen", () => {
    const result = compileMcpKineticTools(decodeFixture(), {
      isProxy: types.isProxy,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const descriptor = result.value[0];
    expect(() => {
      (descriptor.approvalGate as { required: boolean }).required = false;
    }).toThrow(TypeError);
    expect(() => {
      (descriptor.allowedRoles as string[]).push("x");
    }).toThrow(TypeError);
    const property = Object.values(descriptor.inputSchema.properties)[0];
    expect(() => {
      (property as { type: string }).type = "string";
    }).toThrow(TypeError);
    // The inputSchema object itself is frozen — the entire descriptor graph
    // is immutable.
    expect(() => {
      (descriptor.inputSchema as { type: string }).type = "string";
    }).toThrow(TypeError);
    expect(() => {
      (descriptor.inputSchema.required as string[]).push("x");
    }).toThrow(TypeError);
    expect(() => {
      (descriptor.invariants[0] as { field: string }).field = "x";
    }).toThrow(TypeError);
    // The copied enum arrays inside inputSchema are frozen too — the whole
    // descriptor graph is immutable.
    const enumDoc = markValidated(
      kineticDoc([
        minimalAction("act", {
          payload: {
            status: { type: "enum", enum_values: ["open", "closed"] },
          },
        }),
      ]) as unknown as OntologyDocument,
    );
    const enumResult = compileMcpKineticTools(enumDoc, {
      isProxy: types.isProxy,
    });
    expect(enumResult.success).toBe(true);
    if (!enumResult.success) return;
    const enumProperty = Object.values(
      enumResult.value[0].inputSchema.properties,
    )[0] as unknown as { enum: string[] };
    expect(enumProperty.enum).toEqual(["closed", "open"]);
    expect(() => {
      enumProperty.enum.push("ghost");
    }).toThrow(TypeError);
    expect(() => {
      enumProperty.enum[0] = "ghost";
    }).toThrow(TypeError);
    expect(enumProperty.enum).toEqual(["closed", "open"]);
    expect(() => {
      (result.value as unknown[]).push({} as never);
    }).toThrow(TypeError);
  });

  it("mcp_kinetic_tools_returns_ok_empty_for_empty_kinetic_actions", () => {
    const compiled = compileMcpKineticTools(markValidated(kineticDoc([])), {
      isProxy: types.isProxy,
    });
    expect(compiled).toEqual({ success: true, value: [] });
    const emitted = emitter.emit(markValidated(kineticDoc([])));
    expect(emitted).toEqual({
      success: true,
      value: [{ path: "mcp-kinetic-tools.json", content: "[]\n" }],
    });
  });

  it("mcp_kinetic_tools_builds_input_schema_and_invariants", () => {
    const result = compileMcpKineticTools(decodeFixture(), {
      isProxy: types.isProxy,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const descriptor = result.value[0];
    expect(descriptor.name).toBe("stage_invoice_entry");
    expect(descriptor.readOnly).toBe(false);
    expect(descriptor.target).toBe("Project");
    expect(descriptor.boundedContext).toBe("billing");
    expect(descriptor.allowedRoles).toEqual(["finance_clerk", "owner"]);
    expect(descriptor.approvalGate).toEqual({
      required: true,
      allowedRoles: ["finance_clerk", "owner"],
    });
    expect(descriptor.inputSchema.required).toEqual(["amount", "invoice_ref"]);
    expect(descriptor.inputSchema.additionalProperties).toBe(false);
    expect(descriptor.inputSchema.properties.amount).toEqual({
      type: "number",
    });
    expect(descriptor.invariants).toEqual([
      { scope: "entity", field: "amount", op: "gt", value: 0 },
      { scope: "target", field: "status", op: "neq", value: "closed" },
    ]);
  });
});

describe("McpKineticToolTarget — fail-closed refusals", () => {
  it("refuses_unbranded_raw_ontology_document_with_HOSTILE_INPUT", () => {
    const raw = kineticDoc([]) as unknown as Validated<OntologyDocument>;
    expectErr(
      compileMcpKineticTools(raw, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    expectErr(emitter.emit(raw), "HOSTILE_INPUT");
  });

  it("refuses_null_document_and_nested_null_nodes_with_HOSTILE_INPUT", () => {
    expectErr(
      compileMcpKineticTools(null as unknown as Validated<OntologyDocument>, {
        isProxy: types.isProxy,
      }),
      "HOSTILE_INPUT",
    );
    const nullPayload = markValidated(
      kineticDoc([
        minimalAction("act", {
          payload: { amount: null as unknown as { type: "number" } },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(nullPayload, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    const nullInvariant = markValidated(
      kineticDoc([
        minimalAction("act", {
          invariants: [null as unknown as Record<string, unknown>],
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(nullInvariant, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_missing_or_throwing_isProxy_detector_with_HOSTILE_INPUT", () => {
    const doc = markValidated(kineticDoc([]));
    expectErr(compileMcpKineticTools(doc, undefined as never), "HOSTILE_INPUT");
    expectErr(
      compileMcpKineticTools(doc, {
        isProxy: "nope" as unknown as typeof types.isProxy,
      }),
      "HOSTILE_INPUT",
    );
    expectErr(
      compileMcpKineticTools(doc, {
        isProxy: () => {
          throw new Error("boom");
        },
      }),
      "HOSTILE_INPUT",
    );
    // The emitter fails closed per-emit on a missing / throwing detector.
    expectErr(
      createMcpKineticToolEmitter(undefined as never).emit(doc),
      "HOSTILE_INPUT",
    );
    expectErr(
      createMcpKineticToolEmitter({
        isProxy: () => {
          throw new Error("boom");
        },
      }).emit(doc),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_top_level_and_nested_proxy_nodes_with_HOSTILE_INPUT", () => {
    const proxyDoc = new Proxy(
      { [validatedBrand]: "OntologyAst", value: kineticDoc([]) },
      {},
    ) as unknown as Validated<OntologyDocument>;
    expectErr(
      compileMcpKineticTools(proxyDoc, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    const nestedProxy = markValidated(
      kineticDoc([
        new Proxy(minimalAction("act"), {}) as never,
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(nestedProxy, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_accessor_or_throwing_getter_without_invoking_it", () => {
    let getterInvoked = false;
    const action: Record<string, unknown> = {
      bounded_context: "billing",
      target: "Invoice",
      allowed_roles: ["owner"],
      payload: { amount: { type: "number" } },
      invariants: [],
    };
    Object.defineProperty(action, "name", {
      enumerable: true,
      get() {
        getterInvoked = true;
        return "act";
      },
    });
    const accessorDoc = markValidated(
      kineticDoc([action]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(accessorDoc, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    expect(getterInvoked).toBe(false);

    // An accessor-backed `requires_approval` is refused without invoking it.
    let approvalInvoked = false;
    const approvalAction = minimalAction("act");
    Object.defineProperty(approvalAction, "requires_approval", {
      enumerable: true,
      get() {
        approvalInvoked = true;
        return false;
      },
    });
    const approvalDoc = markValidated(
      kineticDoc([approvalAction]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(approvalDoc, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    expect(approvalInvoked).toBe(false);
  });

  it("refuses_prototype_polluting_key_with_PROTOTYPE_POLLUTION", () => {
    const polluted = Object.assign({}, markValidated(kineticDoc([]))) as Record<
      PropertyKey,
      unknown
    >;
    Object.defineProperty(polluted, "__proto__", {
      value: {},
      enumerable: true,
      writable: true,
    });
    expectErr(
      compileMcpKineticTools(
        polluted as unknown as Validated<OntologyDocument>,
        {
          isProxy: types.isProxy,
        },
      ),
      "PROTOTYPE_POLLUTION",
    );
  });

  it("refuses_malformed_ast_structure_with_MALFORMED_ONTOLOGY", () => {
    const malformed = markValidated({
      schema_version: "1.0",
    } as unknown as OntologyDocument);
    expectErr(
      compileMcpKineticTools(malformed, { isProxy: types.isProxy }),
      "MALFORMED_ONTOLOGY",
    );
    const badVersion = markValidated({
      ...kineticDoc([]),
      schema_version: "9.9",
    } as unknown as OntologyDocument);
    expectErr(
      compileMcpKineticTools(badVersion, { isProxy: types.isProxy }),
      "MALFORMED_ONTOLOGY",
    );
    const nonArrayActions = markValidated({
      ...kineticDoc([]),
      kinetic_actions: "nope",
    } as unknown as OntologyDocument);
    expectErr(
      compileMcpKineticTools(nonArrayActions, { isProxy: types.isProxy }),
      "MALFORMED_ONTOLOGY",
    );
  });

  it("refuses_non_boolean_requires_approval_in_codec_with_MALFORMED_ONTOLOGY", () => {
    const result = decodeOntologySource(
      JSON.stringify(
        kineticDoc([minimalAction("act", { requires_approval: "yes" })]),
      ),
      {
        parse: JSON.parse,
        isProxy: types.isProxy,
        knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
      },
    );
    const error = expectErr(result, "MALFORMED_ONTOLOGY");
    expect(error.path).toContain("requires_approval");
  });

  it("refuses_malformed_invariants_array_with_HOSTILE_INPUT_or_MALFORMED_ONTOLOGY", () => {
    // Non-array invariants: refused by the normaliser.
    const nonArray = markValidated(
      kineticDoc([
        minimalAction("act", { invariants: "nope" }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(nonArray, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    // Non-object invariant item (refused by the normaliser's own-field read).
    const nonObjectItem = markValidated(
      kineticDoc([
        minimalAction("act", { invariants: ["nope"] }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(nonObjectItem, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    // Invalid scope.
    const badScope = markValidated(
      kineticDoc([
        minimalAction("act", {
          invariants: [
            { scope: "cosmos", field: "amount", op: "gt", value: 0 },
          ],
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(badScope, { isProxy: types.isProxy }),
      "MALFORMED_ONTOLOGY",
    );
    // Missing value.
    const missingValue = markValidated(
      kineticDoc([
        minimalAction("act", {
          invariants: [{ scope: "entity", field: "amount", op: "gt" }],
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(missingValue, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_invalid_action_identifier_with_INVALID_IDENTIFIER", () => {
    const bad = markValidated(
      kineticDoc([minimalAction("9bad_name")]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(bad, { isProxy: types.isProxy }),
      "INVALID_IDENTIFIER",
    );
  });

  it("refuses_colliding_kinetic_tool_names_with_DUPLICATE_NAME", () => {
    // `StageInvoice` and `stage_invoice` both produce `stage_invoice`.
    const colliding = markValidated(
      kineticDoc([
        minimalAction("StageInvoice"),
        minimalAction("stage_invoice"),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(colliding, { isProxy: types.isProxy }),
      "DUPLICATE_NAME",
    );
  });

  it("refuses_unknown_target_entity_with_UNKNOWN_ENTITY", () => {
    const unknownTarget = markValidated(
      kineticDoc([
        minimalAction("act", { target: "Ghost" }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(unknownTarget, { isProxy: types.isProxy }),
      "UNKNOWN_ENTITY",
    );
  });

  it("refuses_unknown_allowed_role_with_UNKNOWN_ROLE", () => {
    const unknownRole = markValidated(
      kineticDoc([
        minimalAction("act", { allowed_roles: ["ghost_role"] }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(unknownRole, { isProxy: types.isProxy }),
      "UNKNOWN_ROLE",
    );
  });

  it("refuses_unsupported_payload_property_type_with_UNSUPPORTED_TYPE", () => {
    const unknownType = markValidated(
      kineticDoc([
        minimalAction("act", {
          payload: { embedding: { type: "vector" } },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(unknownType, { isProxy: types.isProxy }),
      "UNSUPPORTED_TYPE",
    );
    const emptyEnum = markValidated(
      kineticDoc([
        minimalAction("act", {
          payload: { status: { type: "enum", enum_values: [] } },
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(emptyEnum, { isProxy: types.isProxy }),
      "UNSUPPORTED_TYPE",
    );
  });

  it("refuses_actions_exceeding_MAX_ACTIONS_with_BOUNDS_EXCEEDED", () => {
    const tooMany = markValidated(
      kineticDoc(
        Array.from({ length: MAX_ACTIONS + 1 }, (_, i) =>
          minimalAction(`action_${i}`),
        ),
      ) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(tooMany, { isProxy: types.isProxy }),
      "BOUNDS_EXCEEDED",
    );
  });

  it("refuses_oversized_document_exceeding_MAX_SERIALIZE_NODES_with_BOUNDS_EXCEEDED", () => {
    // An action whose payload object carries more own keys than
    // MAX_OBJECT_FIELDS is refused before any per-key work.
    const tooManyKeys = markValidated(
      kineticDoc([
        minimalAction("act", {
          payload: Object.fromEntries(
            Array.from({ length: MAX_OBJECT_FIELDS + 1 }, (_, i) => [
              `field_${i}`,
              { type: "string" as const },
            ]),
          ),
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(tooManyKeys, { isProxy: types.isProxy }),
      "BOUNDS_EXCEEDED",
    );

    // A document whose total node count exceeds MAX_SERIALIZE_NODES — every
    // individual object stays inside MAX_OBJECT_FIELDS (64 actions, each with
    // 32 payload properties: 64 * 34 nodes plus the document shell > 2048).
    const oversized = markValidated(
      kineticDoc(
        Array.from({ length: MAX_ACTIONS }, (_, i) =>
          minimalAction(`oversize_action_${i}`, {
            payload: Object.fromEntries(
              Array.from({ length: 32 }, (_, j) => [
                `field_${j}`,
                { type: "string" as const },
              ]),
            ),
          }),
        ),
      ) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(oversized, { isProxy: types.isProxy }),
      "BOUNDS_EXCEEDED",
    );
  });

  it("refuses_hostile_or_oversized_input_in_deterministicKineticToolJson", async () => {
    const { deterministicKineticToolJson } = await import("../src/index.js");
    // Proxy input.
    expectErr(
      deterministicKineticToolJson(new Proxy({}, {}), {
        isProxy: types.isProxy,
      }),
      "HOSTILE_INPUT",
    );
    // Accessor input (getter never invoked).
    let invoked = false;
    const accessor = {};
    Object.defineProperty(accessor, "key", {
      enumerable: true,
      get() {
        invoked = true;
        return 1;
      },
    });
    expectErr(
      deterministicKineticToolJson(accessor, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
    expect(invoked).toBe(false);
    // Prototype-polluting key.
    const polluted: Record<string, unknown> = {};
    Object.defineProperty(polluted, "__proto__", {
      value: {},
      enumerable: true,
      writable: true,
    });
    expectErr(
      deterministicKineticToolJson(polluted, { isProxy: types.isProxy }),
      "PROTOTYPE_POLLUTION",
    );
    // Non-finite number.
    expectErr(
      deterministicKineticToolJson(
        { amount: Number.NaN },
        {
          isProxy: types.isProxy,
        },
      ),
      "HOSTILE_INPUT",
    );
    // Depth bound.
    let deep: unknown = "leaf";
    for (let i = 0; i < 64; i++) {
      deep = { nested: deep };
    }
    expectErr(
      deterministicKineticToolJson(deep, { isProxy: types.isProxy }),
      "BOUNDS_EXCEEDED",
    );
    // Node bound.
    const wide: Record<string, unknown> = {};
    for (let i = 0; i <= MAX_SERIALIZE_NODES; i++) {
      wide[`k${i}`] = i;
    }
    expectErr(
      deterministicKineticToolJson(wide, { isProxy: types.isProxy }),
      "BOUNDS_EXCEEDED",
    );
    // Missing detector fails closed.
    expectErr(
      deterministicKineticToolJson({}, undefined as never),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_hostile_arrays_in_deterministicKineticToolJson_with_HOSTILE_INPUT", async () => {
    const { deterministicKineticToolJson } = await import("../src/index.js");
    // An accessor-backed index is refused without invoking its getter.
    let getterInvoked = false;
    const accessorArray: unknown[] = [1, 2];
    Object.defineProperty(accessorArray, 1, {
      enumerable: true,
      get() {
        getterInvoked = true;
        return 2;
      },
    });
    expectErr(
      deterministicKineticToolJson(accessorArray, {
        isProxy: types.isProxy,
      }),
      "HOSTILE_INPUT",
    );
    expect(getterInvoked).toBe(false);

    // A sparse array (a hole) is refused.
    const sparse: string[] = ["a", "b"];
    sparse.length = 3;
    expectErr(
      deterministicKineticToolJson(sparse, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );

    // An extra own key (`__proto__`) on an array is refused.
    const polluted: unknown[] = [1, 2];
    Object.defineProperty(polluted, "__proto__", {
      value: {},
      enumerable: true,
      writable: true,
    });
    expectErr(
      deterministicKineticToolJson(polluted, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );

    // An EMPTY array with an extra own key (`__proto__`) is still refused —
    // the empty-array fast path only applies after the own-key check.
    const emptyPolluted: unknown[] = [];
    Object.defineProperty(emptyPolluted, "__proto__", {
      value: {},
      enumerable: true,
      writable: true,
    });
    expectErr(
      deterministicKineticToolJson(emptyPolluted, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("validates_empty_array_with_own_symbol_key_with_HOSTILE_INPUT", async () => {
    const { deterministicKineticToolJson } = await import("../src/index.js");
    const symbolPoisoned: unknown[] = [];
    const marker = Symbol("poison");
    Object.defineProperty(symbolPoisoned, marker, {
      value: true,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    expectErr(
      deterministicKineticToolJson(symbolPoisoned, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("validates_in_list_values_element_by_element_with_HOSTILE_INPUT", () => {
    // `[true]` — every element must be a string or a finite number.
    const booleanElement = markValidated(
      kineticDoc([
        minimalAction("act", {
          invariants: [
            { scope: "entity", field: "status", op: "in", value: [true] },
          ],
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(booleanElement, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );

    // A sparse `in` list is refused.
    const sparseList: string[] = ["open"];
    sparseList.length = 2;
    const sparse = markValidated(
      kineticDoc([
        minimalAction("act", {
          invariants: [
            { scope: "entity", field: "status", op: "in", value: sparseList },
          ],
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(sparse, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );

    // A hostiled `in` list: an own `every` method returning true and a
    // `true` element — refused with HOSTILE_INPUT by the document preflight
    // (non-enumerable own keys are refused before the clone).
    const methodPoisoned: string[] = ["open", true] as unknown as string[];
    Object.defineProperty(methodPoisoned, "every", {
      value: () => true,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const poisoned = markValidated(
      kineticDoc([
        minimalAction("act", {
          invariants: [
            {
              scope: "entity",
              field: "status",
              op: "in",
              value: methodPoisoned,
            },
          ],
        }),
      ]) as unknown as OntologyDocument,
    );
    expectErr(
      compileMcpKineticTools(poisoned, { isProxy: types.isProxy }),
      "HOSTILE_INPUT",
    );

    // An EMPTY `in` list is accepted (the decoder accepts it too).
    const empty = markValidated(
      kineticDoc([
        minimalAction("act", {
          invariants: [
            { scope: "entity", field: "status", op: "in", value: [] },
          ],
        }),
      ]) as unknown as OntologyDocument,
    );
    expect(
      compileMcpKineticTools(empty, { isProxy: types.isProxy }).success,
    ).toBe(true);
  });

  it("refuses_non_object_and_revoked_proxy_options_with_HOSTILE_INPUT", () => {
    const doc = markValidated(kineticDoc([]));
    for (const bad of [undefined, null, 42, "options", [], [{}]]) {
      expectErr(
        compileMcpKineticTools(
          doc,
          bad as unknown as McpKineticToolTargetOptions,
        ),
        "HOSTILE_INPUT",
      );
      // Emitted nothing — the emitter surfaces the same refusal per-emit.
      expectErr(
        createMcpKineticToolEmitter(
          bad as unknown as McpKineticToolTargetOptions,
        ).emit(doc),
        "HOSTILE_INPUT",
      );
    }
    // A REVOKED Proxy as the options bag is refused (any probe throws).
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expectErr(
      compileMcpKineticTools(
        doc,
        proxy as unknown as McpKineticToolTargetOptions,
      ),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_accessor_options_without_invoking_getter_with_HOSTILE_INPUT", () => {
    const doc = markValidated(kineticDoc([]));
    let getterInvoked = false;
    for (const key of ["isProxy", "profile"] as const) {
      const bag: Record<string, unknown> = {};
      Object.defineProperty(bag, key, {
        enumerable: true,
        get() {
          getterInvoked = true;
          throw new Error("getter must never be invoked");
        },
      });
      expectErr(
        compileMcpKineticTools(
          doc,
          bag as unknown as McpKineticToolTargetOptions,
        ),
        "HOSTILE_INPUT",
      );
      expect(getterInvoked).toBe(false);
      expectErr(
        createMcpKineticToolEmitter(
          bag as unknown as McpKineticToolTargetOptions,
        ).emit(doc),
        "HOSTILE_INPUT",
      );
      expect(getterInvoked).toBe(false);
    }
  });

  it("refuses_throwing_reflection_options_without_echoing_the_trap_error", () => {
    // A hostile options Proxy whose `getOwnPropertyDescriptor` trap throws
    // must be refused as HOSTILE_INPUT, and the refusal message must be a
    // generic reflection-failure message — the thrown value's text (which
    // the attacker controls) is never echoed back.
    const doc = markValidated(kineticDoc([]));
    const SECRET = "SECRET-credential-material-0xDEADBEEF";
    const bag = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error(`${SECRET} leaked from the descriptor trap`);
        },
      },
    );
    const direct = expectErr(
      compileMcpKineticTools(
        doc,
        bag as unknown as McpKineticToolTargetOptions,
      ),
      "HOSTILE_INPUT",
    );
    expect(direct.message).not.toContain(SECRET);
    expect(direct.message).toContain("reflection threw");
    const viaEmitter = expectErr(
      createMcpKineticToolEmitter(
        bag as unknown as McpKineticToolTargetOptions,
      ).emit(doc),
      "HOSTILE_INPUT",
    );
    expect(viaEmitter.message).not.toContain(SECRET);
    expect(viaEmitter.message).toContain("reflection threw");
  });

  it("refuses_polluting_options_keys_with_PROTOTYPE_POLLUTION", () => {
    const doc = markValidated(kineticDoc([]));
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const bag: Record<string, unknown> = { isProxy: types.isProxy };
      Object.defineProperty(bag, key, {
        value: {},
        enumerable: true,
        writable: true,
      });
      const result = compileMcpKineticTools(
        doc,
        bag as unknown as McpKineticToolTargetOptions,
      );
      expectErr(result, "PROTOTYPE_POLLUTION");
      if (result.success) return;
      expect((result.error as OntologyCodecError).path).toBe("options");
    }
  });

  it("refuses_unknown_options_keys_with_HOSTILE_INPUT", () => {
    const doc = markValidated(kineticDoc([]));
    const stringKey: { isProxy: typeof types.isProxy; extra: string } = {
      isProxy: types.isProxy,
      extra: "nope",
    };
    expectErr(
      compileMcpKineticTools(
        doc,
        stringKey as unknown as McpKineticToolTargetOptions,
      ),
      "HOSTILE_INPUT",
    );
    const symbolKey: Record<PropertyKey, unknown> = {
      isProxy: types.isProxy,
    };
    const marker = Symbol("poison");
    Object.defineProperty(symbolKey, marker, {
      value: true,
      enumerable: true,
      writable: true,
    });
    expectErr(
      compileMcpKineticTools(
        doc,
        symbolKey as unknown as McpKineticToolTargetOptions,
      ),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_unknown_profile_with_HOSTILE_INPUT", () => {
    const doc = markValidated(kineticDoc([]));
    const result = compileMcpKineticTools(doc, {
      isProxy: types.isProxy,
      profile: "aggressive" as never,
    });
    expectErr(result, "HOSTILE_INPUT");
    if (result.success) return;
    expect((result.error as OntologyCodecError).path).toBe("options.profile");
  });

  it("refuses_read_only_profile_on_kinetic_emitters_with_UNSUPPORTED_TYPE", () => {
    const doc = decodeFixture();
    const direct = compileMcpKineticTools(doc, {
      isProxy: types.isProxy,
      profile: "read-only",
    });
    expectErr(direct, "UNSUPPORTED_TYPE");
    if (direct.success) return;
    expect((direct.error as OntologyCodecError).path).toBe("options.profile");
    // Emitting nothing: the emitter surfaces the same refusal per-emit.
    const viaEmitter = createMcpKineticToolEmitter({
      isProxy: types.isProxy,
      profile: "read-only",
    }).emit(doc);
    expectErr(viaEmitter, "UNSUPPORTED_TYPE");
    if (viaEmitter.success) return;
    expect((viaEmitter.error as OntologyCodecError).path).toBe(
      "options.profile",
    );
  });

  it("refuses_long_leaf_arrays_exhausting_MAX_SERIALIZE_NODES_with_BOUNDS_EXCEEDED", () => {
    // MAX_ENTITIES entities (64), each carrying ONE enum leaf array of
    // MAX_ENUM_VALUES - 1 strings — every individual array is inside its
    // per-array bound, yet the cumulative per-element charges in
    // copyLeafArray exhaust MAX_SERIALIZE_NODES (2048). The odd length
    // shifts the alignment so the budget is exhausted on an ELEMENT bump,
    // not on an array-path bump.
    const doc = markValidated({
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: Array.from({ length: MAX_ENTITIES }, (_, i) => ({
        name: `Entity_${i}`,
        sensitivity_group: "general",
        identity_keys: [],
        properties: {
          status: {
            type: "enum",
            enum_values: Array.from(
              { length: MAX_ENUM_VALUES - 1 },
              (_, j) => `value_${j}`,
            ),
          },
        },
      })),
      links: [],
      kinetic_actions: [],
    } as unknown as OntologyDocument);
    let error: OntologyCodecError | undefined;
    try {
      normalizeOntologyAst(doc);
    } catch (caught) {
      error = caught as OntologyCodecError;
    }
    expect(error).toBeInstanceOf(OntologyCodecError);
    expect(error?.code).toBe("BOUNDS_EXCEEDED");
    // The failure is charged against an ELEMENT path, not the array path.
    expect(error?.path).toContain("enum_values[");
  });
});
