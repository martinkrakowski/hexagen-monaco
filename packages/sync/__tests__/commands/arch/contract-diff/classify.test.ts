import { describe, expect, it } from "vitest";
import {
  fileChanges,
  manifestChanges,
  type ChangedFile,
  type ContractChange,
  type OwningPackage,
} from "../../../../src/commands/arch/contract-diff/classify.js";
import type { Manifest } from "../../../../src/types/manifest.js";

const PKG = JSON.stringify({ name: "@acme/billing", main: "dist/index.js" });
const ROOT = JSON.stringify({ name: "acme", private: true });

function classify(
  path: string,
  before: string | null,
  after: string | null,
  packages: { billing?: string; root?: string } = {},
): ContractChange[] {
  const billing = packages.billing ?? PKG;
  const root = packages.root ?? ROOT;
  const file: ChangedFile = { path, before, after };
  return fileChanges({
    files: [file],
    ownerOf: (p): OwningPackage =>
      p.startsWith("packages/billing/")
        ? { dir: "packages/billing", before: billing, after: billing }
        : { dir: "", before: root, after: root },
    portDirs: [
      { dir: "packages/billing/src/app/ports/in", direction: "in" },
      { dir: "packages/billing/src/app/ports/out", direction: "out" },
    ],
  });
}
const areas = (changes: ContractChange[]): string[] =>
  changes.map((c) => c.area);

const SRC = "packages/billing/src/service.ts";
const FN = (body: string, returns = ": number"): string =>
  `export function total(xs: number[])${returns} { ${body} }\n`;

describe("fileChanges: implementation only", () => {
  it.each([
    ["a function body", SRC, FN("return 1;"), FN("return xs.length;")],
    [
      "a private method body and a comment",
      SRC,
      "export class A { private x(): number { return 1; } }",
      "/** A. */\nexport class A { private x(): number { return 2; } }",
    ],
    ["a new file nothing exports yet", SRC, null, FN("return 1;")],
    [
      "a removed file that exported nothing",
      SRC,
      "const a = 1;\nexport {};",
      null,
    ],
    [
      "a comment in a port",
      "packages/billing/src/app/ports/in/pay.ts",
      "export interface P { pay(): void }",
      "/** Pays. */\nexport interface P { pay(): void }",
    ],
    [
      "a test",
      "packages/billing/src/__tests__/a.test.ts",
      FN("return 1;"),
      null,
    ],
    ["documentation", ".architecture/decisions/ADR-0001.md", "a", "b"],
    ["an application", "apps/web/page.tsx", "export const a = f();", null],
    ["a workflow", ".github/workflows/ci.yml", "a", "b"],
    ["a file whose mode changed", "packages/billing/run.sh", "a", "a"],
  ])("%s", (_name, path, before, after) => {
    expect(classify(path, before, after)).toEqual([]);
  });
});

describe("fileChanges: a contract", () => {
  it.each([
    ["an in-port", "packages/billing/src/app/ports/in/pay.ts", "in-port"],
    ["an out-port", "packages/billing/src/app/ports/out/db.ts", "out-port"],
    ["the manifest", ".architecture/manifest.yaml", "manifest"],
    ["a context file", ".architecture/contexts/a/context.yaml", "manifest"],
    [
      "a rule file",
      ".architecture/invariants/linter-config.yaml",
      "architecture-rules",
    ],
    ["the scan layout", ".architecture/layout.yaml", "architecture-rules"],
    ["a lint configuration", "eslint.config.js", "architecture-rules"],
    ["the baseline", ".architecture/arch-lint-baseline.json", "baseline"],
  ])("%s", (_name, path, area) => {
    const [before, after] = [
      "export interface P { a(): void }",
      "export interface P { b(): void }",
    ];
    expect(areas(classify(path, before, after))).toEqual([area]);
    expect(areas(classify(path, null, after))).toEqual([area]);
    expect(areas(classify(path, before, null))).toEqual([area]);
  });

  it.each([
    ["a parameter type", FN("return 1;").replace("number[]", "string[]")],
    ["a removed export", "export {};"],
    ["a removed file", null],
  ])("public exports: %s", (_name, after) => {
    expect(areas(classify(SRC, FN("return 1;"), after))).toEqual([
      "public-exports",
    ]);
  });

  it("public exports: a new barrel, a global, or any new file behind an `exports` wildcard", () => {
    const text = "export const a: number = 1;";
    const index = "packages/billing/src/sub/index.ts";
    const main = { billing: JSON.stringify({ main: "dist/main.js" }) };
    expect(areas(classify(index, null, text, main))).toEqual([
      "public-exports",
    ]);
    const ambient = `${text}\ndeclare global { interface Window { a: 1 } }`;
    expect(areas(classify(SRC, null, ambient))).toEqual(["public-exports"]);
    expect(classify(SRC, null, text)).toEqual([]);
    const billing = JSON.stringify({ exports: { "./*": "./dist/*.js" } });
    expect(areas(classify(SRC, null, text, { billing }))).toEqual([
      "public-exports",
    ]);
  });

  it.each([
    ["types", { types: "./types.d.ts" }, "types.d.ts"],
    ["typings, without an extension", { typings: "types" }, "types.d.ts"],
    ["types that name index.d.ts", { types: "./index.d.ts" }, "index.d.ts"],
    ["nothing, so index.d.ts", {}, "index.d.ts"],
    ["main, built from this source", { main: "dist/api.js" }, "src/api.ts"],
    ["module", { module: "./dist/api.mjs" }, "src/api.ts"],
    [
      "a nested exports condition",
      { exports: { "./a": { import: { types: "./dist/api.d.ts" } } } },
      "src/api.ts",
    ],
    ["a field unknown here", { "x-entry": "./src/api.ts" }, "src/api.ts"],
  ])("a new file package.json names by %s, on either side", (_n, pkg, file) => {
    const text = "export declare const a: number;";
    const path = `packages/billing/${file}`;
    const [bare, named] = [{ name: "b" }, { name: "b", ...pkg }];
    for (const [before, after] of [
      [named, named],
      [named, bare],
      [bare, named],
    ]) {
      const set = {
        files: [{ path, before: null, after: text }],
        ownerOf: (): OwningPackage => ({
          dir: "packages/billing",
          before: JSON.stringify(before),
          after: JSON.stringify(after),
        }),
        portDirs: [],
      };
      expect(areas(fileChanges(set))).toEqual(["public-exports"]);
    }
  });

  it("a declaration file: a new one always, a changed one unless only a comment did", () => {
    const path = "packages/billing/src/extra.d.ts";
    const [a, b] = ["interface A { a: 1 }", "interface A { a: 2 }"];
    expect(areas(classify(path, null, a))).toEqual(["public-exports"]);
    expect(areas(classify(path, null, `export ${a}`))).toEqual([
      "public-exports",
    ]);
    expect(areas(classify(path, a, b))).toEqual(["public-exports"]);
    expect(classify(path, a, `/** A. */\n${a}`)).toEqual([]);
    const reference = `/// <reference types="node" />\n${a}`;
    expect(areas(classify(path, a, reference))).toEqual(["public-exports"]);
  });

  it("a new source without imports or exports: its declarations are global", () => {
    expect(areas(classify(SRC, null, "interface A { a: 1 }"))).toEqual([
      "public-exports",
    ]);
  });

  describe("package.json", () => {
    const path = "packages/billing/package.json";
    const pkg = (extra: object): string =>
      JSON.stringify({ name: "@acme/billing", version: "1.0.0", ...extra });

    it("fields known to be private do not count", () => {
      const after = pkg({
        version: "1.0.1",
        description: "Bills.",
        scripts: { build: "tsc", test: "vitest" },
      });
      expect(classify(path, pkg({}), after)).toEqual([]);
    });

    it.each([
      ["exports", { exports: "./x.js" }],
      ["sideEffects", { sideEffects: false }],
      ["optionalDependencies", { optionalDependencies: { a: "1" } }],
      ["peerDependenciesMeta", { peerDependenciesMeta: { a: {} } }],
      ["a-field-unknown-here", { "a-field-unknown-here": 1 }],
      ["scripts.preinstall", { scripts: { preinstall: "x" } }],
      ["scripts.install", { scripts: { install: "x" } }],
      ["scripts.postinstall", { scripts: { postinstall: "x", build: "y" } }],
      ["scripts.prepare", { scripts: { prepare: "x" } }],
      ["scripts", { scripts: "not an object" }],
    ])("%s counts, added or removed", (field, extra) => {
      const found = {
        area: "public-exports",
        file: path,
        detail: `changed: ${field}`,
      };
      expect(classify(path, pkg({}), pkg(extra))).toEqual([found]);
      expect(classify(path, pkg(extra), pkg({}))).toEqual([found]);
    });
  });
});

describe("fileChanges: when it cannot tell, it is a contract", () => {
  it("a type inferred from a body that changed", () => {
    const [change] = classify(
      SRC,
      FN("return 1;", ""),
      FN('return "one";', ""),
    );
    expect(change?.area).toBe("public-exports");
  });

  it.each([
    ["JavaScript in a package", "packages/billing/src/a.js"],
    ["data in a package", "packages/billing/src/a.json"],
    ["compiler settings", "tsconfig.base.json"],
    ["the lockfile", "yarn.lock"],
    ["an unreadable package.json", "packages/billing/package.json"],
  ])("%s", (_name, path) => {
    expect(areas(classify(path, "a", "b"))).toEqual(["unknown"]);
  });

  it("two binaries that decode to the same text", () => {
    const path = "packages/billing/src/a.bin";
    expect(areas(classify(path, "\uFFFD", "\uFFFD"))).toEqual(["unknown"]);
  });

  it("a root file the root package publishes, and only that one", () => {
    const root = JSON.stringify({ name: "acme", bin: "./cli.js" });
    expect(areas(classify("cli.js", "a", "b", { root }))).toEqual(["unknown"]);
    expect(classify("scripts/x.js", "a", "b", { root })).toEqual([]);
    const unreadable = { root: "{" };
    expect(areas(classify("cli.js", "a", "b", unreadable))).toEqual([
      "unknown",
    ]);
  });

  it("the sources of a project that is one package", () => {
    const root = JSON.stringify({ name: "acme", main: "dist/index.js" });
    const path = "src/service.ts";
    expect(classify(path, FN("return 1;"), FN("return 2;"), { root })).toEqual(
      [],
    );
    expect(areas(classify(path, FN("return 1;"), null, { root }))).toEqual([
      "public-exports",
    ]);
  });
});

describe("manifestChanges", () => {
  const manifest = (ports: object, extra: object = {}): Manifest =>
    ({
      bounded_contexts: [
        {
          name: "billing",
          type: "core",
          layers: { application: { ports } },
          ...extra,
        },
      ],
    }) as unknown as Manifest;

  it("names ports added, removed and changed, and the context's own fields", () => {
    const before = manifest({
      in: ["Pay", { name: "Refund", owner: "a" }],
      out: ["Ledger"],
    });
    const after = manifest(
      { in: [{ name: "Refund", owner: "b" }, "Charge"], out: ["Ledger"] },
      { depends_on: ["shared"] },
    );
    expect(
      manifestChanges(before, after).map((c) => [c.area, c.detail]),
    ).toEqual([
      ["manifest", "context billing changed"],
      ["in-port", "in-port billing/Pay removed in the manifest"],
      ["in-port", "in-port billing/Refund changed in the manifest"],
      ["in-port", "in-port billing/Charge added in the manifest"],
    ]);
    expect(manifestChanges(before, before)).toEqual([]);
  });
});
