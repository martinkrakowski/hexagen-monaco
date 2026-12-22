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

  it("tells a project function called require from the module loader", () => {
    const own = collectOtherReferences(
      parse(
        "function require(condition: unknown) { return condition; }",
        'export const a = require("./b");',
        "export const c = require(1 < 2);",
      ),
    );
    assert.deepEqual(own, { references: [], computed: [] });
    const created = collectOtherReferences(
      parse(
        'import { createRequire } from "node:module";',
        "const require = createRequire(import.meta.url);",
        'export const a = require("./b");',
      ),
    );
    assert.deepEqual(
      created.references.map((r) => r.form),
      ["require"],
    );
  });
});
