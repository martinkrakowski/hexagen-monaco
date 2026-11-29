// packages/ontology/__tests__/OntologyCodec.budget.test.ts
//
// HXO2: `copyLeafArray` must charge the normalisation node budget ONCE per
// array and ONCE PER ELEMENT (mirroring `writeLeafArray`), so a document whose
// TOTAL leaf count exceeds MAX_SERIALIZE_NODES fails with BOUNDS_EXCEEDED even
// when every individual array stays inside its per-array bound.

import { describe, expect, it } from "vitest";
import {
  MAX_ENUM_VALUES,
  MAX_SERIALIZE_NODES,
  OntologyCodecError,
  normalizeOntologyAst,
  type OntologyDocument,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

/** Enum properties, each with exactly MAX_ENUM_VALUES values (per-array bound
 * respected) — total = N arrays + N * 64 elements. */
function buildBudgetDoc(enumPropertyCount: number): OntologyDocument {
  const enumValues = Array.from(
    { length: MAX_ENUM_VALUES },
    (_, i) => `value_${i}`,
  );
  const properties: Record<string, { type: "enum"; enum_values: string[] }> =
    {};
  for (let i = 0; i < enumPropertyCount; i++) {
    properties[`enum_field_${i}`] = {
      type: "enum",
      enum_values: [...enumValues],
    };
  }
  return {
    schema_version: "1.0",
    access: { roles: { owner: ["general"] } },
    entities: [
      {
        name: "Customer",
        sensitivity_group: "general",
        identity_keys: [],
        properties,
      },
    ],
    links: [],
    kinetic_actions: [],
  };
}

describe("normalizeOntologyAst — copyLeafArray node budget", () => {
  it("copyLeafArray_charges_node_budget_per_element", () => {
    // 40 arrays + 40 * 64 elements = 2600 nodes > MAX_SERIALIZE_NODES (2048);
    // each individual array is exactly at its per-array bound (64).
    const overBudget = Math.floor(MAX_SERIALIZE_NODES / MAX_ENUM_VALUES) + 8;
    expect(overBudget * MAX_ENUM_VALUES + overBudget).toBeGreaterThan(
      MAX_SERIALIZE_NODES,
    );
    expect(() =>
      normalizeOntologyAst(markValidated(buildBudgetDoc(overBudget))),
    ).toThrowError(OntologyCodecError);
    try {
      normalizeOntologyAst(markValidated(buildBudgetDoc(overBudget)));
      throw new Error("expected normalizeOntologyAst to throw");
    } catch (cause) {
      expect(cause).toBeInstanceOf(OntologyCodecError);
      expect((cause as OntologyCodecError).code).toBe("BOUNDS_EXCEEDED");
    }
  });

  it("keeps a leaf total inside MAX_SERIALIZE_NODES normalisable", () => {
    // 30 arrays + 30 * 64 elements = 1950 <= MAX_SERIALIZE_NODES (2048).
    const underBudget = Math.floor(
      (MAX_SERIALIZE_NODES - 64) / (MAX_ENUM_VALUES + 1),
    );
    expect(underBudget * MAX_ENUM_VALUES + underBudget).toBeLessThanOrEqual(
      MAX_SERIALIZE_NODES,
    );
    expect(() =>
      normalizeOntologyAst(markValidated(buildBudgetDoc(underBudget))),
    ).not.toThrow();
  });
});
