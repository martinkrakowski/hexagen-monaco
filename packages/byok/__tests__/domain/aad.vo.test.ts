import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  constructAAD,
  aadToBuffer,
} from "../../src/domain/value-objects/aad.vo.js";

describe("constructAAD", () => {
  it("carries the user, provider, key id and format version", () => {
    const aad = constructAAD({
      userId: "user-123",
      provider: "openai",
      keyId: "key-1",
    });
    assert.deepStrictEqual(aad, {
      formatVersion: 2,
      userId: "user-123",
      provider: "openai",
      keyId: "key-1",
    });
  });
});

describe("aadToBuffer", () => {
  it("encodes the fields as a JSON array", () => {
    const buf = aadToBuffer(
      constructAAD({ userId: "üser", provider: "cohere", keyId: "k" }),
    );
    assert.strictEqual(buf.toString("utf-8"), '[2,"üser","cohere","k"]');
  });

  it("gives different bytes when field boundaries move", () => {
    const a = constructAAD({ userId: "a,b", provider: "openai", keyId: "c" });
    const b = constructAAD({ userId: "a", provider: "openai", keyId: "b,c" });
    assert.notDeepStrictEqual(aadToBuffer(a), aadToBuffer(b));
  });
});
