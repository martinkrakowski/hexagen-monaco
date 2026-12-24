import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { validateApiKeyFormat } from "../../src/domain/services/api-key-format-validator.js";

describe("validateApiKeyFormat", () => {
  it("accepts a valid OpenAI key (sk- + 32+ alphanumeric)", () => {
    const result = validateApiKeyFormat(
      "sk-abcdefghijklmnopqrstuvwxyz123456",
      "openai",
    );
    assert.strictEqual(result.success, true);
  });

  it("accepts a valid Anthropic key (sk-ant- + 32+ alphanumeric/dash)", () => {
    const result = validateApiKeyFormat(
      "sk-ant-abcdefghijklmnopqrstuvwxyz1234567890abcd",
      "anthropic",
    );
    assert.strictEqual(result.success, true);
  });

  it("accepts a valid Cohere key (40 alphanumeric)", () => {
    const result = validateApiKeyFormat(
      "abcdefghijklmnopqrstuvwxyz0123456789ABCD",
      "cohere",
    );
    assert.strictEqual(result.success, true);
  });

  it("rejects an OpenAI key that is too short", () => {
    const result = validateApiKeyFormat("sk-abc", "openai");
    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "invalid_key_format");
      assert.strictEqual(result.error.provider, "openai");
    }
  });

  it("rejects an Anthropic key with wrong prefix", () => {
    const result = validateApiKeyFormat(
      "sk-wrong-abcdefghijklmnopqrstuvwxyz1234567890",
      "anthropic",
    );
    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "invalid_key_format");
      assert.strictEqual(result.error.provider, "anthropic");
    }
  });

  it("rejects a Cohere key that is too short", () => {
    const result = validateApiKeyFormat("shortkey123", "cohere");
    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "invalid_key_format");
      assert.strictEqual(result.error.provider, "cohere");
    }
  });

  it("rejects an empty string for OpenAI", () => {
    const result = validateApiKeyFormat("", "openai");
    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "invalid_key_format");
    }
  });

  it("rejects an empty string for Anthropic", () => {
    const result = validateApiKeyFormat("", "anthropic");
    assert.strictEqual(result.success, false);
  });

  it("rejects an empty string for Cohere", () => {
    const result = validateApiKeyFormat("", "cohere");
    assert.strictEqual(result.success, false);
  });

  it("rejects an OpenAI key with special characters", () => {
    const result = validateApiKeyFormat(
      "sk-abc!defghijklmnopqrstuvwxyz123456",
      "openai",
    );
    assert.strictEqual(result.success, false);
  });

  it("rejects a Cohere key with dashes", () => {
    const result = validateApiKeyFormat(
      "sk-ant-abcdefghijklmnopqrstuvwxyz1234567890",
      "cohere",
    );
    assert.strictEqual(result.success, false);
  });

  it("accepts sk-proj-, sk-svcacct- and sk-ant- keys with underscores", () => {
    const body = "made_up-".repeat(5);
    for (const [key, provider] of [
      [`sk-proj-${body}`, "openai"],
      [`sk-svcacct-${body}`, "openai"],
      [`sk-ant-api03-${body}`, "anthropic"],
    ] as const) {
      assert.strictEqual(validateApiKeyFormat(key, provider).success, true);
    }
  });

  it("refuses an Anthropic key offered as OpenAI", () => {
    const result = validateApiKeyFormat(
      `sk-ant-api03-${"x".repeat(40)}`,
      "openai",
    );
    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.match(result.error.message, /looks like an Anthropic key/);
    }
  });

  it("accepts 20 to 256 characters and refuses one outside", () => {
    const ok = (length: number) =>
      validateApiKeyFormat(`sk-${"x".repeat(length - 3)}`, "openai").success;
    assert.deepStrictEqual(
      [ok(19), ok(20), ok(256), ok(257)],
      [false, true, true, false],
    );
  });

  it("refuses an OpenRouter key offered as OpenAI", () => {
    const key = ["sk-or-", "v1-", "0123456789abcdef".repeat(4)].join("");
    const result = validateApiKeyFormat(key, "openai");
    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.match(result.error.message, /looks like an OpenRouter key/);
    }
  });

  it("refuses an OpenRouter key offered as Anthropic or Cohere", () => {
    const key = ["sk-or-", "v1-", "0123456789abcdef".repeat(4)].join("");
    for (const provider of ["anthropic", "cohere"] as const) {
      assert.strictEqual(validateApiKeyFormat(key, provider).success, false);
    }
  });

  it("refuses the wider OpenRouter prefix as OpenAI", () => {
    const result = validateApiKeyFormat(`sk-or-${"x".repeat(30)}`, "openai");
    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.match(result.error.message, /looks like an OpenRouter key/);
    }
  });

  it("accepts an OpenAI key that only resembles another prefix", () => {
    for (const key of [
      `sk-or${"x".repeat(30)}`,
      `sk-proj-or-${"x".repeat(30)}`,
    ]) {
      assert.strictEqual(validateApiKeyFormat(key, "openai").success, true);
    }
  });
});
