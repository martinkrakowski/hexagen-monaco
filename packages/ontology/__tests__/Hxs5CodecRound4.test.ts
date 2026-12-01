// packages/ontology/__tests__/Hxs5CodecRound4.test.ts
//
// Round-4 boundary-hardening contract tests: a bounded prototype-chain walk
// for `knownBoundedContexts`, array `length` validation before the own-key
// enumeration, and gating a transparent Proxy options bag with the detector
// it carries.

import assert from "node:assert/strict";
import { types } from "node:util";
import { describe, it } from "vitest";

import { markValidated, OntologyCodecError } from "../src/core/OntologyAst.js";
import {
  decodeOntology,
  normalizeOntologyAst,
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

describe("HXS5 round 4 — bounded knownBoundedContexts prototype walk", () => {
  it("refuses a knownBoundedContexts whose prototype chain never terminates", () => {
    const cyclic: object = new Proxy(
      {},
      {
        getPrototypeOf() {
          return cyclic;
        },
      },
    );
    const options = {
      isProxy: () => false,
      knownBoundedContexts: cyclic,
    } as unknown as OntologyDecodeOptions;
    const error = expectErr(
      decodeOntology(validRaw(), options),
      "HOSTILE_INPUT",
      "decodeOntology.options",
    );
    assert.match(error.message, /prototype chain is cyclic/);
  });
});

describe("HXS5 round 4 — array length validated before the own-key enumeration", () => {
  it("refuses a forged length before enumerating own keys", () => {
    const target: unknown[] = ["x"];
    target.length = 2_000_000_000;
    let ownKeysCalls = 0;
    const hostile = new Proxy(target, {
      ownKeys(t) {
        ownKeysCalls += 1;
        return Reflect.ownKeys(t);
      },
    });
    const doc = { ...validRaw(), entities: hostile };
    assert.throws(
      () => normalizeOntologyAst(markValidated(doc as never)),
      (cause: unknown) =>
        cause instanceof OntologyCodecError &&
        cause.code === "HOSTILE_INPUT" &&
        cause.message === "document is not plain data",
    );
    assert.equal(ownKeysCalls, 0, "own keys must not be enumerated");
  });
});

describe("HXS5 round 4 — transparent Proxy options bag", () => {
  it("gates a transparent Proxy options bag with the detector it carries", () => {
    const plain = {
      isProxy: types.isProxy,
      knownBoundedContexts: new Set<string>(["intake"]),
    };
    const bag = new Proxy(plain, {});
    expectErr(
      decodeOntology(validRaw(), bag as unknown as OntologyDecodeOptions),
      "HOSTILE_INPUT",
      "decodeOntology.options",
    );
  });
});
