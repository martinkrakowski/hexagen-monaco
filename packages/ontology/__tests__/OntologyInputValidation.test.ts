// packages/ontology/__tests__/OntologyInputValidation.test.ts
//
// HXSR1: refusal contract for validated-wrapper tracking (isValidated),
// array-shape inspection in normalizeOntologyAst / normalizeKineticAction,
// hardened sortInvariantValue, and the registry-checked unwrap in
// proposeLinks. Also proves the core and root barrels never leak
// markValidated / validatedBrand.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { types } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import * as core from "../src/core/index.js";
import * as pkg from "../src/index.js";
import {
  isValidated,
  markValidated,
  OntologyCodecError,
  type OntologyDocument,
  type OntologyKineticAction,
  type Validated,
} from "../src/core/OntologyAst.js";
import {
  decodeOntologySource,
  normalizeOntologyAst,
  serializeOntologyAst,
} from "../src/core/OntologyCodec.js";
import {
  decodeSchemaSnapshot,
  proposeLinks,
} from "../src/core/LinkProposals.js";

const KNOWN_BOUNDED_CONTEXTS = new Set(["intake", "projects", "billing"]);
const FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/customer-project.ontology.json", import.meta.url),
);

const isProxy = (): boolean => false;

function expectHostile(fn: () => unknown, path?: string): OntologyCodecError {
  try {
    fn();
    throw new Error("expected the call to be refused");
  } catch (cause) {
    assert.ok(cause instanceof OntologyCodecError, `not typed: ${String(cause)}`);
    assert.equal(cause.code, "HOSTILE_INPUT");
    if (path !== undefined) assert.equal(cause.path, path);
    return cause;
  }
}

function expectErr(
  result: { success: boolean; error?: unknown },
  code: string,
  path: string,
): OntologyCodecError {
  assert.equal(result.success, false, `expected err, got ${JSON.stringify(result)}`);
  const error = result.error as OntologyCodecError;
  assert.ok(error instanceof OntologyCodecError);
  assert.equal(error.code, code);
  assert.equal(error.path, path);
  return error;
}

/** Valid ontology document whose collections are all plain arrays. */
function docWith(
  patch: Partial<Record<string, unknown>> = {},
): OntologyDocument {
  return {
    schema_version: "1.0",
    access: { roles: { admin: ["admin"] } },
    entities: [
      {
        name: "User",
        sensitivity_group: "public",
        identity_keys: ["uid"],
        properties: { uid: { type: "uuid" } },
      },
    ],
    links: [],
    kinetic_actions: [],
    ...patch,
  } as unknown as OntologyDocument;
}

function actionWith(patch: Partial<OntologyKineticAction>): OntologyKineticAction {
  return {
    name: "send_email",
    bounded_context: "intake",
    target: "notify",
    allowed_roles: ["admin"],
    payload: {},
    invariants: [],
    ...patch,
  };
}

function snapshotRaw(): Record<string, unknown> {
  return {
    source: "test-dump",
    tables: [
      {
        name: "User",
        columns: [{ name: "uid", type: "uuid" }],
        primary_key: ["uid"],
      },
    ],
  };
}

describe("OntologyInputValidation", () => {
  it("refuses_unregistered_validated_wrapper_in_normalize_and_serialize", () => {
    const forged = {} as Validated<OntologyDocument>;
    expectHostile(() => normalizeOntologyAst(forged), "ontology");
    expectHostile(() => serializeOntologyAst(forged), "ontology");
  });

  it("refuses_unregistered_validated_wrapper_with_throwing_getter", () => {
    let invoked = false;
    const forged: { value: unknown } = {} as never;
    Object.defineProperty(forged, "value", {
      get() {
        invoked = true;
        throw new Error("boom");
      },
      enumerable: true,
    });
    expectHostile(() => normalizeOntologyAst(forged as never), "ontology");
    expectHostile(() => serializeOntologyAst(forged as never), "ontology");
    expect(invoked).toBe(false);
  });

  it("omits_markValidated_and_validatedBrand_from_core_and_root_barrels", () => {
    expect("markValidated" in core).toBe(false);
    expect("validatedBrand" in core).toBe(false);
    expect("isValidated" in core).toBe(true);
    expect("markValidated" in pkg).toBe(false);
    expect("validatedBrand" in pkg).toBe(false);
    // The real markValidated still works and registers its wrapper.
    expect(isValidated(markValidated({}))).toBe(true);
  });

  it("refuses_null_and_array_like_collections_in_normalizeOntologyAst", () => {
    const withNullEntities = markValidated(docWith({ entities: null }));
    expectHostile(() => normalizeOntologyAst(withNullEntities), "ontology.entities");

    const withNullLinks = markValidated(docWith({ links: null }));
    expectHostile(() => normalizeOntologyAst(withNullLinks), "ontology.links");

    const withNullActions = markValidated(
      docWith({ kinetic_actions: null }),
    );
    expectHostile(
      () => normalizeOntologyAst(withNullActions),
      "ontology.kinetic_actions",
    );

    // Array-like object ({ length: 1, 0: ... }) — refused at the exact path.
    const arrayLikeEntities = markValidated(
      docWith({
        entities: { length: 1, 0: docWith().entities[0] },
      }),
    );
    expectHostile(
      () => normalizeOntologyAst(arrayLikeEntities),
      "ontology.entities",
    );

    const arrayLikeInvariants = markValidated(
      docWith({
        kinetic_actions: [
          actionWith({
            invariants: { length: 1, 0: {} } as never,
          }),
        ],
      }),
    );
    expectHostile(
      () => normalizeOntologyAst(arrayLikeInvariants),
      "ontology.kinetic_actions[0].invariants",
    );
  });

  it("refuses_null_and_array_like_invariants_and_cyclic_invariant_values", () => {
    const withNullInvariants = markValidated(
      docWith({
        kinetic_actions: [actionWith({ invariants: null as never })],
      }),
    );
    expectHostile(
      () => normalizeOntologyAst(withNullInvariants),
      "ontology.kinetic_actions[0].invariants",
    );

    // A cyclic shared array inside invariant.value is refused.
    const cyclic: unknown[] = ["a"];
    cyclic.push(cyclic);
    const withCyclicValue = markValidated(
      docWith({
        kinetic_actions: [
          actionWith({
            invariants: [
              {
                scope: "entity",
                field: "status",
                op: "in",
                value: cyclic,
              } as never,
            ],
          }),
        ],
      }),
    );
    expectHostile(() => normalizeOntologyAst(withCyclicValue));

    // A non-scalar leaf (nested array) inside invariant.value is refused at
    // the exact element path.
    const withNestedLeaf = markValidated(
      docWith({
        kinetic_actions: [
          actionWith({
            invariants: [
              {
                scope: "entity",
                field: "status",
                op: "in",
                value: [["a"]],
              } as never,
            ],
          }),
        ],
      }),
    );
    expectHostile(
      () => normalizeOntologyAst(withNestedLeaf),
      "ontology.kinetic_actions[0].invariants[0].value[0]",
    );
  });

  it("refuses_unregistered_ontology_or_snapshot_and_throwing_getters_in_proposeLinks", () => {
    const decoded = decodeSchemaSnapshot(snapshotRaw(), { isProxy });
    assert.equal(decoded.success, true);
    if (!decoded.success) return;

    // Forged ontology wrapper (no value at all).
    expectErr(
      proposeLinks({} as never, decoded.value),
      "HOSTILE_INPUT",
      "proposeLinks.ontology",
    );

    // Forged snapshot wrapper.
    expectErr(
      proposeLinks(markValidated(docWith()), {} as never),
      "HOSTILE_INPUT",
      "proposeLinks.snapshot",
    );

    // Forged wrappers with throwing `value` getters — the getter is never
    // invoked.
    let invoked = 0;
    const throwing = (): Validated<OntologyDocument> => {
      const forged = {} as never;
      Object.defineProperty(forged, "value", {
        get() {
          invoked += 1;
          throw new Error("boom");
        },
        enumerable: true,
      });
      return forged;
    };
    expectErr(
      proposeLinks(throwing(), decoded.value as never),
      "HOSTILE_INPUT",
      "proposeLinks.ontology",
    );
    expectErr(
      proposeLinks(markValidated(docWith()), throwing() as never),
      "HOSTILE_INPUT",
      "proposeLinks.snapshot",
    );
    expect(invoked).toBe(0);

    // Typed refusals for hostile clocks are returned, never thrown.
    const decoded2 = decodeSchemaSnapshot(snapshotRaw(), { isProxy });
    assert.equal(decoded2.success, true);
    if (!decoded2.success) return;
    expectErr(
      proposeLinks(markValidated(docWith()), decoded2.value, {
        now: () => {
          throw new Error("clock boom");
        },
      }),
      "HOSTILE_INPUT",
      "timeout",
    );
    expectErr(
      proposeLinks(markValidated(docWith()), decoded2.value, {
        now: () => Number.NaN,
      }),
      "HOSTILE_INPUT",
      "timeout",
    );
  });

  it("preserves_byte_identical_canonical_serialization_for_customer_project_fixture", async () => {
    const source = await readFile(FIXTURE_PATH, "utf8");
    const decoded = decodeOntologySource(source, {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    if (!decoded.success) {
      throw new Error(`fixture refused: ${String(decoded.error)}`);
    }
    const first = serializeOntologyAst(decoded.value);

    // Re-decode the canonical serialization and serialize again: the
    // hardened normalisation must keep the canonical output byte-identical.
    const redecoded = decodeOntologySource(first, {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    assert.equal(
      redecoded.success,
      true,
      `canonical round-trip refused: ${redecoded.success ? "" : String(redecoded.error)}`,
    );
    if (!redecoded.success) return;
    const second = serializeOntologyAst(redecoded.value);
    assert.equal(second, first);
  });
});
