// packages/ontology/__tests__/Hxs5NodeAdapterHardening.test.ts
//
// Boundary-hardening contract tests for the Node adapter: the caller's
// `options` bag is read through own descriptors only (the bag is never
// spread and getters are never invoked), and the 256 KiB source cap holds.

import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { OntologyCodecError } from "../src/core/OntologyAst.js";
import { decodeOntologyFromNode } from "../src/adapters/node/index.js";
import { MAX_ONTOLOGY_SOURCE_BYTES } from "../src/core/OntologyCodec.js";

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

const VALID_RAW = {
  schema_version: "1.0",
  access: { roles: { admin: ["admin"] } },
  entities: [
    {
      name: "User",
      sensitivity_group: "admin",
      identity_keys: ["uid"],
      properties: { uid: { type: "uuid" } },
    },
  ],
  links: [],
  kinetic_actions: [],
};

function nodeOptions(
  overrides: Record<string, unknown> = {},
): Omit<Parameters<typeof decodeOntologyFromNode>[1], "isProxy"> {
  return {
    knownBoundedContexts: new Set<string>(["intake", "billing"]),
    ...overrides,
  } as Omit<Parameters<typeof decodeOntologyFromNode>[1], "isProxy">;
}

describe("HXS5 — decodeOntologyFromNode options validation", () => {
  it("refuses accessor options without invoking getters", () => {
    let getterCalls = 0;
    const accessorOptions = {
      get knownBoundedContexts() {
        getterCalls += 1;
        return new Set<string>(["intake"]);
      },
    };
    const result = decodeOntologyFromNode(
      VALID_RAW,
      accessorOptions as ReturnType<typeof nodeOptions>,
    );
    expectErr(result, "HOSTILE_INPUT", "decodeOntologyFromNode.options");
    assert.equal(getterCalls, 0);
  });

  it("refuses a missing knownBoundedContexts own property with a typed Result", () => {
    const result = decodeOntologyFromNode(
      VALID_RAW,
      {} as ReturnType<typeof nodeOptions>,
    );
    expectErr(result, "HOSTILE_INPUT", "decodeOntologyFromNode.options");
  });

  it("still decodes a plain options bag through util.types.isProxy", () => {
    const result = decodeOntologyFromNode(VALID_RAW, nodeOptions());
    assert.equal(result.success, true);
  });

  it("refuses a prototype-polluting own key on the options bag", () => {
    const bag: Record<string, unknown> = {
      knownBoundedContexts: new Set<string>(["intake"]),
    };
    Object.defineProperty(bag, "__proto__", {
      value: { injected: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expectErr(
      decodeOntologyFromNode(
        VALID_RAW,
        bag as unknown as ReturnType<typeof nodeOptions>,
      ),
      "PROTOTYPE_POLLUTION",
      "decodeOntologyFromNode.options",
    );
  });

  it("refuses an options bag with a non-plain prototype", () => {
    class Bag {
      knownBoundedContexts = new Set<string>(["intake"]);
    }
    expectErr(
      decodeOntologyFromNode(
        VALID_RAW,
        new Bag() as unknown as ReturnType<typeof nodeOptions>,
      ),
      "HOSTILE_INPUT",
      "decodeOntologyFromNode.options",
    );
  });

  it("enforces the 256 KiB cap on oversized string input", () => {
    const result = decodeOntologyFromNode(
      "a".repeat(MAX_ONTOLOGY_SOURCE_BYTES + 1),
      nodeOptions(),
    );
    expectErr(result, "BOUNDS_EXCEEDED", "ontology");
  });
});

describe("HXS5 fix round 2 — trusted pre-reflection gates in the Node adapter", () => {
  it("refuses a Proxy options bag before its reflection traps run", () => {
    let protoReads = 0;
    let descriptorReads = 0;
    const target = { knownBoundedContexts: new Set<string>(["intake"]) };
    const bag = new Proxy(target, {
      getPrototypeOf(t) {
        protoReads += 1;
        return Object.getPrototypeOf(t);
      },
      getOwnPropertyDescriptor(t, key) {
        descriptorReads += 1;
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
    });
    const result = decodeOntologyFromNode(
      VALID_RAW,
      bag as unknown as ReturnType<typeof nodeOptions>,
    );
    expectErr(result, "HOSTILE_INPUT", "decodeOntologyFromNode.options");
    assert.equal(protoReads, 0);
    assert.equal(descriptorReads, 0);
  });

  it("refuses an inherited accessor has on knownBoundedContexts without invoking the getter", () => {
    let getterCalls = 0;
    const proto = {
      get has() {
        getterCalls += 1;
        return () => true;
      },
    };
    const known: Record<string, unknown> = Object.create(proto);
    const raw = {
      ...VALID_RAW,
      entities: [
        {
          ...VALID_RAW.entities[0],
          bounded_context: "rogue",
        },
      ],
    };
    const result = decodeOntologyFromNode(raw, {
      knownBoundedContexts: known,
    } as unknown as ReturnType<typeof nodeOptions>);
    expectErr(result, "HOSTILE_INPUT", "decodeOntologyFromNode.options");
    assert.equal(getterCalls, 0);
  });

  it("refuses a Proxy knownBoundedContexts before the set is inspected", () => {
    let descriptorReads = 0;
    const known = new Proxy(new Set<string>(["rogue"]), {
      getOwnPropertyDescriptor(t, key) {
        descriptorReads += 1;
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
    });
    const raw = {
      ...VALID_RAW,
      entities: [
        {
          ...VALID_RAW.entities[0],
          bounded_context: "rogue",
        },
      ],
    };
    const result = decodeOntologyFromNode(raw, {
      knownBoundedContexts: known,
    } as unknown as ReturnType<typeof nodeOptions>);
    expectErr(
      result,
      "HOSTILE_INPUT",
      "decodeOntologyFromNode.options.knownBoundedContexts",
    );
    assert.equal(descriptorReads, 0);
  });
});
