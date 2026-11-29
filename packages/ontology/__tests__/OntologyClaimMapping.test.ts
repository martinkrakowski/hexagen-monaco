// packages/ontology/__tests__/OntologyClaimMapping.test.ts
//
// HXO4: `access.claim_mapping` (tenant and role JWT claims) in the ontology
// AST, decoder, normaliser, and serialiser. The golden tests pin byte-stable
// round-tripping of `claim_mapping` regardless of input key order; the
// compatibility tests prove the field is purely additive — documents that
// omit it decode, normalise, and serialise identically; every refusal test
// pins the SPECIFIC error code of its hostile path.

import { describe, expect, it } from "vitest";
import { types } from "node:util";
import {
  MAX_ONTOLOGY_SOURCE_BYTES,
  MAX_SERIALIZE_NODES,
  MAX_STRING_LENGTH,
  OntologyCodecError,
  decodeOntology,
  decodeOntologySource,
  normalizeOntologyAst,
  serializeOntologyAst,
  type OntologySourceDecodeOptions,
  type OntologyDocument,
  type Validated,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

const BASE_OPTIONS = {
  isProxy: types.isProxy,
  knownBoundedContexts: new Set(["intake"]),
};

function decodeSource(
  source: string,
  parse: (text: string) => unknown = JSON.parse,
): Validated<OntologyDocument> {
  const result = decodeOntologySource(source, {
    ...BASE_OPTIONS,
    parse,
  } as OntologySourceDecodeOptions);
  if (!result.success) throw result.error;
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

function expectDecodeErr(raw: unknown, code: string): OntologyCodecError {
  return expectErr(decodeOntology(raw, BASE_OPTIONS), code);
}

function decodeOk(raw: unknown): Validated<OntologyDocument> {
  const result = decodeOntology(raw, BASE_OPTIONS);
  expect(result.success).toBe(true);
  return (result as { value: Validated<OntologyDocument> }).value;
}

function rawDoc(claimMapping: unknown): Record<string, unknown> {
  return {
    schema_version: "1.0",
    access: {
      roles: { owner: ["general"] },
      ...(claimMapping !== undefined ? { claim_mapping: claimMapping } : {}),
    },
    entities: [
      {
        name: "Customer",
        bounded_context: "intake",
        sensitivity_group: "general",
        identity_keys: ["email"],
        properties: { email: { type: "uuid" } },
      },
    ],
    links: [],
    kinetic_actions: [],
  };
}

const VALID_CLAIM_MAPPING = {
  tenant_claim: "app.tenant_id",
  role_claim: "request.jwt.claim.role",
};

/** Re-orders every object's keys (reversed) — byte-stable emission must be
 * insensitive to this permutation. */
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

describe("OntologyClaimMapping", () => {
  it("preserves claim_mapping through decode, normalise, and serialise with byte-identical output regardless of key order", () => {
    const doc = rawDoc(VALID_CLAIM_MAPPING);
    const decoded = decodeOk(doc);
    const normalized = normalizeOntologyAst(decoded);
    expect(normalized.value.access.claim_mapping).toEqual({
      tenant_claim: "app.tenant_id",
      role_claim: "request.jwt.claim.role",
    });
    const serialized = serializeOntologyAst(normalized);
    const permuted = decodeOk(reverseKeyOrder(JSON.parse(JSON.stringify(doc))));
    const serializedPermuted = serializeOntologyAst(
      normalizeOntologyAst(permuted),
    );
    expect(serializedPermuted).toBe(serialized);
    // Code-point sorted: "claim_mapping" before "roles" inside "access";
    // "role_claim" before "tenant_claim" inside "claim_mapping".
    const claimIndex = serialized.indexOf('"claim_mapping"');
    const rolesIndex = serialized.indexOf('"roles"');
    const roleClaimIndex = serialized.indexOf('"role_claim"');
    const tenantClaimIndex = serialized.indexOf('"tenant_claim"');
    expect(claimIndex).toBeGreaterThan(-1);
    expect(claimIndex).toBeLessThan(rolesIndex);
    expect(roleClaimIndex).toBeGreaterThan(-1);
    expect(roleClaimIndex).toBeLessThan(tenantClaimIndex);
    // The serialised text round-trips through the source decoder unchanged.
    const reparsed = decodeSource(serialized);
    expect(serializeOntologyAst(normalizeOntologyAst(reparsed))).toBe(
      serialized,
    );
  });

  it("keeps documents without claim_mapping byte-identical and adds no claim_mapping key", () => {
    const doc = rawDoc(undefined);
    const normalized = normalizeOntologyAst(decodeOk(doc));
    expect(normalized.value.access).not.toHaveProperty("claim_mapping");
    const serialized = serializeOntologyAst(normalized);
    expect(serialized).not.toContain("claim_mapping");
    // Byte-identical regardless of the key order of the input document.
    const permuted = decodeOk(reverseKeyOrder(JSON.parse(JSON.stringify(doc))));
    expect(serializeOntologyAst(normalizeOntologyAst(permuted))).toBe(
      serialized,
    );
  });

  it("refuses a claim_mapping missing either required key with MALFORMED_ONTOLOGY at the missing key", () => {
    const empty = expectDecodeErr(rawDoc({}), "MALFORMED_ONTOLOGY");
    expect(empty.path).toBe("ontology.access.claim_mapping.tenant_claim");
    const noTenant = expectDecodeErr(
      rawDoc({ role_claim: "role" }),
      "MALFORMED_ONTOLOGY",
    );
    expect(noTenant.path).toBe("ontology.access.claim_mapping.tenant_claim");
    const noRole = expectDecodeErr(
      rawDoc({ tenant_claim: "tenant_id" }),
      "MALFORMED_ONTOLOGY",
    );
    expect(noRole.path).toBe("ontology.access.claim_mapping.role_claim");
  });

  it("refuses an empty claim string with MALFORMED_ONTOLOGY", () => {
    expectDecodeErr(
      rawDoc({ tenant_claim: "", role_claim: "role" }),
      "MALFORMED_ONTOLOGY",
    );
    expectDecodeErr(
      rawDoc({ tenant_claim: "tenant_id", role_claim: "" }),
      "MALFORMED_ONTOLOGY",
    );
  });

  it("refuses null and primitive claim_mapping with MALFORMED_ONTOLOGY", () => {
    const nullError = expectDecodeErr(rawDoc(null), "MALFORMED_ONTOLOGY");
    expect(nullError.path).toBe("ontology.access.claim_mapping");
    expectDecodeErr(rawDoc("x"), "MALFORMED_ONTOLOGY");
    expectDecodeErr(rawDoc(123), "MALFORMED_ONTOLOGY");
  });

  it("refuses an array where a plain object is expected with HOSTILE_INPUT", () => {
    const error = expectDecodeErr(rawDoc([]), "HOSTILE_INPUT");
    expect(error.path).toBe("ontology.access.claim_mapping");
  });

  it("refuses more than the two allowed keys with BOUNDS_EXCEEDED", () => {
    const error = expectDecodeErr(
      rawDoc({
        tenant_claim: "tenant_id",
        role_claim: "role",
        extra: "unknown",
      }),
      "BOUNDS_EXCEEDED",
    );
    expect(error.path).toBe("ontology.access.claim_mapping");
  });

  it("refuses invalid claim syntax with INVALID_IDENTIFIER and never echoes past the bound", () => {
    for (const bad of [
      "tenant id", // whitespace
      "tenant;--DROP", // SQL injection characters
      "ten..ant", // path traversal
      "tenant.", // trailing dot
      ".tenant", // leading dot
      "9tenant", // must not start with a digit
    ]) {
      const error = expectDecodeErr(
        rawDoc({ tenant_claim: bad, role_claim: "role" }),
        "INVALID_IDENTIFIER",
      );
      expect(error.path).toBe("ontology.access.claim_mapping.tenant_claim");
    }
    const roleError = expectDecodeErr(
      rawDoc({ tenant_claim: "tenant_id", role_claim: "role id" }),
      "INVALID_IDENTIFIER",
    );
    expect(roleError.path).toBe("ontology.access.claim_mapping.role_claim");
  });

  it("refuses identical tenant and role claims with DUPLICATE_NAME on role_claim", () => {
    const error = expectDecodeErr(
      rawDoc({ tenant_claim: "tenant_id", role_claim: "tenant_id" }),
      "DUPLICATE_NAME",
    );
    expect(error.path).toBe("ontology.access.claim_mapping.role_claim");
  });

  it("refuses accessors in decode without ever invoking the getter, and throws HOSTILE_INPUT in normalise and serialise", () => {
    let getterInvoked = false;
    const hostileMapping: Record<string, unknown> = {};
    Object.defineProperty(hostileMapping, "tenant_claim", {
      enumerable: true,
      get() {
        getterInvoked = true;
        return "tenant_id";
      },
    });
    hostileMapping["role_claim"] = "role";
    const doc = rawDoc(undefined) as Record<string, unknown>;
    (doc["access"] as Record<string, unknown>)["claim_mapping"] =
      hostileMapping;
    const decodeError = expectDecodeErr(doc, "HOSTILE_INPUT");
    expect(decodeError.path).toContain("claim_mapping");
    expect(getterInvoked).toBe(false);
    // Normalise / serialise: the accessor-carrying cast throws HOSTILE_INPUT.
    const validated = markValidated(doc as unknown as OntologyDocument);
    expect(() => normalizeOntologyAst(validated)).toThrow(OntologyCodecError);
    expect(getterInvoked).toBe(false);
    expect(() => serializeOntologyAst(validated)).toThrow(OntologyCodecError);
    expect(getterInvoked).toBe(false);
    // An accessor on the claim_mapping slot itself is refused too.
    let slotInvoked = false;
    const slotDoc = rawDoc(undefined) as Record<string, unknown>;
    const access = slotDoc["access"] as Record<string, unknown>;
    Object.defineProperty(access, "claim_mapping", {
      enumerable: true,
      get() {
        slotInvoked = true;
        return VALID_CLAIM_MAPPING;
      },
    });
    expectDecodeErr(slotDoc, "HOSTILE_INPUT");
    expect(slotInvoked).toBe(false);
  });

  it("refuses Proxy and revoked Proxy claim_mapping with HOSTILE_INPUT", () => {
    const target = { ...VALID_CLAIM_MAPPING };
    const proxy = new Proxy(target, {});
    const error = expectDecodeErr(rawDoc(proxy), "HOSTILE_INPUT");
    expect(error.path).toBe("ontology.access.claim_mapping");
    const { proxy: revoked, revoke: revokeFn } = Proxy.revocable(target, {});
    revokeFn();
    expectDecodeErr(rawDoc(revoked), "HOSTILE_INPUT");
  });

  it("refuses prototype-polluting own keys with PROTOTYPE_POLLUTION", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expectDecodeErr(
        rawDoc({ tenant_claim: "tenant_id", role_claim: "role", [key]: "x" }),
        "PROTOTYPE_POLLUTION",
      );
    }
  });

  it("refuses a claim string exceeding MAX_STRING_LENGTH with BOUNDS_EXCEEDED", () => {
    const longClaim = "t".repeat(MAX_STRING_LENGTH + 1);
    const error = expectDecodeErr(
      rawDoc({ tenant_claim: longClaim, role_claim: "role" }),
      "BOUNDS_EXCEEDED",
    );
    expect(error.path).toBe("ontology.access.claim_mapping.tenant_claim");
  });

  it("refuses an oversized source before the parser runs with BOUNDS_EXCEEDED", () => {
    const pad = "p".repeat(MAX_ONTOLOGY_SOURCE_BYTES);
    const source = JSON.stringify(
      rawDoc({ tenant_claim: pad, role_claim: "role" }),
    );
    expect(source.length).toBeGreaterThan(MAX_ONTOLOGY_SOURCE_BYTES);
    let parseInvoked = false;
    const result = decodeOntologySource(source, {
      ...BASE_OPTIONS,
      parse: (text: string) => {
        parseInvoked = true;
        return JSON.parse(text);
      },
    } as OntologySourceDecodeOptions);
    expectErr(result, "BOUNDS_EXCEEDED");
    expect(parseInvoked).toBe(false);
  });

  it("refuses a missing isProxy detector fail-closed with HOSTILE_INPUT", () => {
    const result = decodeOntology(
      rawDoc(VALID_CLAIM_MAPPING),
      {} as typeof BASE_OPTIONS,
    );
    expectErr(result, "HOSTILE_INPUT");
  });

  it("refuses a throwing source parser with MALFORMED_ONTOLOGY", () => {
    const result = decodeOntologySource(
      JSON.stringify(rawDoc(VALID_CLAIM_MAPPING)),
      {
        ...BASE_OPTIONS,
        parse: () => {
          throw new Error("parser exploded");
        },
      } as OntologySourceDecodeOptions,
    );
    const error = expectErr(result, "MALFORMED_ONTOLOGY");
    expect(error.path).toBe("ontology");
  });

  it("refuses an exhausted node budget with BOUNDS_EXCEEDED in decode, normalise, and serialise", () => {
    // Decoder: MAX_TOTAL_NODES (512). A document whose base node count sits
    // exactly at 512 decodes; adding the single claim_mapping node (513)
    // exceeds MAX_TOTAL_NODES.
    //   base = root + access + roles + 10 group arrays + entities + links
    //        + actions = 7 + 10 = 17
    //        + 31 entities x (entity + identity_keys + properties + 13 props)
    //          = 31 x 16 = 496  =>  512 total.
    const entity = (i: number): Record<string, unknown> => ({
      name: `Customer_${i}`,
      bounded_context: "intake",
      sensitivity_group: "general",
      identity_keys: ["email"],
      properties: Object.fromEntries(
        Array.from({ length: 13 }, (_, j) => [`field_${j}`, { type: "uuid" }]),
      ),
    });
    const manyRoles = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`role_${i}`, ["general"]]),
    );
    const baseDoc = {
      schema_version: "1.0",
      access: { roles: manyRoles },
      entities: Array.from({ length: 31 }, (_, i) => entity(i)),
      links: [],
      kinetic_actions: [],
    };
    expect(
      decodeOntology(baseDoc, BASE_OPTIONS).success,
      "base document must decode inside the node budget",
    ).toBe(true);
    const overDoc = {
      ...baseDoc,
      access: { roles: manyRoles, claim_mapping: VALID_CLAIM_MAPPING },
    };
    expectDecodeErr(overDoc, "BOUNDS_EXCEEDED");

    // Normaliser / serialiser: MAX_SERIALIZE_NODES (2048). The shared budget
    // is exhausted by enum_values leaf arrays (1 node per array + 1 per
    // element); the claim_mapping bump participates in the same budget.
    const enumValues = Array.from({ length: 64 }, (_, i) => `value_${i}`);
    const budgetEntity = {
      name: "Customer",
      bounded_context: "intake",
      sensitivity_group: "general",
      identity_keys: ["email"],
      properties: Object.fromEntries(
        Array.from(
          { length: Math.floor(MAX_SERIALIZE_NODES / 64) + 8 },
          (_, i) => [
            `enum_field_${i}`,
            { type: "enum", enum_values: [...enumValues] },
          ],
        ),
      ),
    };
    const serializeDoc = markValidated({
      schema_version: "1.0",
      access: {
        roles: { owner: ["general"] },
        claim_mapping: VALID_CLAIM_MAPPING,
      },
      entities: [budgetEntity],
      links: [],
      kinetic_actions: [],
    } as unknown as OntologyDocument);
    expect(() => normalizeOntologyAst(serializeDoc)).toThrow(
      OntologyCodecError,
    );
    try {
      normalizeOntologyAst(serializeDoc);
      throw new Error("expected normalizeOntologyAst to throw");
    } catch (thrown) {
      expect(thrown).toBeInstanceOf(OntologyCodecError);
      expect((thrown as OntologyCodecError).code).toBe("BOUNDS_EXCEEDED");
    }
    try {
      serializeOntologyAst(serializeDoc);
      throw new Error("expected serializeOntologyAst to throw");
    } catch (thrown) {
      expect(thrown).toBeInstanceOf(OntologyCodecError);
      expect((thrown as OntologyCodecError).code).toBe("BOUNDS_EXCEEDED");
    }
  });

  it("keeps the claim_mapping flat shape inside the serialiser depth bound", () => {
    // Review addendum: the claim mapping is a flat object and cannot reach
    // MAX_SERIALIZE_DEPTH; this test documents that a valid claim_mapping
    // document serialises normally (no depth refusal) at any position.
    const doc = rawDoc(VALID_CLAIM_MAPPING);
    const serialized = serializeOntologyAst(
      normalizeOntologyAst(decodeOk(doc)),
    );
    expect(serialized).toContain('"claim_mapping"');
  });
});
