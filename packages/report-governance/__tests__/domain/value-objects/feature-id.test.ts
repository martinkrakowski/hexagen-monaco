import { describe, it } from "vitest";
import assert from "node:assert";
import {
  createFeatureId,
  featureIdValue,
} from "../../../src/domain/value-objects/feature-id.js";
import { FeatureIdValidationError } from "../../../src/domain/errors.js";

describe("createFeatureId", () => {
  it("creates a FeatureId from a valid string", () => {
    const id = createFeatureId("my-feature");
    assert.strictEqual(featureIdValue(id), "my-feature");
  });

  it("throws FeatureIdValidationError for empty string", () => {
    assert.throws(() => createFeatureId(""), FeatureIdValidationError);
  });

  it("throws FeatureIdValidationError for whitespace-only string", () => {
    assert.throws(() => createFeatureId("   "), FeatureIdValidationError);
  });
});

describe("createFeatureId format", () => {
  it.each([
    ["a parent path", "../x"],
    ["a slash", "a/b"],
    ["a backslash", "a\\b"],
    ["an absolute path", "/tmp/x"],
    ["an empty id", ""],
    ["a dot", "."],
    ["65 characters", "a".repeat(65)],
    ["capitals", "My-Feature"],
    ["a trailing newline", "a\n"],
    ["a device name", "con"],
    ["a numbered device name", "com1"],
    ["a number", 7],
    ["null", null],
    ["a list", ["a"]],
  ])("refuses %s", (_name, raw) => {
    assert.throws(
      () => createFeatureId(raw as string),
      FeatureIdValidationError,
    );
  });

  it.each(["a", "a".repeat(64), "console", "v2-login"])("accepts %s", (raw) => {
    assert.strictEqual(featureIdValue(createFeatureId(raw)), raw);
  });
});

describe("featureIdValue", () => {
  it("roundtrips the original string value", () => {
    const raw = "feature-abc-123";
    const id = createFeatureId(raw);
    assert.strictEqual(featureIdValue(id), raw);
  });
});
