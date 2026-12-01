// packages/ontology/__tests__/Hxs5LinkProposalsHardening.test.ts
//
// Boundary-hardening contract tests for LinkProposals: the Proxy gate runs
// BEFORE any own-key descriptor probe in `refusePollutingOwnKeys`, and every
// caught thrown value is echoed through `safeEcho` (bounded and
// control-stripped) with a fixed fallback for non-`Error` values.

import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
  markValidated,
  OntologyCodecError,
  type OntologyDocument,
  type Validated,
} from "../src/core/OntologyAst.js";
import {
  decodeSchemaSnapshot,
  proposeLinks,
  type SchemaSnapshot,
} from "../src/core/LinkProposals.js";

const isProxyAllow = (): boolean => false;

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

function snapshotRaw(table?: unknown): Record<string, unknown> {
  return {
    source: "test-dump",
    tables: [
      table ?? { name: "User", columns: [{ name: "uid", type: "uuid" }] },
    ],
  };
}

function emptyDoc(): OntologyDocument {
  return {
    schema_version: "1.0",
    access: { roles: {} },
    entities: [],
    links: [],
    kinetic_actions: [],
  };
}

describe("HXS5 — refusePollutingOwnKeys Proxy gate order", () => {
  it("refuses a Proxy at snapshot before invoking ownKeys or getOwnPropertyDescriptor traps", () => {
    const traps: string[] = [];
    const hostile = new Proxy(
      { source: "test-dump", tables: [] },
      {
        ownKeys() {
          traps.push("ownKeys");
          return Reflect.ownKeys({});
        },
        getOwnPropertyDescriptor(target, key) {
          traps.push(`gopd:${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        getPrototypeOf() {
          traps.push("getPrototypeOf");
          return Object.prototype;
        },
      },
    );
    const result = decodeSchemaSnapshot(hostile, { isProxy: () => true });
    expectErr(result, "HOSTILE_INPUT", "snapshot");
    assert.deepEqual(traps, []);
  });

  it("refuses a Proxy at a nested table element before any descriptor trap on it", () => {
    const traps: string[] = [];
    const tableProxy = new Proxy(
      { name: "User", columns: [] },
      {
        getOwnPropertyDescriptor(target, key) {
          traps.push(`gopd:${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        ownKeys() {
          traps.push("ownKeys");
          return Reflect.ownKeys({});
        },
      },
    );
    const detector = (value: unknown): boolean => value === tableProxy;
    const result = decodeSchemaSnapshot(snapshotRaw(tableProxy), {
      isProxy: detector,
    });
    expectErr(result, "HOSTILE_INPUT", "snapshot.tables[0]");
    assert.deepEqual(traps, []);
  });

  it("refuses a throwing Proxy detector before any descriptor probe", () => {
    const traps: string[] = [];
    const hostile = new Proxy(
      { source: "x", tables: [] },
      {
        getOwnPropertyDescriptor(target, key) {
          traps.push(`gopd:${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    const detector = (): boolean => {
      throw new Error("detector exploded");
    };
    const result = decodeSchemaSnapshot(hostile, { isProxy: detector });
    expectErr(result, "HOSTILE_INPUT", "snapshot");
    assert.deepEqual(traps, []);
  });

  it("still decodes a plain snapshot through the gate unchanged", () => {
    const result = decodeSchemaSnapshot(snapshotRaw(), {
      isProxy: isProxyAllow,
    });
    assert.equal(result.success, true);
  });
});

describe("HXS5 — safeEcho in the proposeLinks catch paths", () => {
  // Thrown via a const so the throw expression is not a literal; the value
  // is not an Error, forcing the fixed fallback detail.
  const nonErrorException = { code: 42 };

  it("caps and strips control characters from a thrown Error message", () => {
    const hostileEntities = new Proxy([] as unknown[], {
      get() {
        throw new Error(`\u0007blast\x00${"A".repeat(300)}`);
      },
    });
    const ontology = markValidated({
      ...emptyDoc(),
      entities: hostileEntities,
    }) as Validated<OntologyDocument>;
    const snapResult = decodeSchemaSnapshot(snapshotRaw(), {
      isProxy: isProxyAllow,
    });
    assert.equal(snapResult.success, true);
    const snapshot = (snapResult as { value: Validated<SchemaSnapshot> }).value;
    const result = proposeLinks(ontology, snapshot);
    const error = expectErr(result, "HOSTILE_INPUT", "proposeLinks");
    assert.ok(error.message.startsWith("link proposal refused: blast"));
    assert.ok(!error.message.includes("\u0007"));
    assert.ok(!error.message.includes("\x00"));
    assert.ok(error.message.length <= "link proposal refused: ".length + 67);
  });

  it("falls back to a fixed detail for a non-Error thrown value without String(cause)", () => {
    const hostileEntities = new Proxy([] as unknown[], {
      get() {
        throw nonErrorException;
      },
    });
    const ontology = markValidated({
      ...emptyDoc(),
      entities: hostileEntities,
    }) as Validated<OntologyDocument>;
    const snapResult = decodeSchemaSnapshot(snapshotRaw(), {
      isProxy: isProxyAllow,
    });
    assert.equal(snapResult.success, true);
    const snapshot = (snapResult as { value: Validated<SchemaSnapshot> }).value;
    const result = proposeLinks(ontology, snapshot);
    const error = expectErr(result, "HOSTILE_INPUT", "proposeLinks");
    assert.equal(
      error.message,
      "link proposal refused: an unreadable thrown value",
    );
  });
});
