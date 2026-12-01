// packages/ontology/__tests__/SampleShapeCheck.test.ts
//
// HXO19: golden shape derivation, sample shape checking, the no-value-leak
// invariant, byte-stable serialisation, and the refusal contract for the
// pure core SampleShapeCheck module.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import { describe, expect, it } from "vitest";

import {
  checkSampleShapes,
  decodeOntologySource,
  deriveOntologyShapes,
  MAX_PARSE_BUDGET_MS,
  MAX_RECORDS_PER_FILE,
  MAX_STRING_LENGTH,
  OntologyCodecError,
  serializeSampleShapeReport,
  type OntologyDocument,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

const isProxy = types.isProxy;
const KNOWN_BOUNDED_CONTEXTS = new Set(["intake", "projects", "billing"]);

const FIXTURE_URL = new URL(
  "./fixtures/customer-project.ontology.json",
  import.meta.url,
);

function validOptions(): { isProxy: (value: unknown) => boolean } {
  return { isProxy };
}

function decodeGolden() {
  const result = decodeOntologySource(readFileSync(FIXTURE_URL, "utf8"), {
    parse: JSON.parse,
    isProxy,
    knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
  });
  if (!result.success) {
    throw new Error(`golden fixture refused: ${String(result.error)}`);
  }
  return result.value;
}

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

const UUID_A = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const UUID_B = "9b2f8c40-1111-2222-3333-444455556666";

/** A minimal valid sample export for the golden Customer/Project ontology. */
function validSample(): Record<string, unknown> {
  return {
    source: "unit-test",
    entities: {
      Customer: [
        {
          id: UUID_A,
          email: "a@example.com",
          display_name: "A",
          is_active: true,
        },
      ],
      Project: [
        {
          id: UUID_A,
          project_code: "P1",
          title: "T",
          status: "open",
          budget: 10,
        },
      ],
    },
  };
}

/** A doc with two entities joined by `id` at the given cardinality. */
function cardinalityDoc(
  cardinality: "one_to_one" | "one_to_many" | "many_to_one" | "many_to_many",
): OntologyDocument {
  const entity = (name: string): Record<string, unknown> => ({
    name,
    sensitivity_group: "public",
    identity_keys: ["id"],
    properties: { id: { type: "uuid" } },
  });
  return {
    schema_version: "1.0",
    access: { roles: { admin: ["admin"] } },
    entities: [entity("Src"), entity("Dst")],
    links: [
      {
        name: "JOINED",
        from: "Src",
        to: "Dst",
        cardinality,
        join: { from_field: "id", to_field: "id" },
      },
    ],
    kinetic_actions: [],
  } as never;
}

function cardinalitySample(
  sourceIds: (string | null)[],
  targetIds: string[],
): Record<string, unknown> {
  return {
    source: "unit-test",
    entities: {
      Src: sourceIds.map((id) => (id === null ? { id: null } : { id })),
      Dst: targetIds.map((id) => ({ id })),
    },
  };
}

// ---------------------------------------------------------------------------
// deriveOntologyShapes
// ---------------------------------------------------------------------------

describe("deriveOntologyShapes", () => {
  it("derives the golden customer/project shape set", () => {
    const result = deriveOntologyShapes(decodeGolden(), {
      isProxy,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const shapes = result.value;
    expect(Object.isFrozen(shapes)).toBe(true);
    expect(Object.isFrozen(shapes.entities)).toBe(true);
    expect(shapes.schema_version).toBe("1.0");
    expect(shapes.entities.map((e) => e.entity)).toEqual([
      "Customer",
      "Project",
    ]);
    const customer = shapes.entities[0]!;
    expect(customer.required_properties).toEqual(["email"]);
    expect(Object.isFrozen(customer)).toBe(true);
    expect(Object.keys(customer.properties)).toEqual([
      "display_name",
      "email",
      "id",
      "is_active",
    ]);
    expect(customer.properties.id).toEqual({ type: "uuid" });
    expect(customer.properties.email).toEqual({ type: "string" });
    const project = shapes.entities[1]!;
    expect(project.required_properties).toEqual(["project_code"]);
    expect(project.properties.status).toEqual({
      type: "enum",
      allowed_values: ["closed", "open"],
    });
    expect(project.links).toEqual([]);
    expect(customer.links).toEqual([
      {
        name: "HAS_PROJECT",
        target_entity: "Project",
        cardinality: "many_to_many",
        from_field: "id",
        to_field: "id",
      },
    ]);
  });

  it("refuses null or undefined options and sample root on every entry point (derive)", () => {
    for (const bad of [null, undefined, 42, "x", [], true]) {
      expectErr(
        deriveOntologyShapes(
          decodeGolden(),
          bad as unknown as { isProxy: (value: unknown) => boolean },
        ),
        "HOSTILE_INPUT",
        "options",
      );
    }
  });

  it("refuses throwing getter and accessor without throwing (derive options)", () => {
    const accessor = {};
    Object.defineProperty(accessor, "isProxy", {
      get() {
        throw new Error("trap");
      },
    });
    expectErr(
      deriveOntologyShapes(
        decodeGolden(),
        accessor as unknown as { isProxy: (value: unknown) => boolean },
      ),
      "HOSTILE_INPUT",
      "options",
    );
    const accessorOther = { isProxy, now: undefined as unknown };
    Object.defineProperty(accessorOther, "now", {
      get() {
        throw new Error("trap");
      },
      enumerable: true,
    });
    expectErr(
      deriveOntologyShapes(
        decodeGolden(),
        accessorOther as unknown as { isProxy: (value: unknown) => boolean },
      ),
      "HOSTILE_INPUT",
      "options",
    );
  });
});

// ---------------------------------------------------------------------------
// checkSampleShapes — positive and violation paths
// ---------------------------------------------------------------------------

describe("checkSampleShapes", () => {
  it("reports a valid sample with correct counts", () => {
    const result = checkSampleShapes(
      decodeGolden(),
      validSample(),
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const report = result.value;
    expect(report.status).toBe("valid");
    expect(report.violations).toEqual([]);
    expect(report.entity_summaries).toEqual([
      {
        entity: "Customer",
        record_count: 1,
        valid_count: 1,
        violation_counts: {
          missing_required: 0,
          invalid_type: 0,
          disallowed_value: 0,
          unresolved_link_target: 0,
          cardinality_violation: 0,
        },
      },
      {
        entity: "Project",
        record_count: 1,
        valid_count: 1,
        violation_counts: {
          missing_required: 0,
          invalid_type: 0,
          disallowed_value: 0,
          unresolved_link_target: 0,
          cardinality_violation: 0,
        },
      },
    ]);
  });

  it("reports missing_required for absent and null required properties", () => {
    const sample = validSample();
    const entities = sample.entities as Record<
      string,
      Array<Record<string, unknown>>
    >;
    delete entities.Customer[0]!.email;
    entities.Customer.push({
      id: UUID_A,
      email: null,
      display_name: "B",
      is_active: false,
    });
    const result = checkSampleShapes(decodeGolden(), sample, validOptions());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.status).toBe("violations");
    expect(result.value.violations).toEqual([
      {
        kind: "missing_required",
        element: "entities.Customer.properties.email",
        count: 2,
      },
    ]);
    expect(
      result.value.entity_summaries.find((e) => e.entity === "Customer")
        ?.valid_count,
    ).toBe(0);
  });

  it("reports invalid_type for string, uuid, number, boolean and enum mismatches", () => {
    const sample = validSample();
    const entities = sample.entities as Record<
      string,
      Array<Record<string, unknown>>
    >;
    entities.Customer[0]!.display_name = 42;
    entities.Customer[0]!.id = "not-a-uuid";
    entities.Customer[0]!.is_active = "yes";
    entities.Project[0]!.budget = "lots";
    entities.Project[0]!.status = 7;
    const result = checkSampleShapes(decodeGolden(), sample, validOptions());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.violations).toEqual([
      {
        kind: "invalid_type",
        element: "entities.Customer.properties.display_name",
        count: 1,
      },
      {
        kind: "invalid_type",
        element: "entities.Customer.properties.id",
        count: 1,
      },
      {
        kind: "invalid_type",
        element: "entities.Customer.properties.is_active",
        count: 1,
      },
      {
        kind: "invalid_type",
        element: "entities.Project.properties.budget",
        count: 1,
      },
      {
        kind: "invalid_type",
        element: "entities.Project.properties.status",
        count: 1,
      },
      {
        kind: "unresolved_link_target",
        element: "links.HAS_PROJECT",
        count: 1,
      },
    ]);
  });

  it("reports disallowed_value for an enum value outside allowed_values", () => {
    const sample = validSample();
    const entities = sample.entities as Record<
      string,
      Array<Record<string, unknown>>
    >;
    entities.Project[0]!.status = "archived";
    const result = checkSampleShapes(decodeGolden(), sample, validOptions());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.violations).toEqual([
      {
        kind: "disallowed_value",
        element: "entities.Project.properties.status",
        count: 1,
      },
    ]);
  });

  it("reports unresolved_link_target for a from_field matching no target record", () => {
    const doc = cardinalityDoc("many_to_many");
    const sample = cardinalitySample([UUID_A, UUID_B], [UUID_B]);
    const result = checkSampleShapes(
      markValidated(doc),
      sample,
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.violations).toEqual([
      { kind: "unresolved_link_target", element: "links.JOINED", count: 1 },
    ]);
  });

  it("counts offending records for one_to_one cardinality violations", () => {
    const doc = cardinalityDoc("one_to_one");
    const sample = cardinalitySample([UUID_A, UUID_A], [UUID_A, UUID_A]);
    const result = checkSampleShapes(
      markValidated(doc),
      sample,
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.violations).toEqual([
      { kind: "cardinality_violation", element: "links.JOINED", count: 4 },
    ]);
  });

  it("counts offending source records for one_to_many cardinality violations", () => {
    const doc = cardinalityDoc("one_to_many");
    const sample = cardinalitySample([UUID_A, UUID_A], [UUID_A, UUID_B]);
    const result = checkSampleShapes(
      markValidated(doc),
      sample,
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.violations).toEqual([
      { kind: "cardinality_violation", element: "links.JOINED", count: 2 },
    ]);
  });

  it("counts offending target records for many_to_one cardinality violations", () => {
    const doc = cardinalityDoc("many_to_one");
    const sample = cardinalitySample([UUID_A], [UUID_A, UUID_A]);
    const result = checkSampleShapes(
      markValidated(doc),
      sample,
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.violations).toEqual([
      { kind: "cardinality_violation", element: "links.JOINED", count: 2 },
    ]);
  });

  it("reports no cardinality violation for many_to_many joins", () => {
    const doc = cardinalityDoc("many_to_many");
    const sample = cardinalitySample([UUID_A, UUID_A], [UUID_A, UUID_A]);
    const result = checkSampleShapes(
      markValidated(doc),
      sample,
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.status).toBe("valid");
    expect(result.value.violations).toEqual([]);
  });

  it("excludes source records implicated by unresolved links from valid_count", () => {
    const doc = cardinalityDoc("many_to_many");
    const sample = cardinalitySample([UUID_A, UUID_B], [UUID_B]);
    const result = checkSampleShapes(
      markValidated(doc),
      sample,
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const src = result.value.entity_summaries.find((e) => e.entity === "Src");
    const dst = result.value.entity_summaries.find((e) => e.entity === "Dst");
    expect(src?.record_count).toBe(2);
    // Only the UUID_B record resolves; the UUID_A record is implicated by the
    // unresolved link and excluded from valid_count.
    expect(src?.valid_count).toBe(1);
    expect(dst?.record_count).toBe(1);
    expect(dst?.valid_count).toBe(1);
  });

  it("excludes target records implicated by target-constrained cardinalities from valid_count", () => {
    const doc = cardinalityDoc("many_to_one");
    const sample = cardinalitySample([UUID_A], [UUID_A, UUID_A]);
    const result = checkSampleShapes(
      markValidated(doc),
      sample,
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const src = result.value.entity_summaries.find((e) => e.entity === "Src");
    const dst = result.value.entity_summaries.find((e) => e.entity === "Dst");
    // The join is many_to_one: the source side is fine, but both duplicate
    // target records violate the target constraint and are excluded from the
    // TARGET entity's valid_count.
    expect(src?.record_count).toBe(1);
    expect(src?.valid_count).toBe(1);
    expect(dst?.record_count).toBe(2);
    expect(dst?.valid_count).toBe(0);
  });

  it("attributes target-side cardinality violations to the target entity", () => {
    const doc = cardinalityDoc("many_to_one");
    const sample = cardinalitySample([UUID_A], [UUID_A, UUID_A]);
    const result = checkSampleShapes(
      markValidated(doc),
      sample,
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const src = result.value.entity_summaries.find((e) => e.entity === "Src");
    const dst = result.value.entity_summaries.find((e) => e.entity === "Dst");
    // The offending records are target records, so the target entity's
    // summary carries the count while the source summary stays at zero.
    expect(src?.violation_counts.cardinality_violation).toBe(0);
    expect(dst?.violation_counts.cardinality_violation).toBe(2);
    // The aggregated link violation entry retains the total count.
    expect(result.value.violations).toEqual([
      { kind: "cardinality_violation", element: "links.JOINED", count: 2 },
    ]);
  });

  it("splits one_to_one cardinality violation counts between both entities", () => {
    const doc = cardinalityDoc("one_to_one");
    const sample = cardinalitySample([UUID_A, UUID_A], [UUID_A, UUID_A]);
    const result = checkSampleShapes(
      markValidated(doc),
      sample,
      validOptions(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    const src = result.value.entity_summaries.find((e) => e.entity === "Src");
    const dst = result.value.entity_summaries.find((e) => e.entity === "Dst");
    expect(src?.violation_counts.cardinality_violation).toBe(2);
    expect(dst?.violation_counts.cardinality_violation).toBe(2);
    // The aggregated entry keeps the combined count on both sides.
    expect(result.value.violations).toEqual([
      { kind: "cardinality_violation", element: "links.JOINED", count: 4 },
    ]);
  });

  it("invokes customFormatCheck and refuses a missing port only when required", () => {
    const sample = validSample();
    const refused = checkSampleShapes(decodeGolden(), sample, {
      ...validOptions(),
      requireCustomFormatCheck: true,
    });
    expectErr(refused, "UNSUPPORTED_TYPE", "options.customFormatCheck");
    const okResult = checkSampleShapes(decodeGolden(), sample, {
      ...validOptions(),
      requireCustomFormatCheck: true,
      customFormatCheck: () => true,
    });
    expect(okResult.success).toBe(true);
    const flagged = checkSampleShapes(decodeGolden(), sample, {
      ...validOptions(),
      customFormatCheck: (type) => type !== "string",
    });
    expect(flagged.success).toBe(true);
    if (!flagged.success) return;
    expect(flagged.value.violations).toEqual([
      {
        kind: "invalid_type",
        element: "entities.Customer.properties.display_name",
        count: 1,
      },
      {
        kind: "invalid_type",
        element: "entities.Customer.properties.email",
        count: 1,
      },
      {
        kind: "invalid_type",
        element: "entities.Project.properties.project_code",
        count: 1,
      },
      {
        kind: "invalid_type",
        element: "entities.Project.properties.title",
        count: 1,
      },
    ]);
    const thrown = checkSampleShapes(decodeGolden(), sample, {
      ...validOptions(),
      customFormatCheck: () => {
        throw new Error("port failed");
      },
    });
    expectErr(
      thrown,
      "HOSTILE_INPUT",
      "entities.Customer.properties.display_name",
    );
  });

  it("treats an absent known entity key as zero records and reports unresolved links", () => {
    const sample = validSample();
    delete (sample.entities as Record<string, unknown>).Project;
    const result = checkSampleShapes(decodeGolden(), sample, validOptions());
    expect(result.success).toBe(true);
    if (!result.success) return;
    // The absent known key is treated as zero records...
    expect(
      result.value.entity_summaries.find((e) => e.entity === "Project"),
    ).toMatchObject({ record_count: 0, valid_count: 0 });
    // ...which means the Customer record's non-null join value resolves
    // against an empty target list and is reported as unresolved — never
    // silently accepted.
    expect(result.value.status).toBe("violations");
    expect(result.value.violations).toEqual([
      {
        kind: "unresolved_link_target",
        element: "links.HAS_PROJECT",
        count: 1,
      },
    ]);
    expect(
      result.value.entity_summaries.find((e) => e.entity === "Customer")
        ?.valid_count,
    ).toBe(0);
  });

  it("refuses an unknown sample entity key without echoing it", () => {
    const sample = validSample();
    (sample.entities as Record<string, unknown>)["GHOST_ENTITY"] = [];
    const result = checkSampleShapes(decodeGolden(), sample, validOptions());
    const error = expectErr(result, "MALFORMED_ONTOLOGY", "sample.entities");
    expect(error.message).not.toContain("GHOST_ENTITY");
  });

  it("never echoes the sample source label in the report or its serialization", () => {
    const canary = "CANARY-SOURCE-LABEL";
    const sample = validSample();
    sample.source = canary;
    const result = checkSampleShapes(decodeGolden(), sample, validOptions());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(JSON.stringify(result.value)).not.toContain(canary);
    expect("source" in result.value).toBe(false);
    const serialized = serializeSampleShapeReport(result.value, {
      ...validOptions(),
    });
    expect(serialized.success).toBe(true);
    if (serialized.success) expect(serialized.value).not.toContain(canary);
  });

  it("flags explicit null on an optional typed property as invalid_type", () => {
    const sample = validSample();
    const entities = sample.entities as Record<
      string,
      Array<Record<string, unknown>>
    >;
    entities.Customer[0]!.display_name = null;
    entities.Project[0]!.status = null;
    const result = checkSampleShapes(decodeGolden(), sample, validOptions());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.status).toBe("violations");
    const elements = result.value.violations
      .filter((v) => v.kind === "invalid_type")
      .map((v) => v.element);
    expect(elements).toContain("entities.Customer.properties.display_name");
    expect(elements).toContain("entities.Project.properties.status");
    for (const summary of result.value.entity_summaries) {
      expect(summary.valid_count).toBe(0);
    }
  });

  it("counts a null required property once as missing_required only", () => {
    const sample = validSample();
    const entities = sample.entities as Record<
      string,
      Array<Record<string, unknown>>
    >;
    entities.Customer[0]!.email = null;
    const result = checkSampleShapes(decodeGolden(), sample, validOptions());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const customerViolations = result.value.violations.filter((v) =>
      v.element.startsWith("entities.Customer.properties.email"),
    );
    expect(customerViolations.map((v) => v.kind)).toEqual(["missing_required"]);
  });

  it("returns derived shapes whose enum values and links are frozen", () => {
    const derived = deriveOntologyShapes(decodeGolden(), { isProxy });
    expect(derived.success).toBe(true);
    if (!derived.success) return;
    for (const entity of derived.value.entities) {
      for (const prop of Object.values(entity.properties)) {
        if (prop.allowed_values !== undefined) {
          expect(Object.isFrozen(prop.allowed_values)).toBe(true);
        }
      }
      for (const link of entity.links) expect(Object.isFrozen(link)).toBe(true);
    }
  });

  it("never leaks a sample value into reports or error messages", () => {
    const canary = "CANARY-SECRET-SAMPLE-VALUE";
    const sample = validSample();
    const entities = sample.entities as Record<
      string,
      Array<Record<string, unknown>>
    >;
    entities.Project[0]!.status = canary;
    entities.Customer[0]!.id = canary;
    const result = checkSampleShapes(decodeGolden(), sample, validOptions());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const serialized = serializeSampleShapeReport(result.value, {
      ...validOptions(),
    });
    expect(serialized.success).toBe(true);
    const text = serialized.success ? serialized.value : "";
    expect(text).not.toContain(canary);
    expect(JSON.stringify(result.value)).not.toContain(canary);
    for (const violation of result.value.violations) {
      expect(violation.element).not.toContain(canary);
    }
    const custom = checkSampleShapes(decodeGolden(), sample, {
      ...validOptions(),
      customFormatCheck: (type, value) => {
        if (typeof value === "string" && value.includes("CANARY")) {
          throw new Error(`leak? ${String(value)}`);
        }
        return type !== "never";
      },
    });
    if (!custom.success) {
      expect(custom.error.message).not.toContain(canary);
    }
  });
});

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

describe("serializeSampleShapeReport", () => {
  it("emits a byte-stable golden snapshot with a trailing newline", () => {
    const checked = checkSampleShapes(
      decodeGolden(),
      validSample(),
      validOptions(),
    );
    expect(checked.success).toBe(true);
    if (!checked.success) return;
    const serialized = serializeSampleShapeReport(checked.value, {
      ...validOptions(),
    });
    expect(serialized.success).toBe(true);
    if (!serialized.success) return;
    expect(serialized.value).toBe(
      [
        "{",
        '  "entity_summaries": [',
        "    {",
        '      "entity": "Customer",',
        '      "record_count": 1,',
        '      "valid_count": 1,',
        '      "violation_counts": {',
        '        "cardinality_violation": 0,',
        '        "disallowed_value": 0,',
        '        "invalid_type": 0,',
        '        "missing_required": 0,',
        '        "unresolved_link_target": 0',
        "      }",
        "    },",
        "    {",
        '      "entity": "Project",',
        '      "record_count": 1,',
        '      "valid_count": 1,',
        '      "violation_counts": {',
        '        "cardinality_violation": 0,',
        '        "disallowed_value": 0,',
        '        "invalid_type": 0,',
        '        "missing_required": 0,',
        '        "unresolved_link_target": 0',
        "      }",
        "    }",
        "  ],",
        '  "schema_version": "1.0",',
        '  "status": "valid",',
        '  "violations": []',
        "}",
        "",
      ].join("\n"),
    );
  });

  it("is byte-stable under input key and record order differences", () => {
    const doc = cardinalityDoc("many_to_many");
    const direct = checkSampleShapes(
      markValidated(doc),
      cardinalitySample([UUID_A, UUID_B], [UUID_A, UUID_B]),
      validOptions(),
    );
    expect(direct.success).toBe(true);
    if (!direct.success) return;
    const shuffledInput = cardinalitySample([UUID_B, UUID_A], [UUID_B, UUID_A]);
    const entities = shuffledInput.entities as Record<
      string,
      Array<Record<string, unknown>>
    >;
    entities.Src.reverse();
    const shuffled = checkSampleShapes(
      markValidated(doc),
      shuffledInput,
      validOptions(),
    );
    expect(shuffled.success).toBe(true);
    if (!shuffled.success) return;
    const a = serializeSampleShapeReport(direct.value, validOptions());
    const b = serializeSampleShapeReport(shuffled.value, validOptions());
    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    if (!a.success || !b.success) return;
    expect(b.value).toBe(a.value);
  });

  it("refuses throwing getter and accessor without throwing (report)", () => {
    const hostile = {
      get schema_version() {
        throw new Error("trap");
      },
    } as unknown as Record<string, unknown>;
    hostile.status = "valid";
    hostile.entity_summaries = [];
    hostile.violations = [];
    const result = serializeSampleShapeReport(hostile as never, validOptions());
    expectErr(result, "HOSTILE_INPUT", "report");
  });

  it("refuses null or undefined options and sample root on every entry point (serialize)", () => {
    for (const bad of [null, undefined, 42, "x", [], true]) {
      expectErr(
        serializeSampleShapeReport(
          {} as never,
          bad as unknown as { isProxy: (value: unknown) => boolean },
        ),
        "HOSTILE_INPUT",
        "options",
      );
    }
  });

  it("refuses hostile proxy or unreadable sample input (report proxy)", () => {
    const proxyReport = new Proxy(
      {},
      {
        get() {
          throw new Error("trap");
        },
      },
    );
    const result = serializeSampleShapeReport(
      proxyReport as never,
      validOptions(),
    );
    expectErr(result, "HOSTILE_INPUT", "report");
  });
});

// ---------------------------------------------------------------------------
// Refusal contract (named tests from the brief)
// ---------------------------------------------------------------------------

describe("SampleShapeCheck refusals", () => {
  it("refuses empty or missing sample entities container", () => {
    const doc = decodeGolden();
    expectErr(
      checkSampleShapes(doc, { source: "x" }, validOptions()),
      "MALFORMED_ONTOLOGY",
      "sample.entities",
    );
    expectErr(
      checkSampleShapes(doc, { source: "x", entities: {} }, validOptions()),
      "MALFORMED_ONTOLOGY",
      "sample.entities",
    );
    const missingSource = checkSampleShapes(
      doc,
      { entities: {} },
      validOptions(),
    );
    expectErr(missingSource, "MALFORMED_ONTOLOGY", "sample.source");
  });

  it("refuses hostile proxy or unreadable sample input", () => {
    const doc = decodeGolden();
    const proxySample = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("trap");
        },
      },
    );
    expectErr(
      checkSampleShapes(doc, proxySample, validOptions()),
      "HOSTILE_INPUT",
      "sample",
    );
  });

  it("refuses malformed sample record with typed error", () => {
    const doc = decodeGolden();
    const sample = validSample();
    const entities = sample.entities as Record<string, unknown[]>;
    entities.Customer[0] = "not-an-object";
    expectErr(
      checkSampleShapes(doc, sample, validOptions()),
      "MALFORMED_ONTOLOGY",
      "sample.entities.Customer[0]",
    );
  });

  it("refuses non-array or sparse array in sample records", () => {
    const doc = decodeGolden();
    const arrayLike = validSample();
    (arrayLike.entities as Record<string, unknown>).Customer = {
      length: 1,
      0: { id: UUID_A },
    };
    expectErr(
      checkSampleShapes(doc, arrayLike, validOptions()),
      "MALFORMED_ONTOLOGY",
      "sample.entities.Customer",
    );
    const sparse = validSample();
    const sparseArr = new Array(2);
    sparseArr[1] = { id: UUID_A, email: "x@example.com" };
    (sparse.entities as Record<string, unknown>).Customer = sparseArr;
    const sparseResult = checkSampleShapes(doc, sparse, validOptions());
    expectErr(sparseResult, "HOSTILE_INPUT");
  });

  it("refuses null or undefined options and sample root on every entry point", () => {
    const doc = decodeGolden();
    for (const entry of [
      (o: unknown) => deriveOntologyShapes(doc, o as never),
      (o: unknown) => checkSampleShapes(doc, validSample(), o as never),
      (o: unknown) =>
        serializeSampleShapeReport(
          {
            schema_version: "1.0",
            status: "valid",
            entity_summaries: [],
            violations: [],
          } as never,
          o as never,
        ),
    ]) {
      expectErr(entry(null), "HOSTILE_INPUT", "options");
      expectErr(entry(undefined), "HOSTILE_INPUT", "options");
      expectErr(entry(42), "HOSTILE_INPUT", "options");
      expectErr(entry("x"), "HOSTILE_INPUT", "options");
      expectErr(entry([]), "HOSTILE_INPUT", "options");
    }
    const missingIsProxy = checkSampleShapes(doc, validSample(), {
      now: () => 0,
    } as never);
    expectErr(missingIsProxy, "HOSTILE_INPUT", "options");
    const nonFunction = checkSampleShapes(doc, validSample(), {
      isProxy: 5,
    } as never);
    expectErr(nonFunction, "HOSTILE_INPUT", "options");
    // `null` / `undefined` sample root: MALFORMED at the sample path.
    expectErr(
      checkSampleShapes(doc, null, validOptions()),
      "MALFORMED_ONTOLOGY",
      "sample",
    );
    expectErr(
      checkSampleShapes(doc, undefined, validOptions()),
      "MALFORMED_ONTOLOGY",
      "sample",
    );
  });

  it("refuses throwing getter and accessor without throwing", () => {
    const doc = decodeGolden();
    // Sample record with a throwing accessor.
    const accessorSample = validSample();
    const entities = accessorSample.entities as Record<
      string,
      Array<Record<string, unknown>>
    >;
    const hostileRecord: Record<string, unknown> = { id: UUID_A };
    Object.defineProperty(hostileRecord, "email", {
      get() {
        throw new Error("trap");
      },
      enumerable: true,
    });
    entities.Customer[0] = hostileRecord;
    expectErr(
      checkSampleShapes(doc, accessorSample, validOptions()),
      "HOSTILE_INPUT",
      "sample.entities.Customer[0]",
    );
    // Options with a throwing accessor on a non-isProxy field.
    const accessorOptions: Record<string, unknown> = { isProxy };
    Object.defineProperty(accessorOptions, "now", {
      get() {
        throw new Error("trap");
      },
      enumerable: true,
    });
    expectErr(
      checkSampleShapes(
        doc,
        validSample(),
        accessorOptions as unknown as { isProxy: (value: unknown) => boolean },
      ),
      "HOSTILE_INPUT",
      "options",
    );
    // Report with an accessor during serialisation.
    const reportHostile: Record<string, unknown> = {};
    Object.defineProperty(reportHostile, "schema_version", {
      get() {
        throw new Error("trap");
      },
      enumerable: true,
    });
    reportHostile.status = "valid";
    reportHostile.entity_summaries = [];
    reportHostile.violations = [];
    expectErr(
      serializeSampleShapeReport(reportHostile as never, validOptions()),
      "HOSTILE_INPUT",
      "report",
    );
  });

  it("refuses a revoked proxy on options or report without throwing", () => {
    const doc = decodeGolden();
    // Array.isArray throws for a revoked Proxy — the public entry points must
    // still return a typed HOSTILE_INPUT error instead of throwing.
    const revoked = Proxy.revocable<Record<string, unknown>>({}, {});
    revoked.revoke();
    expectErr(
      deriveOntologyShapes(doc, revoked.proxy as never),
      "HOSTILE_INPUT",
      "options",
    );
    expectErr(
      checkSampleShapes(doc, validSample(), revoked.proxy as never),
      "HOSTILE_INPUT",
      "options",
    );
    expectErr(
      serializeSampleShapeReport(revoked.proxy as never, validOptions()),
      "HOSTILE_INPUT",
      "report",
    );
  });

  it("refuses sample shape check on timeout", () => {
    const doc = decodeGolden();
    let calls = 0;
    const result = checkSampleShapes(doc, validSample(), {
      isProxy,
      now: () => {
        calls += 1;
        return calls === 1 ? 1_000 : 1_000 + MAX_PARSE_BUDGET_MS + 1;
      },
    });
    expectErr(result, "BOUNDS_EXCEEDED", "timeout");
  });

  it("refuses a timeout during evaluation after decoding succeeded", () => {
    const doc = decodeGolden();
    let calls = 0;
    // The clock stays within budget through buildClock (1 read) and decoding
    // (1 read per entity + 1 per record = 4 reads), then exceeds the budget
    // during the evaluation traversal — which must still enforce the budget.
    const result = checkSampleShapes(doc, validSample(), {
      isProxy,
      now: () => {
        calls += 1;
        return calls <= 6 ? 1_000 : 1_000 + MAX_PARSE_BUDGET_MS + 1;
      },
    });
    expectErr(result, "BOUNDS_EXCEEDED", "timeout");
  });

  it("refuses a timeout during link traversal inside checkLink", () => {
    const entity = (name: string): Record<string, unknown> => ({
      name,
      sensitivity_group: "public",
      identity_keys: ["id"],
      properties: { id: { type: "uuid" } },
    });
    // The link's source entity sorts last, so after its outer link-pass
    // budget check the only remaining traversal is inside checkLink itself.
    const doc = {
      schema_version: "1.0",
      access: { roles: { admin: ["admin"] } },
      entities: [entity("Dst"), entity("Src")],
      links: [
        {
          name: "JOINED",
          from: "Src",
          to: "Dst",
          cardinality: "many_to_one",
          join: { from_field: "id", to_field: "id" },
        },
      ],
      kinetic_actions: [],
    } as never;
    const sample = {
      source: "unit-test",
      entities: {
        Dst: [{ id: UUID_A }, { id: UUID_A }],
        Src: [{ id: UUID_A }],
      },
    };
    let calls = 0;
    // The clock stays within budget through buildClock (1 read), decoding
    // (2 entity keys + 3 records = 5 reads), the property pass (2 entities +
    // 3 records = 5 reads), and the outer link-pass checks (2 reads) — 13
    // reads total — then exceeds the budget on the first read INSIDE
    // checkLink's record loops, which must enforce the budget themselves.
    const result = checkSampleShapes(markValidated(doc), sample, {
      isProxy,
      now: () => {
        calls += 1;
        return calls <= 13 ? 1_000 : 1_000 + MAX_PARSE_BUDGET_MS + 1;
      },
    });
    expectErr(result, "BOUNDS_EXCEEDED", "timeout");
  });

  it("refuses sample input when record, string, or violation budget is exhausted", () => {
    const doc = decodeGolden();
    // Record budget: MAX_RECORDS_PER_FILE + 1 records for one entity.
    const recordFlood = {
      source: "unit-test",
      entities: {
        Customer: Array.from({ length: MAX_RECORDS_PER_FILE + 1 }, () => ({
          id: UUID_A,
          email: "a@example.com",
        })),
        Project: [],
      },
    };
    expectErr(
      checkSampleShapes(doc, recordFlood, validOptions()),
      "BOUNDS_EXCEEDED",
      "sample.entities.Customer",
    );
    // String budget: one property value above MAX_STRING_LENGTH.
    const longString = "x".repeat(MAX_STRING_LENGTH + 1);
    const stringFlood = validSample();
    (
      stringFlood.entities as Record<string, Array<Record<string, unknown>>>
    ).Customer[0]!.display_name = longString;
    const stringResult = checkSampleShapes(doc, stringFlood, validOptions());
    const stringError = expectErr(
      stringResult,
      "BOUNDS_EXCEEDED",
      "sample.entities.Customer[0].display_name",
    );
    expect(stringError.message).not.toContain(longString);
    // Violation budget: more than MAX_SHAPE_VIOLATIONS distinct elements.
    const violationDoc = {
      schema_version: "1.0",
      access: { roles: { admin: ["admin"] } },
      entities: Array.from({ length: 40 }, (_, i) => ({
        name: `E${i}`,
        sensitivity_group: "public",
        identity_keys: ["k0", "k1", "k2", "k3", "k4", "k5", "k6"].map(
          (k) => `${k}_${i}`,
        ),
        properties: Object.fromEntries(
          ["k0", "k1", "k2", "k3", "k4", "k5", "k6"].map((k) => [
            `${k}_${i}`,
            { type: "string" },
          ]),
        ),
      })),
      links: [],
      kinetic_actions: [],
    } as never;
    const violationEntities: Record<string, unknown[]> = {};
    for (let i = 0; i < 40; i++) {
      for (let j = 0; j < 7; j++) {
        // Each record omits exactly one distinct required key.
        const record: Record<string, unknown> = {};
        for (let k = 0; k < 7; k++) {
          if (k !== j) record[`k${k}_${i}`] = "v";
        }
        (violationEntities[`E${i}`] ??= []).push(record);
      }
    }
    const violationFlood = { source: "unit-test", entities: violationEntities };
    const violationResult = checkSampleShapes(
      markValidated(violationDoc),
      violationFlood,
      validOptions(),
    );
    expectErr(violationResult, "BOUNDS_EXCEEDED", "violations");
  });

  it("refuses missing optional port method when required", () => {
    const doc = decodeGolden();
    expectErr(
      checkSampleShapes(doc, validSample(), {
        ...validOptions(),
        requireCustomFormatCheck: true,
      }),
      "UNSUPPORTED_TYPE",
      "options.customFormatCheck",
    );
  });
});
