import { describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAnswer,
  InvalidAnswerError,
} from "../../src/application/check-answer.js";
import { InMemoryAddOnMaterializer } from "../../src/infrastructure/in-memory-add-on-materializer.js";
import { createFileSystemTemplateFileLoader } from "../../src/infrastructure/file-system-template-file-loader.js";
import { FileSystemTemplateRegistry } from "../../src/infrastructure/template-registry.adapter.js";
import type { TemplateQuestion, AnswerMap } from "../../src/domain/index.js";

const prompt = "p";
const options = ["a", "b"];
const select: TemplateQuestion = { id: "s", type: "select", prompt, options };
const multi: TemplateQuestion = {
  id: "m",
  type: "multiselect",
  prompt,
  options,
};
const bool: TemplateQuestion = { id: "b", type: "boolean", prompt };
const text: TemplateQuestion = {
  id: "t",
  type: "text",
  prompt,
  validation: { pattern: "^x+$", message: "x only" },
};
const auto: TemplateQuestion = {
  id: "u",
  type: "auto",
  prompt,
  derivedFrom: "one.two",
} as TemplateQuestion;

describe("checkAnswer", () => {
  it.each<[string, TemplateQuestion, unknown]>([
    ["a listed option", select, "b"],
    ["a list of options", multi, ["a", "b"]],
    ["an empty list", multi, []],
    ["a boolean", bool, false],
    ["matching text", text, "xx"],
    ["empty text despite a pattern", text, ""],
    ["a derived string", auto, "v"],
    ["a derived list", auto, ["v"]],
    ["a derived boolean", auto, true],
  ])("returns %s unchanged", (_name, question, value) => {
    assert.strictEqual(checkAnswer(question, value), value);
  });

  it.each<[string, TemplateQuestion, unknown]>([
    ["an unlisted option", select, "zz-value"],
    ["a list for a select", select, ["a"]],
    ["a list with an unlisted option", multi, ["a", "zz-value"]],
    ["text for a list", multi, "a"],
    ["an array-like object for a list", multi, { 0: "a", length: 1 }],
    ["text for a boolean", bool, "true"],
    ["text outside the pattern", text, "zz-value"],
    ["a number for text", text, 7],
    ["a list for text", text, ["x"]],
    ["null for text", text, null],
    ["an object for a derived answer", auto, { v: "zz-value" }],
    [
      "non-empty text under a pattern that does not compile",
      { ...text, validation: { pattern: "(", message: "m" } },
      "zz-value",
    ],
  ])("refuses %s, naming the question only", (_name, question, value) => {
    assert.throws(
      () => checkAnswer(question, value),
      (error) =>
        error instanceof InvalidAnswerError &&
        error.message ===
          `The answer for '${question.id}' does not fit its question.`,
    );
  });
});

const TEMPLATES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../templates",
);
const materializer = new InMemoryAddOnMaterializer(
  new FileSystemTemplateRegistry(TEMPLATES_DIR),
  createFileSystemTemplateFileLoader(TEMPLATES_DIR),
);

describe("materializing with supplied answers", () => {
  it("returns one error and no files for the whole set when one answer does not fit", async () => {
    const result = await materializer.materialize({
      "env-setup": {},
      "design-system": { primary_color: "zz-value" },
    });
    assert.strictEqual(result.files.size, 0);
    assert.strictEqual(result.errors.length, 1);
    assert.ok(!result.errors[0].includes("zz-value"));
  });

  it("ignores unknown and reserved question ids", async () => {
    const answers = JSON.parse(
      '{"__proto__":{"x":1},"constructor":2,"nope":null}',
    ) as AnswerMap;
    const result = await materializer.materialize({ "env-setup": answers });
    assert.deepStrictEqual(result.errors, []);
    assert.ok(result.files.size > 0);
  });
});
