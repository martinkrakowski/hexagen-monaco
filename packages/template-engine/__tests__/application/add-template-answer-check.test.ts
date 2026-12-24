import { describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAnswer,
  InvalidAnswerError,
} from "../../src/application/check-answer.js";
import { AddTemplateUseCase } from "../../src/application/use-cases/add-template.use-case.js";
import { DefaultingQuestionEngine } from "../../src/infrastructure/defaulting-question-engine.adapter.js";
import { InMemoryTemplateConfigStore } from "../../src/infrastructure/in-memory-template-config-store.adapter.js";
import { InMemoryAddOnMaterializer } from "../../src/infrastructure/in-memory-add-on-materializer.js";
import { createFileSystemTemplateFileLoader } from "../../src/infrastructure/file-system-template-file-loader.js";
import { FileSystemTemplateRegistry } from "../../src/infrastructure/template-registry.adapter.js";
import type {
  TemplateManifest,
  TemplateQuestion,
  AnswerMap,
} from "../../src/domain/index.js";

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

describe("supplied answers for a question named like an inherited property", () => {
  const answersFor = async (id: string, supplied: AnswerMap) => {
    const manifest: TemplateManifest = {
      id: "stub",
      name: "stub",
      description: "stub",
      version: "1.0.0",
      requires: [],
      conflicts: [],
      questions: [{ id, type: "text", prompt, default: "from-default" }],
      envVars: [],
      outputs: [],
      checklist: [],
    };
    const emitted: AnswerMap[] = [];
    const useCase = new AddTemplateUseCase(
      { loadAll: async () => [manifest], loadOne: async () => manifest },
      new DefaultingQuestionEngine(),
      {
        emit: async (_manifest, answers) => {
          emitted.push(answers);
          return { warnings: [], generatedFiles: [] };
        },
      },
      new InMemoryTemplateConfigStore(),
      true,
    );
    await useCase.execute({
      templateIds: ["stub"],
      projectRoot: "/unused",
      overrideAnswers: { stub: supplied },
    });
    return emitted;
  };

  it.each(["constructor", "toString"])(
    "uses the default for '%s' when no answer of its own is supplied",
    async (id) => {
      const emitted = await answersFor(id, {});
      assert.deepStrictEqual(emitted, [{ [id]: "from-default" }]);
    },
  );

  it.each(["constructor", "toString"])(
    "uses the supplied answer for '%s' when it is an own key",
    async (id) => {
      const supplied = JSON.parse(`{"${id}":"from-caller"}`) as AnswerMap;
      const emitted = await answersFor(id, supplied);
      assert.deepStrictEqual(emitted, [{ [id]: "from-caller" }]);
    },
  );
});
