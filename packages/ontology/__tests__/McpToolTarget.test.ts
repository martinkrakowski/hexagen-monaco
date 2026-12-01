// packages/ontology/__tests__/McpToolTarget.test.ts
//
// HXO28: composite MCP tool target — profile composition, golden snapshot
// byte-identity with the individual emitters, byte stability, and every
// fail-closed refusal path. Each title states what the test asserts; each
// refusal test pins the SPECIFIC error code of its hostile path.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import {
  OntologyCodecError,
  compileMcpTools,
  createMcpToolEmitter,
  decodeOntologySource,
  type McpToolTargetOptions,
  type OntologyDocument,
  type Validated,
} from "../src/index.js";
import { validatedBrand } from "../src/core/OntologyAst.js";

const KNOWN_BOUNDED_CONTEXTS = new Set(["intake", "projects", "billing"]);
const FIXTURE_URL = new URL(
  "./fixtures/customer-project.ontology.json",
  import.meta.url,
);
const READ_SNAPSHOT_URL = new URL(
  "./snapshots/customer-project.mcp-read-tools.json.snap",
  import.meta.url,
);
const KINETIC_SNAPSHOT_URL = new URL(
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

function emitter(options: Partial<McpToolTargetOptions> = {}) {
  return createMcpToolEmitter({ isProxy: types.isProxy, ...options });
}

const defaultEmitter = emitter();
const readOnlyEmitter = emitter({ profile: "read-only" });

describe("McpToolTarget — positive composition", () => {
  it("mcp_tools_default_profile_matches_golden_snapshots", () => {
    for (const e of [defaultEmitter, emitter({ profile: "default" })]) {
      const result = e.emit(decodeFixture());
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.value.map((f) => f.path)).toEqual([
        "mcp-kinetic-tools.json",
        "mcp-read-tools.json",
      ]);
      const kinetic = result.value.find(
        (f) => f.path === "mcp-kinetic-tools.json",
      );
      const read = result.value.find((f) => f.path === "mcp-read-tools.json");
      expect(kinetic?.content).toBe(readFileSync(KINETIC_SNAPSHOT_URL, "utf8"));
      expect(read?.content).toBe(readFileSync(READ_SNAPSHOT_URL, "utf8"));
    }
  });

  it("mcp_tools_read_only_profile_omits_kinetic_and_approval_artefacts", () => {
    // The fixture contains kinetic_actions; read-only must still refuse to
    // emit anything but the read tools.
    const result = readOnlyEmitter.emit(decodeFixture());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.map((f) => f.path)).toEqual(["mcp-read-tools.json"]);
    expect(result.value[0].content).toBe(
      readFileSync(READ_SNAPSHOT_URL, "utf8"),
    );
    // No approval-gate artefacts anywhere in the emitted content.
    for (const file of result.value) {
      expect(file.content).not.toContain("approvalGate");
      expect(file.content).not.toContain('"readOnly": false');
      expect(file.content).not.toContain('"readOnly":false');
    }
  });

  it("mcp_tools_is_byte_stable_across_input_ordering", () => {
    const fixture = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as object;
    for (const e of [defaultEmitter, readOnlyEmitter]) {
      const plain = e.emit(decodeFixture());
      const shuffled = e.emit(
        decodeFixture(JSON.stringify(reverseKeyOrder(fixture))),
      );
      expect(plain.success).toBe(true);
      expect(shuffled.success).toBe(true);
      if (!plain.success || !shuffled.success) return;
      expect(shuffled.value).toEqual(plain.value);
      expect(shuffled.value.map((f) => f.path)).toEqual(
        [...plain.value.map((f) => f.path)].sort(),
      );
    }
  });
});

describe("McpToolTarget — options refusals", () => {
  it("refuses_non_object_options_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    for (const bad of [undefined, null, 42, "options", [], [{}]]) {
      const direct = compileMcpTools(
        doc,
        bad as unknown as McpToolTargetOptions,
      );
      expectErr(direct, "HOSTILE_INPUT");
      if (direct.success) return;
      expect((direct.error as OntologyCodecError).path).toBe("options");
      let constructed: unknown;
      try {
        constructed = createMcpToolEmitter(
          bad as unknown as McpToolTargetOptions,
        );
      } catch (cause) {
        throw new Error(
          `construction threw on ${String(bad)}: ${String(cause)}`,
        );
      }
      const viaEmitter = (
        constructed as {
          emit: (d: Validated<OntologyDocument>) => unknown;
        }
      ).emit(doc) as { success: boolean; error?: unknown };
      expectErr(viaEmitter, "HOSTILE_INPUT");
      if (viaEmitter.success) return;
      expect((viaEmitter.error as OntologyCodecError).path).toBe("options");
    }
  });

  it("refuses_accessor_options_without_invoking_getter_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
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
      const direct = compileMcpTools(
        doc,
        bag as unknown as McpToolTargetOptions,
      );
      expectErr(direct, "HOSTILE_INPUT");
      expect(getterInvoked).toBe(false);
      const viaEmitter = createMcpToolEmitter(
        bag as unknown as McpToolTargetOptions,
      ).emit(doc);
      expectErr(viaEmitter, "HOSTILE_INPUT");
      expect(getterInvoked).toBe(false);
    }
  });

  it("flagged_proxy_options_run_no_key_or_prototype_trap_before_the_gate", () => {
    const doc = decodeFixture();
    let ownKeysCalls = 0;
    const target = {};
    const proxyOptions: object = new Proxy(target, {
      ownKeys(t) {
        ownKeysCalls += 1;
        return Reflect.ownKeys(t);
      },
      getPrototypeOf(t) {
        ownKeysCalls += 1;
        return Reflect.getPrototypeOf(t);
      },
      getOwnPropertyDescriptor(t, key) {
        if (key === "isProxy") {
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: (candidate: unknown) => candidate === proxyOptions,
          };
        }
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
    });
    const result = compileMcpTools(
      doc,
      proxyOptions as unknown as McpToolTargetOptions,
    );
    expectErr(result, "HOSTILE_INPUT");
    expect(ownKeysCalls).toBe(0);
  });

  it("refuses_trap_that_throws_an_unprintable_value_without_throwing", () => {
    const doc = decodeFixture();
    const unprintable = {
      toString() {
        throw new Error("toString must not escape");
      },
    };
    const bag = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw unprintable;
        },
      },
    );
    const result = compileMcpTools(
      doc,
      bag as unknown as McpToolTargetOptions,
    );
    expectErr(result, "HOSTILE_INPUT");
  });

  it("refuses_class_instance_options_as_not_a_plain_object", () => {
    const doc = decodeFixture();
    class Options {
      readonly isProxy = types.isProxy;
    }
    const result = compileMcpTools(
      doc,
      new Options() as unknown as McpToolTargetOptions,
    );
    expectErr(result, "HOSTILE_INPUT");
  });

  it("refuses_polluting_options_keys_with_PROTOTYPE_POLLUTION", () => {
    const doc = decodeFixture();
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const bag: Record<string, unknown> = {
        isProxy: types.isProxy,
      };
      Object.defineProperty(bag, key, {
        enumerable: true,
        value: {},
        writable: true,
        configurable: true,
      });
      const direct = compileMcpTools(
        doc,
        bag as unknown as McpToolTargetOptions,
      );
      expectErr(direct, "PROTOTYPE_POLLUTION");
      const viaEmitter = createMcpToolEmitter(
        bag as unknown as McpToolTargetOptions,
      ).emit(doc);
      expectErr(viaEmitter, "PROTOTYPE_POLLUTION");
    }
  });

  it("refuses_proxy_or_invalid_detector_options_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    // Proxy options bag whose detector flags only the Proxy itself, so the
    // missing-detector and type checks pass and validation reaches and
    // exercises the Proxy gate over the options bag itself.
    const proxyOptions = new Proxy({}, {});
    Object.assign(proxyOptions, {
      isProxy: (candidate: unknown) => candidate === proxyOptions,
    });
    const cases: unknown[] = [
      proxyOptions,
      {}, // isProxy missing
      { isProxy: "not-a-function" }, // non-function detector
      { isProxy: () => true }, // detector that claims everything is a Proxy
      {
        get isProxy() {
          throw new Error("detector throws");
        },
      },
    ];
    for (const bad of cases) {
      const direct = compileMcpTools(doc, bad as McpToolTargetOptions);
      expectErr(direct, "HOSTILE_INPUT");
      const viaEmitter = createMcpToolEmitter(bad as McpToolTargetOptions).emit(
        doc,
      );
      expectErr(viaEmitter, "HOSTILE_INPUT");
    }
  });

  it("refuses_revoked_proxy_options_with_HOSTILE_INPUT", () => {
    // A revoked Proxy makes Array.isArray (and any other reflection) throw a
    // native TypeError before the validator's own try/catch blocks. Both
    // entry points must fail closed with HOSTILE_INPUT, never throw.
    const doc = decodeFixture();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const direct = compileMcpTools(
      doc,
      revoked.proxy as unknown as McpToolTargetOptions,
    );
    expectErr(direct, "HOSTILE_INPUT");
    if (direct.success) return;
    expect((direct.error as OntologyCodecError).path).toBe("options");
    let constructed: unknown;
    try {
      constructed = createMcpToolEmitter(
        revoked.proxy as unknown as McpToolTargetOptions,
      );
    } catch (cause) {
      throw new Error(`construction threw on revoked proxy: ${String(cause)}`);
    }
    const viaEmitter = (
      constructed as {
        emit: (d: Validated<OntologyDocument>) => unknown;
      }
    ).emit(doc) as { success: boolean; error?: unknown };
    expectErr(viaEmitter, "HOSTILE_INPUT");
    if (viaEmitter.success) return;
    expect((viaEmitter.error as OntologyCodecError).path).toBe("options");
  });

  it("refuses_unknown_options_keys_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    const bags: Record<string, unknown>[] = [
      { isProxy: types.isProxy, profle: "read-only" },
      { isProxy: types.isProxy, profile: "read-only", extra: true },
      { isProxy: types.isProxy, [Symbol("k")]: "read-only" },
    ];
    for (const options of bags) {
      const direct = compileMcpTools(
        doc,
        options as unknown as McpToolTargetOptions,
      );
      expectErr(direct, "HOSTILE_INPUT");
      if (direct.success) return;
      expect((direct.error as OntologyCodecError).path).toBe("options");
      const viaEmitter = createMcpToolEmitter(
        options as unknown as McpToolTargetOptions,
      ).emit(doc);
      expectErr(viaEmitter, "HOSTILE_INPUT");
      if (viaEmitter.success) return;
      expect((viaEmitter.error as OntologyCodecError).path).toBe("options");
    }
  });

  it("refuses_unknown_profile_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    for (const profile of ["admin", 123, true, null]) {
      const options = { isProxy: types.isProxy, profile };
      const direct = compileMcpTools(
        doc,
        options as unknown as McpToolTargetOptions,
      );
      expectErr(direct, "HOSTILE_INPUT");
      if (direct.success) return;
      expect((direct.error as OntologyCodecError).path).toBe("options.profile");
      const viaEmitter = createMcpToolEmitter(
        options as unknown as McpToolTargetOptions,
      ).emit(doc);
      expectErr(viaEmitter, "HOSTILE_INPUT");
      if (viaEmitter.success) return;
      expect((viaEmitter.error as OntologyCodecError).path).toBe(
        "options.profile",
      );
    }
  });
});

describe("McpToolTarget — document refusals propagate", () => {
  it("propagates_malformed_or_hostile_doc_refusals", () => {
    const rawDoc = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [],
      links: [],
      kinetic_actions: [],
    };
    const cases: Array<[string, Validated<OntologyDocument> | object]> = [
      // Unbranded document — refused by the boundary brand check.
      ["unbranded", rawDoc as unknown as Validated<OntologyDocument>],
      // Forged brand — a plain object carrying the symbol is still refused.
      [
        "forged",
        {
          [validatedBrand]: "OntologyAst",
          value: rawDoc,
        } as unknown as Validated<OntologyDocument>,
      ],
      // Proxy document — refused by the injected detector.
      [
        "proxy",
        new Proxy(rawDoc, {}) as unknown as Validated<OntologyDocument>,
      ],
    ];
    for (const [, doc] of cases) {
      const direct = compileMcpTools(doc as Validated<OntologyDocument>, {
        isProxy: types.isProxy,
      });
      expectErr(direct, "HOSTILE_INPUT");
      const viaEmitter = emitter().emit(doc as Validated<OntologyDocument>);
      expectErr(viaEmitter, "HOSTILE_INPUT");
    }
  });
});
