import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { Project } from "ts-morph";
import { collectOtherReferences } from "../src/module-references.js";

function parse(...lines: string[]) {
  const project = new Project({ useInMemoryFileSystem: true });
  project.createSourceFile("/b.ts", "export const b = 1; export type T = 1;\n");
  return project.createSourceFile("/a.ts", lines.join("\n"));
}

describe("collectOtherReferences", () => {
  it("names each form with its line and target, and leaves import declarations out", () => {
    const { references, computed } = collectOtherReferences(
      parse(
        'import { b } from "./b";',
        'export { b as c } from "./b";',
        'export * from "node:fs";',
        'export type { T } from "./b";',
        'export const load = () => import("./b");',
        'export type U = import("./b").T;',
        'import d = require("./b");',
        'export const e = require("./b");',
        'export const f = require("node:fs");',
        "export { b, d };",
      ),
    );
    assert.deepEqual(
      references.map((r) => [
        r.line,
        r.form,
        r.specifier,
        r.target()?.getBaseName() ?? null,
      ]),
      [
        [2, "re-export", "./b", "b.ts"],
        [3, "re-export", "node:fs", null],
        [4, "re-export", "./b", "b.ts"],
        [5, "dynamic import", "./b", "b.ts"],
        [6, "import type", "./b", "b.ts"],
        [7, "import equals", "./b", "b.ts"],
        [8, "require", "./b", "b.ts"],
        [9, "require", "node:fs", null],
      ],
    );
    assert.deepEqual(computed, []);
  });

  it("lists computed paths and passes over literals and import.meta", () => {
    const { computed } = collectOtherReferences(
      parse(
        'const name = "./b";',
        "export const url = import.meta.url;",
        'export const a = import("./b");',
        "export const c = import(`./b`);",
        "export const d = () => import(name);",
        "export const e = import(`./${name}`);",
        "export const f = require(name);",
      ),
    );
    assert.deepEqual(computed, [5, 6, 7]);
  });

  it.each([
    ["import", '("./b")'],
    ["import", '("./b" as string)'],
    ["import", '<string>"./b"'],
    ["import", '"./b"!'],
    ["import", '(("./b" satisfies string) as string)'],
    ["require", '("./b")'],
    ["require", '("./b" as string)'],
    ["require", '"./b"!'],
    ["require", '("./b" satisfies string)'],
  ])("reads a wrapped literal path: %s(%s)", (loader, argument) => {
    const { references, computed } = collectOtherReferences(
      parse(`export const a = ${loader}(${argument});`),
    );
    assert.deepEqual(
      references.map((r) => [r.specifier, r.target()?.getBaseName()]),
      [["./b", "b.ts"]],
    );
    assert.deepEqual(computed, []);
  });

  it("still lists a wrapped path that is computed", () => {
    const { computed } = collectOtherReferences(
      parse(
        'const name = "./b";',
        "export const a = import((name));",
        "export const c = require(name as string);",
      ),
    );
    assert.deepEqual(computed, [2, 3]);
  });

  const calls = [
    'export const a = require("./b");',
    "export const c = require(1 < 2);",
  ];

  it.each([
    ["a function", "function require(c: unknown) { return c; }"],
    ["an arrow function", "const require = (c: unknown) => c;"],
    [
      "a function named createRequire inside",
      "function require(c: unknown) { return createRequire(c); }",
    ],
    ["an imported function", 'import { require } from "./own";'],
  ])("leaves out a project function called require: %s", (_title, line) => {
    const file = parse(line, ...calls);
    file
      .getProject()
      .createSourceFile("/own.ts", "export function require(c: unknown) {}\n");
    assert.deepEqual(collectOtherReferences(file), {
      references: [],
      computed: [],
    });
  });

  it.each([
    ['import { createRequire } from "node:module";', "createRequire"],
    [
      'import { createRequire as makeRequire } from "node:module";',
      "makeRequire",
    ],
    ['import { createRequire as makeRequire } from "module";', "makeRequire"],
    ['import * as m from "node:module";', "m.createRequire"],
    ['import m from "node:module";', "m.createRequire"],
    ['import { Module } from "node:module";', "Module.createRequire"],
  ])("reads require made with %s", (line, callee) => {
    const { references, computed } = collectOtherReferences(
      parse(line, `const require = ${callee}(import.meta.url);`, ...calls),
    );
    assert.deepEqual(
      references.map((r) => [r.line, r.form, r.specifier]),
      [[3, "require", "./b"]],
    );
    assert.deepEqual(computed, [4]);
  });

  it.each([
    ["another function's result", "const require = make(import.meta.url);"],
    [
      "createRequire of another module",
      'import { createRequire } from "./b"; const require = createRequire("");',
    ],
    ["a destructured value", "const { require } = tools;"],
    ["an import that does not resolve", 'import { require } from "nowhere";'],
  ])("lists a require it cannot trace: %s", (_title, line) => {
    const { references, computed } = collectOtherReferences(
      parse(line, ...calls),
    );
    assert.deepEqual(references, []);
    assert.deepEqual(computed, [2, 3]);
  });
});
