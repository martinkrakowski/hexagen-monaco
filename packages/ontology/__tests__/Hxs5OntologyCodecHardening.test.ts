// packages/ontology/__tests__/Hxs5OntologyCodecHardening.test.ts
//
// Boundary-hardening contract tests for OntologyCodec: descriptor-only
// `options` validation, sparse-array refusal before `structuredClone`,
// bounded source measurement, and the capped `safeEcho` scan.

import assert from "node:assert/strict";
import { types } from "node:util";
import { describe, it } from "vitest";

import {
  markValidated,
  OntologyCodecError,
  type OntologyDocument,
  type Validated,
} from "../src/core/OntologyAst.js";
import {
  MAX_ECHO_SCAN,
  MAX_ONTOLOGY_SOURCE_BYTES,
  decodeOntology,
  decodeOntologySource,
  normalizeOntologyAst,
  safeEcho,
  serializeOntologyAst,
  validateDecodeOptions,
  type OntologyDecodeOptions,
} from "../src/core/OntologyCodec.js";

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

const VALID_SOURCE = JSON.stringify({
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
});

function validRaw(): Record<string, unknown> {
  return JSON.parse(VALID_SOURCE) as Record<string, unknown>;
}

function decodeOptions(
  overrides: Record<string, unknown> = {},
): OntologyDecodeOptions {
  return {
    isProxy: () => false,
    knownBoundedContexts: new Set<string>(["intake", "billing"]),
    ...overrides,
  } as OntologyDecodeOptions;
}

describe("HXS5 — descriptor-only options validation", () => {
  it("refuses accessor options without invoking getters", () => {
    let getterCalls = 0;
    const accessorOptions = {
      get isProxy() {
        getterCalls += 1;
        return () => false;
      },
      knownBoundedContexts: new Set<string>(["intake"]),
    };
    const result = decodeOntology(validRaw(), accessorOptions);
    expectErr(result, "HOSTILE_INPUT", "decodeOntology.options");
    assert.equal(getterCalls, 0);

    let knownCalls = 0;
    const accessorKnown = {
      isProxy: () => false,
      get knownBoundedContexts() {
        knownCalls += 1;
        return new Set<string>(["intake"]);
      },
    };
    const knownResult = decodeOntology(validRaw(), accessorKnown);
    expectErr(knownResult, "HOSTILE_INPUT", "decodeOntology.options");
    assert.equal(knownCalls, 0);
  });

  it("refuses a prototype-polluting own key on the options bag", () => {
    const bag: Record<string, unknown> = {
      isProxy: () => false,
      knownBoundedContexts: new Set<string>(["intake"]),
    };
    Object.defineProperty(bag, "__proto__", {
      value: { injected: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expectErr(
      decodeOntology(validRaw(), bag as unknown as OntologyDecodeOptions),
      "PROTOTYPE_POLLUTION",
      "decodeOntology.options",
    );
  });

  it("refuses missing knownBoundedContexts and missing knownBoundedContexts.has with a typed Result", () => {
    const missingKnown = {
      isProxy: () => false,
    } as unknown as OntologyDecodeOptions;
    expectErr(
      decodeOntology(validRaw(), missingKnown),
      "HOSTILE_INPUT",
      "decodeOntology.options",
    );

    const missingHas = {
      isProxy: () => false,
      knownBoundedContexts: {},
    } as unknown as OntologyDecodeOptions;
    expectErr(
      decodeOntology(validRaw(), missingHas),
      "HOSTILE_INPUT",
      "decodeOntology.options",
    );
  });

  it("still decodes a plain options bag with a real Set", () => {
    const result = decodeOntology(validRaw(), decodeOptions());
    assert.equal(result.success, true);
  });
});

describe("HXS5 — sparse-array refusal before structuredClone", () => {
  it("refuses a huge sparse array quickly without walking its full length", () => {
    const huge: unknown[] = [];
    Object.defineProperty(huge, "length", { value: 2_000_000_000 });
    huge[0] = "x";
    const doc = { ...validRaw(), entities: huge };
    const start = Date.now();
    assert.throws(
      () => normalizeOntologyAst(markValidated(doc as never)),
      (cause: unknown) =>
        cause instanceof OntologyCodecError &&
        cause.code === "HOSTILE_INPUT" &&
        cause.message === "document is not plain data",
    );
    assert.ok(Date.now() - start < 5_000, "refusal must be fast");
  });

  it("refuses a holed (sparse) short array", () => {
    const holed: unknown[] = ["a", "b"];
    holed.length = 5; // index 2..4 are holes
    const doc = { ...validRaw(), entities: holed };
    assert.throws(
      () => normalizeOntologyAst(markValidated(doc as never)),
      (cause: unknown) =>
        cause instanceof OntologyCodecError && cause.code === "HOSTILE_INPUT",
    );
  });

  it("refuses an accessor length descriptor", () => {
    const target: unknown[] = ["x"];
    const hostile = new Proxy(target, {
      getOwnPropertyDescriptor(t, key) {
        if (key === "length") {
          return {
            get: () => 1,
            enumerable: true,
            configurable: true,
          };
        }
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
      ownKeys(t) {
        return Reflect.ownKeys(t);
      },
    });
    const doc = { ...validRaw(), entities: hostile };
    assert.throws(
      () => normalizeOntologyAst(markValidated(doc as never)),
      (cause: unknown) =>
        cause instanceof OntologyCodecError && cause.code === "HOSTILE_INPUT",
    );
  });

  it("still normalises a dense valid document", () => {
    const decoded = decodeOntology(validRaw(), decodeOptions());
    assert.equal(decoded.success, true);
    const normalised = normalizeOntologyAst(
      (decoded as unknown as { value: Validated<OntologyDocument> }).value,
    );
    assert.equal(normalised.value.entities.length, 1);
  });
});

describe("HXS5 — bounded utf8ByteLength and the 256 KiB cap", () => {
  it("stops counting past MAX_ONTOLOGY_SOURCE_BYTES and refuses the source before the parser runs", () => {
    let parseCalls = 0;
    const oversized = "a".repeat(MAX_ONTOLOGY_SOURCE_BYTES * 4);
    const result = decodeOntologySource(oversized, {
      ...decodeOptions(),
      parse: (text: string) => {
        parseCalls += 1;
        return JSON.parse(text);
      },
    });
    expectErr(result, "BOUNDS_EXCEEDED", "ontology");
    assert.equal(parseCalls, 0);
  });

  it("decodeOntology enforces the 256 KiB cap on string input", () => {
    const result = decodeOntology(
      "a".repeat(MAX_ONTOLOGY_SOURCE_BYTES + 1),
      decodeOptions(),
    );
    expectErr(result, "BOUNDS_EXCEEDED", "ontology");
  });
});

describe("HXS5 — capped safeEcho scan", () => {
  it("caps the scan on leading control characters", () => {
    const hostile = "\u0007".repeat(MAX_ECHO_SCAN + 4096) + "tail";
    assert.equal(safeEcho(hostile), "...");
  });

  it("strips control characters and keeps visible prefixes bounded", () => {
    assert.equal(safeEcho("ab" + "\u0000".repeat(5000)), "...");
    assert.equal(safeEcho("x".repeat(100)), `${"x".repeat(64)}...`);
  });

  it("returns a fixed non-content detail for strings exceeding the scan cap without echoing their prefix", () => {
    const overlong = `VISIBLE${"\u0000".repeat(MAX_ECHO_SCAN + 1)}`;
    const echoed = safeEcho(overlong);
    assert.equal(echoed, "...");
    assert.ok(!echoed.includes("VISIBLE"));
  });
});

describe("HXS5 — nested guard around the injected parser catch", () => {
  it("refuses a throwing Proxy-trapped parser error as a typed Result", () => {
    const trapped = new Proxy(
      { message: "boom" },
      {
        getPrototypeOf() {
          throw new Error("getPrototypeOf trap");
        },
      },
    );
    const result = decodeOntologySource(VALID_SOURCE, {
      ...decodeOptions(),
      parse: () => {
        throw trapped;
      },
    });
    const error = expectErr(result, "MALFORMED_ONTOLOGY", "ontology");
    assert.ok(error.message.startsWith("the injected parser threw:"));
  });

  it("refuses a parser error whose message getter throws", () => {
    const hostile = new Error("unused");
    Object.defineProperty(hostile, "message", {
      get() {
        throw new Error("message getter");
      },
      configurable: true,
    });
    const result = decodeOntologySource(VALID_SOURCE, {
      ...decodeOptions(),
      parse: () => {
        throw hostile;
      },
    });
    const error = expectErr(result, "MALFORMED_ONTOLOGY", "ontology");
    assert.ok(
      error.message.endsWith("an unreadable thrown value"),
      `unexpected detail: ${error.message}`,
    );
  });
});

describe("HXS5 — membership guard and revoked-proxy options", () => {
  function validRawWithContext(): Record<string, unknown> {
    const raw = validRaw();
    const entities = raw["entities"] as Array<Record<string, unknown>>;
    entities[0]["bounded_context"] = "intake";
    return raw;
  }

  it("returns a typed Result when the knownBoundedContexts membership check throws", () => {
    const hostileKnown = new Set<string>(["intake"]);
    Object.defineProperty(hostileKnown, "has", {
      value: () => {
        throw new Error("membership check exploded");
      },
      configurable: true,
    });
    const options = {
      isProxy: () => false,
      knownBoundedContexts: hostileKnown,
    } as unknown as OntologyDecodeOptions;
    expectErr(
      decodeOntology(validRawWithContext(), options),
      "HOSTILE_INPUT",
      "entities[User].bounded_context",
    );
  });

  it("returns a typed Result for a revoked Proxy passed as the options bag", () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expectErr(
      decodeOntology(
        validRaw(),
        revoked.proxy as unknown as OntologyDecodeOptions,
      ),
      "HOSTILE_INPUT",
      "decodeOntology.options",
    );
  });
});

describe("HXS5 fix round 2 — trusted pre-reflection Proxy gates", () => {
  it("refuses a Proxy options bag before its reflection traps run when a trusted detector is supplied out of band", () => {
    let protoReads = 0;
    let descriptorReads = 0;
    const target = {
      isProxy: () => false,
      knownBoundedContexts: new Set<string>(["intake"]),
    };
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
    const result = validateDecodeOptions(
      bag,
      "decodeOntology.options",
      false,
      (value: unknown) => value === bag,
    );
    expectErr(result, "HOSTILE_INPUT", "decodeOntology.options");
    assert.equal(protoReads, 0);
    assert.equal(descriptorReads, 0);
  });

  it("refuses an inherited accessor has without invoking the getter and without accepting undeclared contexts", () => {
    let getterCalls = 0;
    const proto = {
      get has() {
        getterCalls += 1;
        return () => true;
      },
    };
    const known: Record<string, unknown> = Object.create(proto);
    const raw = validRaw();
    const entities = raw["entities"] as Array<Record<string, unknown>>;
    entities[0]["bounded_context"] = "rogue";
    const options = {
      isProxy: () => false,
      knownBoundedContexts: known,
    } as unknown as OntologyDecodeOptions;
    expectErr(
      decodeOntology(raw, options),
      "HOSTILE_INPUT",
      "decodeOntology.options",
    );
    assert.equal(getterCalls, 0);
  });

  it("refuses a Proxy document in the normalisation and serialisation entry points before its reflection traps run", () => {
    const decoded = decodeOntology(validRaw(), decodeOptions());
    assert.equal(decoded.success, true);
    const wrapper = (
      decoded as unknown as { value: Validated<OntologyDocument> }
    ).value;
    const innerDoc = (wrapper as unknown as { value: unknown }).value as object;
    let protoReads = 0;
    let ownKeysReads = 0;
    const proxyDoc = new Proxy(innerDoc, {
      getPrototypeOf(t) {
        protoReads += 1;
        return Object.getPrototypeOf(t);
      },
      ownKeys(t) {
        ownKeysReads += 1;
        return Reflect.ownKeys(t);
      },
    });
    const hostile = (cause: unknown): boolean =>
      cause instanceof OntologyCodecError && cause.code === "HOSTILE_INPUT";
    assert.throws(
      () =>
        normalizeOntologyAst(markValidated(proxyDoc as never), {
          isProxy: types.isProxy,
        }),
      hostile,
    );
    assert.equal(protoReads, 0);
    assert.equal(ownKeysReads, 0);
    assert.throws(
      () =>
        serializeOntologyAst(markValidated(proxyDoc as never), {
          isProxy: types.isProxy,
        }),
      hostile,
    );
    assert.equal(protoReads, 0);
    assert.equal(ownKeysReads, 0);
  });
});
