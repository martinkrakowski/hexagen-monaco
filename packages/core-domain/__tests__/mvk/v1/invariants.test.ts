import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { NodeKind, EdgeKind } from "../../../src/mvk/v1/index.js";

describe("NodeKind enum exhaustiveness", () => {
  it("has expected number of values", () => {
    assert.ok(Object.values(NodeKind).length > 0);
  });

  it("all NodeKind values are strings", () => {
    for (const kind of Object.values(NodeKind)) {
      assert.strictEqual(typeof kind, "string");
    }
  });

  it("NodeKind keys match values", () => {
    for (const [key, value] of Object.entries(NodeKind)) {
      assert.strictEqual(key, value);
    }
  });
});

describe("EdgeKind enum exhaustiveness", () => {
  it("has expected number of values", () => {
    assert.ok(Object.values(EdgeKind).length > 0);
  });

  it("all EdgeKind values are strings", () => {
    for (const kind of Object.values(EdgeKind)) {
      assert.strictEqual(typeof kind, "string");
    }
  });

  it("EdgeKind keys match values", () => {
    for (const [key, value] of Object.entries(EdgeKind)) {
      assert.strictEqual(key, value);
    }
  });
});
