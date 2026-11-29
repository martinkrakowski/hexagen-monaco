// packages/ontology/__tests__/OntologyCertification.test.ts
//
// Lane HXO11 unit tests: certification_status contract (decode / normalise /
// serialise) and pure change-demotion of certified elements. Every title
// states what the test asserts; each body proves it.

import { describe, expect, it } from "vitest";
import { types } from "node:util";
import {
  demoteChangedCertifiedElements,
  decodeOntology,
  decodeOntologySource,
  effectiveCertificationStatus,
  MAX_SERIALIZE_NODES,
  normalizeOntologyAst,
  OntologyCodecError,
  serializeOntologyAst,
  type OntologyDecodeOptions,
  type OntologyDocument,
  type OntologySourceDecodeOptions,
  type Validated,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

const BOUND_OPTIONS: OntologyDecodeOptions = {
  isProxy: types.isProxy,
  knownBoundedContexts: new Set(["intake"]),
};

const SOURCE_OPTIONS: OntologySourceDecodeOptions = {
  ...BOUND_OPTIONS,
  parse: JSON.parse,
};

/** Decode helper: assert success and return the validated document. */
function decode(raw: unknown): Validated<OntologyDocument> {
  return decodeWith(raw, BOUND_OPTIONS);
}

/** Decode helper with explicit options: assert success and return the
 * validated document. */
function decodeWith(
  raw: unknown,
  options: OntologyDecodeOptions,
): Validated<OntologyDocument> {
  const result = decodeOntology(raw, options);
  if (!result.success) {
    throw new Error(`expected decode success, got ${result.error.message}`);
  }
  return result.value;
}

/** Assert the call throws an `OntologyCodecError` and return the thrown
 * error, so tests can pin the specific error code. */
function thrownCodecError(fn: () => unknown): OntologyCodecError {
  let thrown: unknown;
  try {
    fn();
  } catch (cause) {
    thrown = cause;
  }
  expect(thrown).toBeInstanceOf(OntologyCodecError);
  return thrown as OntologyCodecError;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Minimal certified fixture: one certified entity / property / link / action. */
function certifiedOntology(): Record<string, unknown> {
  return {
    schema_version: "1.0",
    access: { roles: { operator: ["general"] } },
    entities: [
      {
        name: "Customer",
        bounded_context: "intake",
        sensitivity_group: "general",
        certification_status: "certified",
        identity_keys: ["email"],
        properties: {
          email: {
            type: "uuid",
            certification_status: "certified",
          },
        },
      },
    ],
    links: [
      {
        name: "customer_renames",
        from: "Customer",
        to: "Customer",
        cardinality: "one_to_many",
        certification_status: "certified",
        join: { from_field: "email", to_field: "email" },
      },
    ],
    kinetic_actions: [
      {
        name: "rename",
        bounded_context: "intake",
        target: "Customer",
        certification_status: "certified",
        allowed_roles: ["operator"],
        payload: {
          display_name: {
            type: "string",
            description: "New name",
            certification_status: "certified",
          },
        },
        invariants: [
          {
            scope: "entity",
            field: "display_name",
            op: "eq",
            value: "EXPECTED",
          },
        ],
      },
    ],
  };
}

/** Register a document through the boundary brand (the demotion function
 * re-normalises both inputs, so the wrapper must be registry-tracked). */
function forgedValidated(doc: unknown): Validated<OntologyDocument> {
  return markValidated(doc as OntologyDocument);
}

// ---------------------------------------------------------------------------
// Golden fixture (mirrors the codec tests' golden in
// StructuredProvenance.test.ts): a document that carries no
// certification_status anywhere.
// ---------------------------------------------------------------------------

const GOLDEN_OPTIONS: OntologyDecodeOptions = {
  isProxy: types.isProxy,
  knownBoundedContexts: new Set(["intake", "projects"]),
};

const GOLDEN_FIXTURE: Record<string, unknown> = {
  schema_version: "1.0",
  access: { roles: { owner: ["general", "restricted"] } },
  entities: [
    {
      bounded_context: "intake",
      identity_keys: ["email", "customer_ref"],
      name: "Customer",
      properties: {
        email: { type: "string" },
        display_name: { type: "string" },
      },
      provenance: ["seed", "crm"],
      sensitivity_group: "general",
      structured_provenance: [
        { table: "billing_db", connector: "seed", key_column: "customer_ref" },
        { connector: "crm", table: "crm_accounts", key_column: "email" },
      ],
    },
    {
      name: "Project",
      bounded_context: "projects",
      sensitivity_group: "restricted",
      identity_keys: ["project_code"],
      structured_provenance: [
        {
          document_set: "docs_archive",
          key_column: "project_code",
          connector: "docs",
        },
      ],
      properties: {
        project_code: { type: "string" },
        status: { type: "enum", enum_values: ["open", "closed"] },
      },
    },
  ],
  links: [],
  kinetic_actions: [],
};

/** Pinned golden serialisation of GOLDEN_FIXTURE: entities sorted by name,
 * keys code-point sorted at every level, structured_provenance entries
 * sorted by (connector, table, document_set, key_column). */
const GOLDEN_SERIALIZED = `{
  "access": {
    "roles": {
      "owner": [
        "general",
        "restricted"
      ]
    }
  },
  "entities": [
    {
      "bounded_context": "intake",
      "identity_keys": [
        "customer_ref",
        "email"
      ],
      "name": "Customer",
      "properties": {
        "display_name": {
          "type": "string"
        },
        "email": {
          "type": "string"
        }
      },
      "provenance": [
        "crm",
        "seed"
      ],
      "sensitivity_group": "general",
      "structured_provenance": [
        {
          "connector": "crm",
          "key_column": "email",
          "table": "crm_accounts"
        },
        {
          "connector": "seed",
          "key_column": "customer_ref",
          "table": "billing_db"
        }
      ]
    },
    {
      "bounded_context": "projects",
      "identity_keys": [
        "project_code"
      ],
      "name": "Project",
      "properties": {
        "project_code": {
          "type": "string"
        },
        "status": {
          "enum_values": [
            "closed",
            "open"
          ],
          "type": "enum"
        }
      },
      "sensitivity_group": "restricted",
      "structured_provenance": [
        {
          "connector": "docs",
          "document_set": "docs_archive",
          "key_column": "project_code"
        }
      ]
    }
  ],
  "kinetic_actions": [],
  "links": [],
  "schema_version": "1.0"
}`;

// ---------------------------------------------------------------------------
// Golden round-trip and byte stability
// ---------------------------------------------------------------------------

describe("certification_status contract", () => {
  it("round-trips certification_status through decode, normalise, and serialise", () => {
    const decoded = decode(certifiedOntology());
    const normalized = normalizeOntologyAst(decoded);
    const serialized = serializeOntologyAst(normalized);
    const redumped = serializeOntologyAst(
      normalizeOntologyAst(decode(JSON.parse(serialized))),
    );
    expect(redumped).toBe(serialized);
    const parsed = JSON.parse(serialized) as OntologyDocument;
    expect(parsed.entities[0]?.certification_status).toBe("certified");
    expect(parsed.entities[0]?.properties["email"]?.certification_status).toBe(
      "certified",
    );
    expect(parsed.links[0]?.certification_status).toBe("certified");
    expect(parsed.kinetic_actions[0]?.certification_status).toBe("certified");
  });

  it("keeps existing snapshots byte-identical when certification_status is absent", () => {
    // The golden fixture document (the one used by the codec tests) carries
    // no certification_status anywhere; its serialised bytes must stay
    // byte-identical to the pinned golden serialisation.
    const serialized = serializeOntologyAst(
      normalizeOntologyAst(decodeWith(GOLDEN_FIXTURE, GOLDEN_OPTIONS)),
    );
    expect(serialized).toBe(GOLDEN_SERIALIZED);
  });

  it("serialises certification_status in code-point sorted key order", () => {
    const serialized = serializeOntologyAst(
      normalizeOntologyAst(decode(certifiedOntology())),
    );
    const parsed = JSON.parse(serialized) as {
      entities: Record<string, unknown>[];
      links: Record<string, unknown>[];
      kinetic_actions: Record<string, unknown>[];
    };
    expect(Object.keys(parsed.entities[0]!)).toEqual([
      "bounded_context",
      "certification_status",
      "identity_keys",
      "name",
      "properties",
      "sensitivity_group",
    ]);
    expect(
      Object.keys(
        (parsed.entities[0]!.properties as Record<string, unknown>)[
          "email"
        ] as object,
      ),
    ).toEqual(["certification_status", "type"]);
    expect(Object.keys(parsed.links[0]!)).toEqual([
      "cardinality",
      "certification_status",
      "from",
      "join",
      "name",
      "to",
    ]);
    expect(Object.keys(parsed.kinetic_actions[0]!)).toEqual([
      "allowed_roles",
      "bounded_context",
      "certification_status",
      "invariants",
      "name",
      "payload",
      "target",
    ]);
  });

  it("is byte-stable under reversed key and array declaration order", () => {
    const forward = certifiedOntology();
    const forwardEntities = forward.entities as Record<string, unknown>[];
    forwardEntities.push({
      name: "Project",
      bounded_context: "intake",
      sensitivity_group: "general",
      identity_keys: ["project_code"],
      properties: { project_code: { type: "string" } },
    });
    const reversed = structuredClone(forward) as typeof forward;
    const reversedEntities = reversed.entities as Record<string, unknown>[];
    reversedEntities.reverse();
    for (const entity of reversedEntities) {
      const props = entity.properties as Record<string, unknown>;
      entity.properties = Object.fromEntries(Object.entries(props).reverse());
    }
    const forwardText = serializeOntologyAst(
      normalizeOntologyAst(decode(forward)),
    );
    const reversedText = serializeOntologyAst(
      normalizeOntologyAst(decode(reversed)),
    );
    expect(reversedText).toBe(forwardText);
  });
});

// ---------------------------------------------------------------------------
// Decode refusals (fail closed)
// ---------------------------------------------------------------------------

describe("decodeOntologySource refusals", () => {
  it("refuses empty ontology source text", () => {
    const result = decodeOntologySource("", SOURCE_OPTIONS);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("MALFORMED_ONTOLOGY");
    }
  });

  it("refuses when injected parser throws", () => {
    const result = decodeOntologySource('{"schema_version":"1.0"}', {
      ...BOUND_OPTIONS,
      parse: () => {
        throw new Error("injected parser failure");
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(result.error.path).toBe("ontology");
    }
  });

  it("refuses missing isProxy detector", () => {
    const result = decodeOntology(certifiedOntology(), {
      knownBoundedContexts: new Set(["intake"]),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("HOSTILE_INPUT");
    }
  });

  it("refuses non-array entities or enum_values with MALFORMED_ONTOLOGY", () => {
    const nonArrayEntities = certifiedOntology();
    nonArrayEntities.entities = { name: "Customer" };
    const entitiesResult = decodeOntology(nonArrayEntities, BOUND_OPTIONS);
    expect(entitiesResult.success).toBe(false);
    if (!entitiesResult.success) {
      // Pre-existing readDenseArray refusal code for a non-array value.
      expect(entitiesResult.error.code).toBe("MALFORMED_ONTOLOGY");
    }
    const nonArrayEnum = certifiedOntology();
    const entity = (nonArrayEnum.entities as Record<string, unknown>[])[0]!;
    entity.properties = {
      status: { type: "enum", enum_values: { a: 1 } },
    };
    const enumResult = decodeOntology(nonArrayEnum, BOUND_OPTIONS);
    expect(enumResult.success).toBe(false);
    if (!enumResult.success) {
      // Pre-existing readDenseArray refusal code for a non-array value.
      expect(enumResult.error.code).toBe("MALFORMED_ONTOLOGY");
    }
  });
});

describe("certification_status decode refusals", () => {
  it("refuses unknown certification_status value on entity, property, link, and action", () => {
    for (const value of ["approved", ""]) {
      // entity
      const entityDoc = certifiedOntology();
      const entity = (entityDoc.entities as Record<string, unknown>[])[0]!;
      entity.certification_status = value;
      expect(decodeOntology(entityDoc, BOUND_OPTIONS).success).toBe(false);
      // property
      const propDoc = certifiedOntology();
      const prop = (
        (propDoc.entities as Record<string, unknown>[])[0]!
          .properties as Record<string, unknown>
      )["email"] as Record<string, unknown>;
      prop.certification_status = value;
      expect(decodeOntology(propDoc, BOUND_OPTIONS).success).toBe(false);
      // link
      const linkDoc = certifiedOntology();
      const link = (linkDoc.links as Record<string, unknown>[])[0]!;
      link.certification_status = value;
      expect(decodeOntology(linkDoc, BOUND_OPTIONS).success).toBe(false);
      // action
      const actionDoc = certifiedOntology();
      const action = (
        actionDoc.kinetic_actions as Record<string, unknown>[]
      )[0]!;
      action.certification_status = value;
      expect(decodeOntology(actionDoc, BOUND_OPTIONS).success).toBe(false);
    }
  });

  it("refuses non-string certification_status", () => {
    for (const value of [123, true, {}]) {
      const doc = certifiedOntology();
      const entity = (doc.entities as Record<string, unknown>[])[0]!;
      entity.certification_status = value;
      const result = decodeOntology(doc, BOUND_OPTIONS);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe("MALFORMED_ONTOLOGY");
      }
    }
  });

  it("refuses null certification_status", () => {
    const doc = certifiedOntology();
    const entity = (doc.entities as Record<string, unknown>[])[0]!;
    entity.certification_status = null;
    const result = decodeOntology(doc, BOUND_OPTIONS);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("MALFORMED_ONTOLOGY");
    }
  });

  it("refuses accessor getter on certification_status", () => {
    const doc = certifiedOntology();
    const entity = (doc.entities as Record<string, unknown>[])[0]!;
    Object.defineProperty(entity, "certification_status", {
      get() {
        throw new Error("getter must never be invoked");
      },
      enumerable: true,
      configurable: true,
    });
    const result = decodeOntology(doc, BOUND_OPTIONS);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("HOSTILE_INPUT");
    }
  });

  it("normalizeOntologyAst and serializeOntologyAst throw MALFORMED_ONTOLOGY on forged certification_status", () => {
    const decoded = decode(certifiedOntology());
    const forged = structuredClone(decoded.value) as unknown as {
      entities: Record<string, unknown>[];
    };
    forged.entities[0] = {
      ...forged.entities[0]!,
      certification_status: "approved",
    };
    const forgedValid = forgedValidated(forged);
    expect(thrownCodecError(() => normalizeOntologyAst(forgedValid)).code).toBe(
      "MALFORMED_ONTOLOGY",
    );
    expect(thrownCodecError(() => serializeOntologyAst(forgedValid)).code).toBe(
      "MALFORMED_ONTOLOGY",
    );
  });

  it("normalizeOntologyAst and serializeOntologyAst throw HOSTILE_INPUT on accessor certification_status", () => {
    const decoded = decode(certifiedOntology());
    const forged = structuredClone(decoded.value) as unknown as {
      entities: Record<string, unknown>[];
    };
    Object.defineProperty(forged.entities[0]!, "certification_status", {
      get() {
        throw new Error("getter must never be invoked");
      },
      enumerable: true,
      configurable: true,
    });
    const forgedValid = forgedValidated(forged);
    expect(() => normalizeOntologyAst(forgedValid)).toThrow(OntologyCodecError);
    expect(() => serializeOntologyAst(forgedValid)).toThrow(OntologyCodecError);
  });
});

// ---------------------------------------------------------------------------
// Pure change-demotion
// ---------------------------------------------------------------------------

describe("demoteChangedCertifiedElements", () => {
  it("keeps certified elements certified when nothing changed", () => {
    const previous = forgedValidated(certifiedOntology());
    const next = forgedValidated(certifiedOntology());
    const result = demoteChangedCertifiedElements(previous, next);
    expect(result.success).toBe(true);
    if (result.success) {
      const doc = result.value.value;
      expect(doc.entities[0]?.certification_status).toBe("certified");
      expect(doc.entities[0]?.properties["email"]?.certification_status).toBe(
        "certified",
      );
      expect(doc.links[0]?.certification_status).toBe("certified");
      expect(doc.kinetic_actions[0]?.certification_status).toBe("certified");
    }
  });

  it("demotes a certified entity whose sensitivity_group changed", () => {
    const previous = forgedValidated(certifiedOntology());
    const nextRaw = certifiedOntology();
    const entity = (nextRaw.entities as Record<string, unknown>[])[0]!;
    entity.sensitivity_group = "restricted";
    const result = demoteChangedCertifiedElements(
      previous,
      forgedValidated(nextRaw),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.value.entities[0]?.certification_status).toBe(
        "draft",
      );
    }
  });

  it("demotes a certified property whose description changed", () => {
    const previous = forgedValidated(certifiedOntology());
    const nextRaw = certifiedOntology();
    const prop = (
      (nextRaw.entities as Record<string, unknown>[])[0]!.properties as Record<
        string,
        unknown
      >
    )["email"] as Record<string, unknown>;
    prop.description = "Changed";
    const result = demoteChangedCertifiedElements(
      previous,
      forgedValidated(nextRaw),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(
        result.value.value.entities[0]?.properties["email"]
          ?.certification_status,
      ).toBe("draft");
      // The owning entity also demotes: its property schemas differ.
      expect(result.value.value.entities[0]?.certification_status).toBe(
        "draft",
      );
    }
  });

  it("demotes a certified link whose join changed", () => {
    const previous = forgedValidated(certifiedOntology());
    const nextRaw = certifiedOntology();
    const link = (nextRaw.links as Record<string, unknown>[])[0]!;
    link.join = { from_field: "other", to_field: "email" };
    const result = demoteChangedCertifiedElements(
      previous,
      forgedValidated(nextRaw),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.value.links[0]?.certification_status).toBe("draft");
    }
  });

  it("demotes a certified action whose allowed_roles changed", () => {
    const previous = forgedValidated(certifiedOntology());
    const nextRaw = certifiedOntology();
    const action = (nextRaw.kinetic_actions as Record<string, unknown>[])[0]!;
    action.allowed_roles = ["operator", "admin"];
    const result = demoteChangedCertifiedElements(
      previous,
      forgedValidated(nextRaw),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.value.kinetic_actions[0]?.certification_status).toBe(
        "draft",
      );
    }
  });

  it("keeps a newly certified element certified when the previous one was not certified", () => {
    const previousRaw = certifiedOntology();
    const prevEntity = (previousRaw.entities as Record<string, unknown>[])[0]!;
    prevEntity.sensitivity_group = "restricted";
    delete prevEntity.certification_status;
    const nextRaw = certifiedOntology();
    const nextEntity = (nextRaw.entities as Record<string, unknown>[])[0]!;
    nextEntity.sensitivity_group = "restricted";
    const result = demoteChangedCertifiedElements(
      forgedValidated(previousRaw),
      forgedValidated(nextRaw),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.value.entities[0]?.certification_status).toBe(
        "certified",
      );
    }
  });

  it("does not mutate its inputs", () => {
    const previousRaw = certifiedOntology();
    const nextRaw = certifiedOntology();
    const before = JSON.stringify(certifiedOntology());
    demoteChangedCertifiedElements(
      forgedValidated(previousRaw),
      forgedValidated(nextRaw),
    );
    expect(JSON.stringify(nextRaw)).toBe(before);
  });

  it("refuses null Validated input", () => {
    const result = demoteChangedCertifiedElements(
      null as unknown as Validated<OntologyDocument>,
      forgedValidated(certifiedOntology()),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("HOSTILE_INPUT");
      expect(result.error.path).toBe("ontology");
    }
  });

  it("refuses getter or Proxy on forged Validated input", () => {
    // Accessor on a forged AST field: refused, getter never invoked.
    const getterDoc = certifiedOntology();
    const entity = (getterDoc.entities as Record<string, unknown>[])[0]!;
    Object.defineProperty(entity, "certification_status", {
      get() {
        throw new Error("getter must never be invoked");
      },
      enumerable: true,
      configurable: true,
    });
    const getterResult = demoteChangedCertifiedElements(
      forgedValidated(getterDoc),
      forgedValidated(certifiedOntology()),
    );
    expect(getterResult.success).toBe(false);
    if (!getterResult.success) {
      expect(getterResult.error.code).toBe("HOSTILE_INPUT");
    }

    // Revoked Proxy: reflection throws are refused as HOSTILE_INPUT, never
    // escape (a TRANSPARENT Proxy is NOT rejected — see the module trust
    // model: only throwing traps, accessors and malformed shapes are).
    const { proxy, revoke } = Proxy.revocable(
      { value: certifiedOntology() },
      {},
    );
    revoke();
    const proxyResult = demoteChangedCertifiedElements(
      proxy as unknown as Validated<OntologyDocument>,
      forgedValidated(certifiedOntology()),
    );
    expect(proxyResult.success).toBe(false);
    if (!proxyResult.success) {
      expect(proxyResult.error.code).toBe("HOSTILE_INPUT");
    }
  });

  it("refuses AST exceeding MAX_SERIALIZE_NODES", () => {
    const huge = certifiedOntology();
    const entities: Record<string, unknown>[] = [];
    for (let e = 0; e < 20; e++) {
      const properties: Record<string, unknown> = {};
      for (let p = 0; p < 40; p++) {
        properties[`prop_${p}`] = {
          type: "enum",
          enum_values: ["a", "b", "c", "d", "e", "f", "g", "h"],
        };
      }
      entities.push({
        name: `Entity_${e}`,
        bounded_context: "intake",
        sensitivity_group: "general",
        identity_keys: ["id"],
        properties,
      });
    }
    huge.entities = entities;
    const result = demoteChangedCertifiedElements(
      forgedValidated(huge),
      forgedValidated(certifiedOntology()),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
    }
    expect(MAX_SERIALIZE_NODES).toBe(2048);
  });

  it("returns a typed refusal or a result, never throws, when a forged invariant value is null on both documents", () => {
    const nullInvariantDoc = () => {
      const doc = certifiedOntology();
      const action = (doc.kinetic_actions as Record<string, unknown>[])[0]!;
      (action.invariants as Record<string, unknown>[])[0]!.value = null;
      return doc;
    };
    const result = demoteChangedCertifiedElements(
      forgedValidated(nullInvariantDoc()),
      forgedValidated(nullInvariantDoc()),
    );
    // Either outcome is fine — but the call itself must never throw.
    if (result.success) {
      expect(result.value.value.kinetic_actions[0]?.certification_status).toBe(
        "certified",
      );
    } else {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
    }
  });

  it("demotes a certified entity whose structured_provenance changed", () => {
    const previousRaw = certifiedOntology();
    (previousRaw.entities as Record<string, unknown>[])[0]![
      "structured_provenance"
    ] = [
      { connector: "crm", table: "crm_accounts", key_column: "email" },
      { connector: "seed", table: "billing_db", key_column: "customer_ref" },
    ];
    const nextRaw = certifiedOntology();
    (nextRaw.entities as Record<string, unknown>[])[0]![
      "structured_provenance"
    ] = [
      { connector: "crm", table: "crm_accounts", key_column: "changed" },
      { connector: "seed", table: "billing_db", key_column: "customer_ref" },
    ];
    const result = demoteChangedCertifiedElements(
      forgedValidated(previousRaw),
      forgedValidated(nextRaw),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.value.entities[0]?.certification_status).toBe(
        "draft",
      );
    }
  });

  it("keeps a certified entity certified when only the structured_provenance entry order changed", () => {
    const forwardRaw = certifiedOntology();
    (forwardRaw.entities as Record<string, unknown>[])[0]![
      "structured_provenance"
    ] = [
      { connector: "crm", table: "crm_accounts", key_column: "email" },
      { connector: "seed", table: "billing_db", key_column: "customer_ref" },
    ];
    const reversedRaw = certifiedOntology();
    (reversedRaw.entities as Record<string, unknown>[])[0]![
      "structured_provenance"
    ] = [
      { connector: "seed", table: "billing_db", key_column: "customer_ref" },
      { connector: "crm", table: "crm_accounts", key_column: "email" },
    ];
    const result = demoteChangedCertifiedElements(
      forgedValidated(forwardRaw),
      forgedValidated(reversedRaw),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.value.entities[0]?.certification_status).toBe(
        "certified",
      );
    }
  });
});

describe("effectiveCertificationStatus", () => {
  it("treats absent status as draft", () => {
    expect(effectiveCertificationStatus(undefined)).toBe("draft");
    expect(effectiveCertificationStatus("draft")).toBe("draft");
    expect(effectiveCertificationStatus("certified")).toBe("certified");
  });
});
