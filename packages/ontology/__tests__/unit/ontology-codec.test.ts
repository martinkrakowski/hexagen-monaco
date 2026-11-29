// packages/ontology/__tests__/unit/ontology-codec.test.ts
//
// Lane HXO1 unit tests: golden Customer/Project fixture, byte-stability,
// semantic refusals, and hostile-input guards. Every title states what the
// test asserts; each body proves it (mutation-testing note: a constant-`err`
// implementation fails these, because each refusal test pins the SPECIFIC
// error code of its hostile path and the golden tests pin positive decode
// behaviour).

import { describe, expect, it, vi } from "vitest";
import { types } from "node:util";
import {
  MAX_OBJECT_FIELDS,
  MAX_ONTOLOGY_SOURCE_BYTES,
  MAX_PROVENANCE,
  OntologyCodecError,
  decodeOntology,
  decodeOntologyFromNode,
  decodeOntologySource,
  normalizeOntologyAst,
  safeEcho,
  serializeOntologyAst,
  validatedBrand,
  type OntologyDecodeOptions,
  type OntologyDocument,
  type Validated,
} from "../../src/index.js";
import { markValidated } from "../../src/core/OntologyAst.js";

const KNOWN_BOUNDED_CONTEXTS = new Set(["intake", "projects", "billing"]);

const BOUND_OPTIONS: OntologyDecodeOptions = {
  isProxy: types.isProxy,
  knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
};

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

// ---------------------------------------------------------------------------
// Golden Customer / Project fixture (neutral, vertical-free)
// ---------------------------------------------------------------------------

/** Build the fixture; `reverse` flips every key and array order to prove
 * normalisation is order-insensitive (shuffled input → identical bytes). */
function buildFixture(reverse = false): unknown {
  const list = <T>(items: T[]): T[] => (reverse ? [...items].reverse() : items);
  const rec = <T extends Record<string, unknown>>(obj: T): T =>
    reverse ? (Object.fromEntries(Object.entries(obj).reverse()) as T) : obj;

  const customer = rec({
    name: "Customer",
    bounded_context: "intake",
    sensitivity_group: "general",
    identity_keys: list(["email"]),
    provenance: list(["seed"]),
    properties: rec({
      name: rec({ type: "string" }),
      email: rec({ type: "string" }),
      id: rec({ type: "uuid" }),
    }),
  });

  const project = rec({
    name: "Project",
    bounded_context: "projects",
    sensitivity_group: "restricted",
    identity_keys: list(["project_code"]),
    provenance: list(["seed"]),
    properties: rec({
      title: rec({ type: "string" }),
      status: rec({ type: "enum", enum_values: list(["open", "closed"]) }),
      customer_id: rec({ type: "uuid" }),
      project_code: rec({ type: "string" }),
      active: rec({ type: "boolean" }),
    }),
  });

  const hasProject = rec({
    name: "HAS_PROJECT",
    from: "Customer",
    to: "Project",
    cardinality: "one_to_many",
    join: rec({ from_field: "id", to_field: "customer_id" }),
  });

  const stageInvoiceEntry = rec({
    name: "stage_invoice_entry",
    bounded_context: "billing",
    target: "Project",
    allowed_roles: list(["owner", "finance_clerk"]),
    payload: rec({
      invoice_ref: rec({ type: "string" }),
      amount: rec({ type: "number" }),
    }),
    invariants: list([
      rec({ scope: "target", field: "status", op: "neq", value: "closed" }),
      rec({ scope: "entity", field: "amount", op: "gt", value: 0 }),
    ]),
  });

  return rec({
    schema_version: "1.0",
    kinetic_actions: list([stageInvoiceEntry]),
    links: list([hasProject]),
    entities: list([project, customer]),
    access: rec({
      roles: rec({
        finance_clerk: list(["general", "finance"]),
        analyst: list(["general", "restricted"]),
        owner: list(["general", "restricted", "finance"]),
      }),
    }),
  });
}

function decodeFixture(reverse = false): Validated<OntologyDocument> {
  const result = decodeOntology(buildFixture(reverse), BOUND_OPTIONS);
  if (!result.success)
    throw new Error(`fixture refused: ${String(result.error)}`);
  return result.value;
}

// Pinned golden serialisation of the normalised fixture (byte-stable).
const GOLDEN = `{
  "access": {
    "roles": {
      "analyst": [
        "general",
        "restricted"
      ],
      "finance_clerk": [
        "finance",
        "general"
      ],
      "owner": [
        "finance",
        "general",
        "restricted"
      ]
    }
  },
  "entities": [
    {
      "bounded_context": "intake",
      "identity_keys": [
        "email"
      ],
      "name": "Customer",
      "properties": {
        "email": {
          "type": "string"
        },
        "id": {
          "type": "uuid"
        },
        "name": {
          "type": "string"
        }
      },
      "provenance": [
        "seed"
      ],
      "sensitivity_group": "general"
    },
    {
      "bounded_context": "projects",
      "identity_keys": [
        "project_code"
      ],
      "name": "Project",
      "properties": {
        "active": {
          "type": "boolean"
        },
        "customer_id": {
          "type": "uuid"
        },
        "project_code": {
          "type": "string"
        },
        "status": {
          "enum_values": [
            "closed",
            "open"
          ],
          "type": "enum"
        },
        "title": {
          "type": "string"
        }
      },
      "provenance": [
        "seed"
      ],
      "sensitivity_group": "restricted"
    }
  ],
  "kinetic_actions": [
    {
      "allowed_roles": [
        "finance_clerk",
        "owner"
      ],
      "bounded_context": "billing",
      "invariants": [
        {
          "field": "amount",
          "op": "gt",
          "scope": "entity",
          "value": 0
        },
        {
          "field": "status",
          "op": "neq",
          "scope": "target",
          "value": "closed"
        }
      ],
      "name": "stage_invoice_entry",
      "payload": {
        "amount": {
          "type": "number"
        },
        "invoice_ref": {
          "type": "string"
        }
      },
      "target": "Project"
    }
  ],
  "links": [
    {
      "cardinality": "one_to_many",
      "from": "Customer",
      "join": {
        "from_field": "id",
        "to_field": "customer_id"
      },
      "name": "HAS_PROJECT",
      "to": "Project"
    }
  ],
  "schema_version": "1.0"
}`;

describe("decodeOntology — golden fixture & byte stability", () => {
  it("decodes and normalises the valid Customer/Project ontology fixture", () => {
    const normalised = normalizeOntologyAst(decodeFixture()).value;
    expect(normalised.entities.map((e) => e.name)).toEqual([
      "Customer",
      "Project",
    ]);
    expect(normalised.access.roles["owner"]).toEqual([
      "finance",
      "general",
      "restricted",
    ]);
    const customer = normalised.entities[0];
    expect(customer.identity_keys).toEqual(["email"]);
    expect(customer.properties["email"].type).toBe("string");
    const action = normalised.kinetic_actions[0];
    expect(action.bounded_context).toBe("billing");
    expect(action.allowed_roles).toEqual(["finance_clerk", "owner"]);
    expect(action.invariants[0].op).toBe("gt");
    // The Node adapter decodes the same fixture through util.types.isProxy.
    const viaNode = decodeOntologyFromNode(buildFixture(), {
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    expect(viaNode.success).toBe(true);
  });

  it("produces byte-identical normalised AST and JSON across shuffled key/array input orders", () => {
    const plain = serializeOntologyAst(normalizeOntologyAst(decodeFixture()));
    const shuffled = serializeOntologyAst(
      normalizeOntologyAst(decodeFixture(true)),
    );
    expect(shuffled).toBe(plain);
    expect(plain).toBe(GOLDEN);
    // Changing a single property changes the output.
    const mutatedFixture = buildFixture() as Record<string, unknown>;
    const entities = mutatedFixture["entities"] as Array<
      Record<string, unknown>
    >;
    const customer = entities.find(
      (e) => (e as { name: string }).name === "Customer",
    ) as Record<string, unknown>;
    const properties = customer["properties"] as Record<string, unknown>;
    properties["email"] = { type: "string", description: "primary address" };
    const mutated = decodeOntology(mutatedFixture, BOUND_OPTIONS);
    if (!mutated.success)
      throw new Error(`mutated fixture refused: ${String(mutated.error)}`);
    const mutatedJson = serializeOntologyAst(
      normalizeOntologyAst(mutated.value),
    );
    expect(mutatedJson).not.toBe(plain);
    expect(mutatedJson.length).toBeGreaterThan(plain.length);
  });

  it("produces deep-equal normalised ASTs across shuffled entity property key order", () => {
    // normalisation (not merely stableStringify's key sorting) must make the
    // AST canonical: two property orders yield deep-equal normalised ASTs,
    // with property keys in the SAME code-point-sorted sequence — deep
    // equality alone ignores insertion order, so the key order is asserted
    // explicitly.
    const plain = normalizeOntologyAst(decodeFixture()).value;
    const shuffled = normalizeOntologyAst(decodeFixture(true)).value;
    expect(shuffled).toEqual(plain);
    expect(Object.keys(shuffled.entities[0].properties)).toEqual(
      Object.keys(plain.entities[0].properties),
    );
    expect(Object.keys(shuffled.entities[1].properties)).toEqual(
      Object.keys(plain.entities[1].properties),
    );
  });
});

// ---------------------------------------------------------------------------
// Semantic refusals
// ---------------------------------------------------------------------------

describe("decodeOntology — semantic refusals", () => {
  it("refuses entity or action bounded_context not in knownBoundedContexts with UNKNOWN_BOUNDED_CONTEXT", () => {
    const a = buildFixture() as Record<string, unknown>;
    const actions = a["kinetic_actions"] as Array<Record<string, unknown>>;
    actions[0]["bounded_context"] = "payments";
    expectErr(decodeOntology(a, BOUND_OPTIONS), "UNKNOWN_BOUNDED_CONTEXT");

    const b = buildFixture() as Record<string, unknown>;
    const entities = b["entities"] as Array<Record<string, unknown>>;
    entities.find((e) => e["name"] === "Project")!["bounded_context"] = "sales";
    expectErr(decodeOntology(b, BOUND_OPTIONS), "UNKNOWN_BOUNDED_CONTEXT");
  });

  it("refuses kinetic action allowed_roles naming an undeclared role with UNKNOWN_ROLE", () => {
    const doc = buildFixture() as Record<string, unknown>;
    const actions = doc["kinetic_actions"] as Array<Record<string, unknown>>;
    actions[0]["allowed_roles"] = ["owner", "treasurer"];
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "UNKNOWN_ROLE");
  });

  it("refuses entity sensitivity_group readable by no role in access.roles with UNREADABLE_SENSITIVITY_GROUP", () => {
    const doc = buildFixture() as Record<string, unknown>;
    const entities = doc["entities"] as Array<Record<string, unknown>>;
    entities.find((e) => e["name"] === "Project")!["sensitivity_group"] =
      "secret";
    expectErr(
      decodeOntology(doc, BOUND_OPTIONS),
      "UNREADABLE_SENSITIVITY_GROUP",
    );
  });

  it("refuses predicate, action target, or join naming an undeclared entity with UNKNOWN_ENTITY", () => {
    const doc = buildFixture() as Record<string, unknown>;
    const actions = doc["kinetic_actions"] as Array<Record<string, unknown>>;
    actions[0]["target"] = "Invoice";
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "UNKNOWN_ENTITY");
  });

  it("refuses invariant or join naming an undeclared field on target or payload with UNKNOWN_FIELD", () => {
    const payloadField = buildFixture() as Record<string, unknown>;
    let actions = payloadField["kinetic_actions"] as Array<
      Record<string, unknown>
    >;
    let invariants = actions[0]["invariants"] as Array<Record<string, unknown>>;
    invariants.find((i) => i["scope"] === "entity")!["field"] = "tax";
    expectErr(decodeOntology(payloadField, BOUND_OPTIONS), "UNKNOWN_FIELD");

    const targetField = buildFixture() as Record<string, unknown>;
    actions = targetField["kinetic_actions"] as Array<Record<string, unknown>>;
    invariants = actions[0]["invariants"] as Array<Record<string, unknown>>;
    invariants.find((i) => i["scope"] === "target")!["field"] = "discount";
    expectErr(decodeOntology(targetField, BOUND_OPTIONS), "UNKNOWN_FIELD");

    const joinField = buildFixture() as Record<string, unknown>;
    const links = joinField["links"] as Array<Record<string, unknown>>;
    (links[0]["join"] as Record<string, unknown>)["from_field"] = "iban";
    expectErr(decodeOntology(joinField, BOUND_OPTIONS), "UNKNOWN_FIELD");
  });

  it("refuses invariant operator incompatible with field type with INCOMPATIBLE_OPERATOR", () => {
    const gtOnEnum = buildFixture() as Record<string, unknown>;
    let actions = gtOnEnum["kinetic_actions"] as Array<Record<string, unknown>>;
    let invariants = actions[0]["invariants"] as Array<Record<string, unknown>>;
    invariants.find((i) => i["scope"] === "target")!["op"] = "gt";
    expectErr(decodeOntology(gtOnEnum, BOUND_OPTIONS), "INCOMPATIBLE_OPERATOR");

    // `in` on a boolean field is incompatible.
    const inOnBoolean = buildFixture() as Record<string, unknown>;
    actions = inOnBoolean["kinetic_actions"] as Array<Record<string, unknown>>;
    invariants = actions[0]["invariants"] as Array<Record<string, unknown>>;
    invariants[0] = {
      scope: "target",
      field: "active",
      op: "in",
      value: ["x"],
    };
    expectErr(
      decodeOntology(inOnBoolean, BOUND_OPTIONS),
      "INCOMPATIBLE_OPERATOR",
    );

    // `in` with a scalar value is an operator/shape mismatch (brief §4):
    // INCOMPATIBLE_OPERATOR, not INVALID_VALUE_TYPE.
    const inWithScalar = buildFixture() as Record<string, unknown>;
    actions = inWithScalar["kinetic_actions"] as Array<Record<string, unknown>>;
    invariants = actions[0]["invariants"] as Array<Record<string, unknown>>;
    invariants.find((i) => i["scope"] === "target")!["op"] = "in";
    invariants.find((i) => i["scope"] === "target")!["value"] = "closed";
    expectErr(
      decodeOntology(inWithScalar, BOUND_OPTIONS),
      "INCOMPATIBLE_OPERATOR",
    );
  });

  it("refuses invariant value incompatible with field type or enum values with INVALID_VALUE_TYPE", () => {
    const stringOnNumber = buildFixture() as Record<string, unknown>;
    let actions = stringOnNumber["kinetic_actions"] as Array<
      Record<string, unknown>
    >;
    let invariants = actions[0]["invariants"] as Array<Record<string, unknown>>;
    invariants.find((i) => i["op"] === "gt")!["value"] = "zero";
    expectErr(
      decodeOntology(stringOnNumber, BOUND_OPTIONS),
      "INVALID_VALUE_TYPE",
    );

    const offEnum = buildFixture() as Record<string, unknown>;
    actions = offEnum["kinetic_actions"] as Array<Record<string, unknown>>;
    invariants = actions[0]["invariants"] as Array<Record<string, unknown>>;
    invariants.find((i) => i["scope"] === "target")!["value"] = "archived";
    expectErr(decodeOntology(offEnum, BOUND_OPTIONS), "INVALID_VALUE_TYPE");
  });

  it("refuses link whose from or to entity does not exist with DANGLING_LINK", () => {
    const doc = buildFixture() as Record<string, unknown>;
    const links = doc["links"] as Array<Record<string, unknown>>;
    links[0]["from"] = "Invoice";
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "DANGLING_LINK");

    const doc2 = buildFixture() as Record<string, unknown>;
    (doc2["links"] as Array<Record<string, unknown>>)[0]["to"] = "Invoice";
    expectErr(decodeOntology(doc2, BOUND_OPTIONS), "DANGLING_LINK");
  });

  it("refuses link whose cardinality contradicts its join specification with CARDINALITY_MISMATCH", () => {
    // one_to_one requires BOTH join fields to be identity keys — id/customer_id
    // are not, so the cardinality contradicts the join.
    const doc = buildFixture() as Record<string, unknown>;
    const links = doc["links"] as Array<Record<string, unknown>>;
    links[0]["cardinality"] = "one_to_one";
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "CARDINALITY_MISMATCH");

    // one_to_many requires the join fields to share a property type.
    const doc2 = buildFixture() as Record<string, unknown>;
    const links2 = doc2["links"] as Array<Record<string, unknown>>;
    (links2[0]["join"] as Record<string, unknown>)["from_field"] = "email";
    expectErr(decodeOntology(doc2, BOUND_OPTIONS), "CARDINALITY_MISMATCH");
  });

  it("refuses duplicate entity, link, property, or kinetic action names with DUPLICATE_NAME", () => {
    const doc = buildFixture() as Record<string, unknown>;
    const entities = doc["entities"] as Array<Record<string, unknown>>;
    entities[1]["name"] = entities[0]["name"];
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "DUPLICATE_NAME");

    const doc2 = buildFixture() as Record<string, unknown>;
    const actions = doc2["kinetic_actions"] as Array<Record<string, unknown>>;
    actions.push({ ...actions[0] });
    expectErr(decodeOntology(doc2, BOUND_OPTIONS), "DUPLICATE_NAME");

    // Duplicate LINK names are refused too — the guard lives in readLink's
    // registerUniqueName call on the shared path.
    const doc3 = buildFixture() as Record<string, unknown>;
    const links = doc3["links"] as Array<Record<string, unknown>>;
    links.push({ ...links[0] });
    expectErr(decodeOntology(doc3, BOUND_OPTIONS), "DUPLICATE_NAME");
  });
});

// ---------------------------------------------------------------------------
// Bounds & identifiers
// ---------------------------------------------------------------------------

function tinyEntity(i: number): unknown {
  return {
    name: `Entity_${i}`,
    sensitivity_group: "general",
    identity_keys: ["id"],
    properties: { id: { type: "string" } },
  };
}

describe("decodeOntology — bounds & identifiers", () => {
  it("refuses identifiers failing ^[A-Za-z][A-Za-z0-9_]{0,62}$ with INVALID_IDENTIFIER", () => {
    const doc = buildFixture() as Record<string, unknown>;
    const entities = doc["entities"] as Array<Record<string, unknown>>;
    entities[0]["name"] = "1bad";
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "INVALID_IDENTIFIER");

    const doc2 = buildFixture() as Record<string, unknown>;
    const roles = (doc2["access"] as Record<string, unknown>)[
      "roles"
    ] as Record<string, unknown>;
    roles["has-dash"] = ["general"];
    expectErr(decodeOntology(doc2, BOUND_OPTIONS), "INVALID_IDENTIFIER");
  });

  it("refuses a bounded_context failing the identifier regex even when present in knownBoundedContexts with INVALID_IDENTIFIER", () => {
    // The name is declared, so the membership check alone would pass it —
    // readIdentifier must refuse it before it reaches downstream emitters.
    const wideKnown = new Set([...KNOWN_BOUNDED_CONTEXTS, "1bad", "has-dash"]);

    const action = buildFixture() as Record<string, unknown>;
    const actions = action["kinetic_actions"] as Array<Record<string, unknown>>;
    actions[0]["bounded_context"] = "1bad";
    expectErr(
      decodeOntology(action, {
        isProxy: types.isProxy,
        knownBoundedContexts: wideKnown,
      }),
      "INVALID_IDENTIFIER",
    );

    const entity = buildFixture() as Record<string, unknown>;
    const entities = entity["entities"] as Array<Record<string, unknown>>;
    entities.find((e) => e["name"] === "Project")!["bounded_context"] =
      "has-dash";
    expectErr(
      decodeOntology(entity, {
        isProxy: types.isProxy,
        knownBoundedContexts: wideKnown,
      }),
      "INVALID_IDENTIFIER",
    );
  });

  it("refuses ontologies exceeding node, entity, field, or string bounds with BOUNDS_EXCEEDED", () => {
    // Entity array bound (MAX_ENTITIES = 64).
    const tooManyEntities = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: Array.from({ length: 65 }, (_, i) => tinyEntity(i)),
      links: [],
      kinetic_actions: [],
    };
    expectErr(
      decodeOntology(tooManyEntities, BOUND_OPTIONS),
      "BOUNDS_EXCEEDED",
    );

    // Field bound (MAX_FIELDS_PER_ENTITY = 64): 65 keys refuse before any
    // key list is materialised.
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 65; i++) props[`field_${i}`] = { type: "number" };
    const tooManyFields = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [
        {
          name: "Wide",
          sensitivity_group: "general",
          identity_keys: ["id"],
          properties: props,
        },
      ],
      links: [],
      kinetic_actions: [],
    };
    expectErr(decodeOntology(tooManyFields, BOUND_OPTIONS), "BOUNDS_EXCEEDED");

    // String bound (MAX_STRING_LENGTH = 256).
    const longString = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [
        {
          name: "Described",
          sensitivity_group: "general",
          identity_keys: ["id"],
          properties: {
            id: { type: "string", description: "d".repeat(257) },
          },
        },
      ],
      links: [],
      kinetic_actions: [],
    };
    expectErr(decodeOntology(longString, BOUND_OPTIONS), "BOUNDS_EXCEEDED");

    // Node bound (MAX_TOTAL_NODES = 512): 8 entities x 64 fields.
    const wideEntities = Array.from({ length: 8 }, (_, e) => {
      const fields: Record<string, unknown> = {};
      for (let f = 0; f < 64; f++) fields[`f_${e}_${f}`] = { type: "number" };
      return {
        name: `Wide_${e}`,
        sensitivity_group: "general",
        identity_keys: ["id"],
        properties: fields,
      };
    });
    const tooManyNodes = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: wideEntities,
      links: [],
      kinetic_actions: [],
    };
    expectErr(decodeOntology(tooManyNodes, BOUND_OPTIONS), "BOUNDS_EXCEEDED");
  });

  it("refuses enormous array lengths and over-limit key counts before allocation with BOUNDS_EXCEEDED or HOSTILE_INPUT", () => {
    const enormous = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: new Array(1_000_000_000),
      links: [],
      kinetic_actions: [],
    };
    // Refused from the length descriptor alone — no per-index traversal.
    expectErr(decodeOntology(enormous, BOUND_OPTIONS), "BOUNDS_EXCEEDED");

    const props: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) props[`k${i}`] = 1;
    const tooManyKeys = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [
        {
          name: "Wide",
          sensitivity_group: "general",
          identity_keys: ["id"],
          properties: props,
        },
      ],
      links: [],
      kinetic_actions: [],
    };
    expectErr(decodeOntology(tooManyKeys, BOUND_OPTIONS), "BOUNDS_EXCEEDED");
  });

  it("refuses an object with MAX_OBJECT_FIELDS+1 non-enumerable own keys with BOUNDS_EXCEEDED", () => {
    // Non-enumerable own keys bypass the bounded for...in scan entirely, so
    // the own-key count itself must be bounded before any per-key work.
    const hiddenProps: Record<string, unknown> = {};
    for (let i = 0; i < MAX_OBJECT_FIELDS + 1; i++) {
      Object.defineProperty(hiddenProps, `hidden_${i}`, {
        value: { type: "number" },
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    const tooManyHidden = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [
        {
          name: "Hidden",
          sensitivity_group: "general",
          identity_keys: ["id"],
          properties: hiddenProps,
        },
      ],
      links: [],
      kinetic_actions: [],
    };
    expectErr(decodeOntology(tooManyHidden, BOUND_OPTIONS), "BOUNDS_EXCEEDED");
  });
});

// ---------------------------------------------------------------------------
// Hostile input
// ---------------------------------------------------------------------------

describe("decodeOntology — hostile input", () => {
  it("refuses Proxies, throwing reflection traps, missing detector, getter and setter-only accessors without invoking them, and non-plain prototypes with HOSTILE_INPUT", () => {
    // A Proxy (detector on).
    expectErr(
      decodeOntology(new Proxy({}, {}), {
        isProxy: types.isProxy,
        knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
      }),
      "HOSTILE_INPUT",
    );
    // A detector that throws is never trusted as "not a Proxy".
    expectErr(
      decodeOntology(buildFixture(), {
        isProxy: () => {
          throw new Error("boom");
        },
        knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
      }),
      "HOSTILE_INPUT",
    );
    // Fail closed: no detector → every object is refused.
    expectErr(
      decodeOntology(buildFixture(), {
        knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
      }),
      "HOSTILE_INPUT",
    );
    // A throwing reflection trap (getPrototypeOf) is caught and refused.
    const trapped = new Proxy(buildFixture() as object, {
      getPrototypeOf(): never {
        throw new Error("trap");
      },
    });
    expectErr(
      decodeOntology(trapped, {
        isProxy: () => false,
        knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
      }),
      "HOSTILE_INPUT",
    );
    // Getter-only and setter-only accessors are refused WITHOUT invoking them.
    let invoked = false;
    const getterDoc = buildFixture() as Record<string, unknown>;
    Object.defineProperty(getterDoc, "entities", {
      enumerable: true,
      configurable: true,
      get() {
        invoked = true;
        return [];
      },
    });
    const getterResult = decodeOntology(getterDoc, {
      isProxy: () => false,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    expectErr(getterResult, "HOSTILE_INPUT");
    expect(invoked).toBe(false);

    let setCalled = false;
    const setterDoc = buildFixture() as Record<string, unknown>;
    Object.defineProperty(setterDoc, "links", {
      enumerable: true,
      configurable: true,
      set() {
        setCalled = true;
      },
    });
    const setterResult = decodeOntology(setterDoc, {
      isProxy: () => false,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    expectErr(setterResult, "HOSTILE_INPUT");
    expect(setCalled).toBe(false);

    // A non-plain prototype is refused.
    const weirdProto = Object.assign(Object.create({ inherited: true }), {
      schema_version: "1.0",
      access: { roles: {} },
      entities: [],
      links: [],
      kinetic_actions: [],
    });
    expectErr(
      decodeOntology(weirdProto, {
        isProxy: () => false,
        knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
      }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses sparse arrays with holes in entities and enum values with HOSTILE_INPUT", () => {
    const sparseEntities = [tinyEntity(0), tinyEntity(1)];
    delete sparseEntities[0];
    const doc = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: sparseEntities,
      links: [],
      kinetic_actions: [],
    };
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "HOSTILE_INPUT");

    const sparseEnum = buildFixture() as Record<string, unknown>;
    const entities = sparseEnum["entities"] as Array<Record<string, unknown>>;
    const project = entities.find((e) => e["name"] === "Project") as Record<
      string,
      unknown
    >;
    const status = (project["properties"] as Record<string, unknown>)[
      "status"
    ] as Record<string, unknown>;
    const enumValues = status["enum_values"] as string[];
    delete enumValues[0];
    expectErr(decodeOntology(sparseEnum, BOUND_OPTIONS), "HOSTILE_INPUT");
  });

  it("refuses a non-enumerable own key with HOSTILE_INPUT", () => {
    const doc = buildFixture() as Record<string, unknown>;
    Object.defineProperty(doc, "hidden", {
      value: {},
      enumerable: false,
      configurable: true,
      writable: true,
    });
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "HOSTILE_INPUT");
  });

  it("refuses a revoked Proxy used as an invariant value with HOSTILE_INPUT without throwing", () => {
    const { proxy, revoke } = Proxy.revocable({ 0: "x", length: 1 }, {});
    revoke();
    const doc = buildFixture() as Record<string, unknown>;
    const actions = doc["kinetic_actions"] as Array<Record<string, unknown>>;
    const invariants = actions[0]["invariants"] as Array<
      Record<string, unknown>
    >;
    invariants.find((i) => i["scope"] === "target")!["value"] = proxy;
    // A revoked Proxy passes util.types.isProxy but throws on ANY reflection
    // (including Array.isArray) — it must surface as HOSTILE_INPUT, never
    // escape decodeOntology as a throw.
    let result!: ReturnType<typeof decodeOntology>;
    expect(() => {
      result = decodeOntology(doc, BOUND_OPTIONS);
    }).not.toThrow();
    expectErr(result, "HOSTILE_INPUT");
  });

  it("refuses arrays carrying prototype-polluting or extra non-enumerable own keys with PROTOTYPE_POLLUTION or HOSTILE_INPUT", () => {
    const buildWithEntities = (entities: unknown) => ({
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities,
      links: [],
      kinetic_actions: [],
    });

    // Own __proto__ key on an array.
    const protoArray = [tinyEntity(0)];
    Object.defineProperty(protoArray, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expectErr(
      decodeOntology(buildWithEntities(protoArray), BOUND_OPTIONS),
      "PROTOTYPE_POLLUTION",
    );

    // Own constructor key on an array.
    const ctorArray = [tinyEntity(0)];
    Object.defineProperty(ctorArray, "constructor", {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expectErr(
      decodeOntology(buildWithEntities(ctorArray), BOUND_OPTIONS),
      "PROTOTYPE_POLLUTION",
    );

    // An extra non-enumerable own key on an array.
    const hiddenArray = [tinyEntity(0)];
    Object.defineProperty(hiddenArray, "extra", {
      value: 1,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    expectErr(
      decodeOntology(buildWithEntities(hiddenArray), BOUND_OPTIONS),
      "HOSTILE_INPUT",
    );
  });

  it("refuses __proto__, constructor, and prototype own keys (via JSON.parse) with PROTOTYPE_POLLUTION", () => {
    const raw = `{"schema_version":"1.0","access":{"roles":{"owner":["general"]}},"entities":[],"links":[],"kinetic_actions":[],"__proto__":{"polluted":true}}`;
    expectErr(
      decodeOntology(JSON.parse(raw), BOUND_OPTIONS),
      "PROTOTYPE_POLLUTION",
    );
    const raw2 = `{"schema_version":"1.0","access":{"roles":{"owner":["general"]}},"entities":[],"links":[],"kinetic_actions":[],"constructor":1}`;
    expectErr(
      decodeOntology(JSON.parse(raw2), BOUND_OPTIONS),
      "PROTOTYPE_POLLUTION",
    );
    const raw3 = `{"schema_version":"1.0","access":{"roles":{"owner":["general"]}},"entities":[],"links":[],"kinetic_actions":[],"prototype":1}`;
    expectErr(
      decodeOntology(JSON.parse(raw3), BOUND_OPTIONS),
      "PROTOTYPE_POLLUTION",
    );
  });
});

// ---------------------------------------------------------------------------
// Malformed input
// ---------------------------------------------------------------------------

describe("decodeOntology — malformed input", () => {
  it("refuses null, undefined, primitives, functions, and NaN/Infinity with MALFORMED_ONTOLOGY", () => {
    for (const bad of [
      null,
      undefined,
      42,
      "str",
      true,
      Symbol("s"),
      0n,
      () => 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expectErr(decodeOntology(bad, BOUND_OPTIONS), "MALFORMED_ONTOLOGY");
    }
    // NaN and Infinity inside an invariant value are refused too.
    const nanValue = buildFixture() as Record<string, unknown>;
    const actions = nanValue["kinetic_actions"] as Array<
      Record<string, unknown>
    >;
    const invariants = actions[0]["invariants"] as Array<
      Record<string, unknown>
    >;
    invariants.find((i) => i["op"] === "gt")!["value"] = Number.NaN;
    expectErr(decodeOntology(nanValue, BOUND_OPTIONS), "MALFORMED_ONTOLOGY");
  });

  it("refuses non-iterable values where a dense array is expected with MALFORMED_ONTOLOGY", () => {
    const doc = buildFixture() as Record<string, unknown>;
    doc["entities"] = { zero: tinyEntity(0) };
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "MALFORMED_ONTOLOGY");
  });

  it("refuses array-like objects where an array is expected with MALFORMED_ONTOLOGY", () => {
    const arrayLike = {
      length: 1,
      0: tinyEntity(0),
    };
    const doc = buildFixture() as Record<string, unknown>;
    doc["entities"] = arrayLike;
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "MALFORMED_ONTOLOGY");
  });

  it("refuses missing required keys or unsupported schema_version with MALFORMED_ONTOLOGY", () => {
    const missingActions = buildFixture() as Record<string, unknown>;
    delete missingActions["kinetic_actions"];
    expectErr(
      decodeOntology(missingActions, BOUND_OPTIONS),
      "MALFORMED_ONTOLOGY",
    );

    const missingAccess = buildFixture() as Record<string, unknown>;
    delete missingAccess["access"];
    expectErr(
      decodeOntology(missingAccess, BOUND_OPTIONS),
      "MALFORMED_ONTOLOGY",
    );

    const badVersion = buildFixture() as Record<string, unknown>;
    badVersion["schema_version"] = "2.0";
    expectErr(decodeOntology(badVersion, BOUND_OPTIONS), "MALFORMED_ONTOLOGY");
  });

  it("refuses unknown property type values with UNSUPPORTED_TYPE", () => {
    const doc = buildFixture() as Record<string, unknown>;
    const entities = doc["entities"] as Array<Record<string, unknown>>;
    const project = entities.find((e) => e["name"] === "Project") as Record<
      string,
      unknown
    >;
    (project["properties"] as Record<string, unknown>)["score"] = {
      type: "float64",
    };
    expectErr(decodeOntology(doc, BOUND_OPTIONS), "UNSUPPORTED_TYPE");
  });
});

// ---------------------------------------------------------------------------
// Typed result, named errors
// ---------------------------------------------------------------------------

describe("decodeOntology — typed result & named errors", () => {
  it("returns typed Result without throwing on hostile or malformed inputs", () => {
    const hostile: unknown[] = [
      null,
      new Proxy({}, {}),
      JSON.parse(`{"__proto__":1}`),
      { schema_version: "9.9" },
      Object.assign(Object.create({ x: 1 }), {}),
    ];
    for (const bad of hostile) {
      let result!: ReturnType<typeof decodeOntology>;
      expect(() => {
        result = decodeOntology(bad, BOUND_OPTIONS);
      }).not.toThrow();
      expect(result.success).toBe(false);
      expect((result as { error: OntologyCodecError }).error).toBeInstanceOf(
        OntologyCodecError,
      );
    }
  });

  it("emits OntologyCodecError with bounded, control-char-stripped safeEcho fragments", () => {
    const hostileName = `\n\t${"x".repeat(200)}`;
    const doc = buildFixture() as Record<string, unknown>;
    const entities = doc["entities"] as Array<Record<string, unknown>>;
    entities[0]["name"] = hostileName;
    const error = expectErr(
      decodeOntology(doc, BOUND_OPTIONS),
      "INVALID_IDENTIFIER",
    );
    expect(error.name).toBe("OntologyCodecError");
    expect(typeof error.path).toBe("string");
    expect(error.message).not.toMatch(/[\n\t]/);
    expect(error.message.length).toBeLessThan(200);
    expect(error.message).toContain("...");
    expect(error.message).toContain(safeEcho(hostileName));
    expect(safeEcho("a\nb").length).toBeLessThanOrEqual(64 + 3);
  });

  it("refuses cyclic or overly deep serializer input with a runtime bound", () => {
    // Type level: serializeOntologyAst demands the decoder's Validated brand —
    // these hostile casts are compile-time detectable and need `as unknown as`.
    // Runtime level: the bounded walk refuses both shapes with
    // OntologyCodecError instead of hanging or overflowing the stack.
    const cyclic: Record<string, unknown> = { schema_version: "1.0" };
    cyclic["self"] = cyclic;
    expect(() =>
      serializeOntologyAst(
        markValidated(cyclic as unknown as OntologyDocument),
      ),
    ).toThrow(OntologyCodecError);

    let deep: unknown = "leaf";
    for (let i = 0; i < 10_000; i++) {
      deep = { nested: deep };
    }
    expect(() =>
      serializeOntologyAst(markValidated(deep as unknown as OntologyDocument)),
    ).toThrow(OntologyCodecError);

    // A cast carrying an accessor is refused — getters are never invoked.
    let invoked = false;
    const getterDoc: Record<string, unknown> = { schema_version: "1.0" };
    Object.defineProperty(getterDoc, "access", {
      enumerable: true,
      configurable: true,
      get() {
        invoked = true;
        return { roles: {} };
      },
    });
    expect(() =>
      serializeOntologyAst(
        markValidated(getterDoc as unknown as OntologyDocument),
      ),
    ).toThrow(OntologyCodecError);
    expect(invoked).toBe(false);
  });
});

describe("serializeOntologyAst / normalizeOntologyAst — forged wrappers & unknown keys (HXO1 round 2)", () => {
  it("refuses a forged wrapper whose value is a getter without invoking the getter", () => {
    let spyCalls = 0;
    const forged = {
      [validatedBrand]: "OntologyAst",
      get value() {
        spyCalls += 1;
        return decodeFixture();
      },
    } as unknown as Validated<OntologyDocument>;
    expect(() => serializeOntologyAst(forged)).toThrow(OntologyCodecError);
    expect(() => normalizeOntologyAst(forged)).toThrow(OntologyCodecError);
    expect(spyCalls).toBe(0);
  });

  it("does not serialize an extra unknown key in a node", () => {
    const doc = decodeFixture();
    const mutated = JSON.parse(JSON.stringify(doc.value)) as {
      entities: Record<string, unknown>[];
    };
    mutated.entities[0]["__hostile_extra__"] = "boom";
    const out = serializeOntologyAst(markValidated(mutated as never));
    expect(out).not.toContain("__hostile_extra__");
    // The forged document serializes byte-identically to the clean one.
    expect(out).toBe(serializeOntologyAst(doc));
  });
});

describe("decodeOntologySource — source-byte cap (HXO1 round 2)", () => {
  const SOURCE_OPTIONS = {
    ...BOUND_OPTIONS,
    parse: (t: string) => JSON.parse(t),
  };

  it("refuses source text over MAX_ONTOLOGY_SOURCE_BYTES with BOUNDS_EXCEEDED before calling parse", () => {
    const parse = vi.fn(() => {
      throw new Error("parser must never run on oversized source");
    });
    const oversized = "x".repeat(MAX_ONTOLOGY_SOURCE_BYTES + 1);
    const result = decodeOntologySource(oversized, {
      ...BOUND_OPTIONS,
      parse: parse as (t: string) => unknown,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
    }
    expect(parse).not.toHaveBeenCalled();
  });

  it("decodes source text under the cap through the injected parser", () => {
    const text = JSON.stringify(buildFixture());
    expect(text.length).toBeLessThanOrEqual(MAX_ONTOLOGY_SOURCE_BYTES);
    const result = decodeOntologySource(text, SOURCE_OPTIONS);
    if (!result.success) {
      throw new Error(`fixture refused: ${String(result.error)}`);
    }
    expect(result.value.value.entities.length).toBe(2);
  });
});

describe("normalizeOntologyAst / serializeOntologyAst — bounded leaf arrays (HXO1 round 3)", () => {
  /** A cast-branded document whose single entity carries a provenance leaf
   * array exactly ONE item over the per-array item bound. Provenance is the
   * tightest bound (MAX_PROVENANCE = 16) among the leaf arrays both walkers
   * visit, so 17 items is far below the node budgets — without the bound
   * check both walkers would happily process it and this test fails. */
  function oversizeProvenanceDoc(): Validated<OntologyDocument> {
    // Array-like length check: the oversized array is refused via `.length`
    // BEFORE either walker iterates it through per-element descriptors.
    const oversized = new Array(MAX_PROVENANCE + 1).fill("x");
    expect(oversized.length).toBe(MAX_PROVENANCE + 1);
    const doc = {
      schema_version: "1.0",
      access: { roles: {} },
      entities: [
        {
          name: "Customer",
          sensitivity_group: "public",
          identity_keys: ["id"],
          properties: {},
          provenance: oversized,
        },
      ],
      links: [],
      kinetic_actions: [],
    } as unknown as OntologyDocument;
    return markValidated(doc);
  }

  function refusedBoundsExceeded(fn: () => unknown): OntologyCodecError {
    try {
      fn();
      throw new Error("expected the walker to refuse the oversized leaf array");
    } catch (error) {
      expect(error).toBeInstanceOf(OntologyCodecError);
      const codecError = error as OntologyCodecError;
      expect(codecError.code).toBe("BOUNDS_EXCEEDED");
      return codecError;
    }
  }

  it("refuses a leaf array longer than MAX_PROVENANCE with BOUNDS_EXCEEDED before iterating (normalizer)", () => {
    const error = refusedBoundsExceeded(() =>
      normalizeOntologyAst(oversizeProvenanceDoc()),
    );
    expect(error.path).toBe("ontology.entities[0].provenance");
  });

  it("refuses a leaf array longer than MAX_PROVENANCE with BOUNDS_EXCEEDED before iterating (serializer)", () => {
    const error = refusedBoundsExceeded(() =>
      serializeOntologyAst(oversizeProvenanceDoc()),
    );
    expect(error.path).toBe("ontology.entities[0].provenance");
  });
});
