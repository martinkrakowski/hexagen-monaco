/**
 * `dom-global-in-domain`: what is a use of a browser global, and what only looks
 * like one. Every case runs with and without the DOM in the project's `lib`:
 * the rule must not depend on the checker knowing the global.
 */
import { afterEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import { Project } from "ts-morph";
import { checkDomGlobals, DOM_GLOBALS } from "../src/dom-global-violation.js";
import {
  LINTER_CONFIG,
  lintFixture,
  lintReport,
  removeFixtures,
  runLint,
} from "./support/lint-fixture.js";

const LIBS = {
  "with the DOM": ["lib.es2022.d.ts", "lib.dom.d.ts"],
  "without the DOM": ["lib.es2022.d.ts"],
};

function check(text: string, lib: string[], fileName = "/src/domain/a.tsx") {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { lib, jsx: 1 },
  });
  return checkDomGlobals(project.createSourceFile(fileName, text));
}

const HITS: Record<string, [text: string, names: string[]]> = {
  "a call on the global": [
    "export const a = () => document.title;",
    ["document"],
  ],
  "typeof as a value": [
    `export const a = typeof window === "undefined";`,
    ["window"],
  ],
  "a property of globalThis": [
    "export const a = globalThis.document;",
    ["document"],
  ],
  "globalThis through a cast": [
    "export const a = (globalThis as any)?.navigator;",
    ["navigator"],
  ],
  "globalThis by a literal key": [
    `export const a = globalThis["localStorage"];`,
    ["localStorage"],
  ],
  "destructuring globalThis": [
    "export const { document: d, name } = globalThis as any;",
    ["document"],
  ],
  "only the head of a chain": [
    "export const a = window.location.href;",
    ["window"],
  ],
  "destructuring globalThis in a parameter default": [
    "export const f = ({ document: d } = globalThis as any) => d;",
    ["document"],
  ],
  "destructuring globalThis in a binding default": [
    "export const f = ({ a: { navigator: n } = globalThis }: any) => n;",
    ["navigator"],
  ],
  "destructuring globalThis in an assignment": [
    "export let d: unknown;\n({ document: d } = globalThis as any);",
    ["document"],
  ],
  "a shorthand destructuring assignment to a local": [
    "export let location: unknown;\n({ location } = globalThis as any);",
    ["location"],
  ],
  "a shorthand property": ["export const a = { location };", ["location"]],
  "a default value": [
    "export const a = (s = sessionStorage) => s;",
    ["sessionStorage"],
  ],
  "a constructor": [
    "export const a = new XMLHttpRequest();",
    ["XMLHttpRequest"],
  ],
  "a base class": ["export class A extends window.Foo {}", ["window"]],
  "a JSX expression": [
    "export const a = <p>{location.href}</p>;",
    ["location"],
  ],
  "an assignment": [`location.href = "/";\nexport {};`, ["location"]],
  "a name spelled with an escape": [
    "export const a = \\u0077indow;",
    ["window"],
  ],
  "a default export": ["export default indexedDB;", ["indexedDB"]],
  "a name bound in another scope": [
    "export const f = (window: number) => window;\nexport const g = () => window;",
    ["window"],
  ],
  "a declared global": [
    "declare const window: { a: 1 };\nexport const a = window.a;",
    ["window"],
  ],
  "a global declared in declare global": [
    "declare global { var document: { a: 1 }; }\nexport const a = document.a;",
    ["document"],
  ],
  "two globals, one twice": [
    "export const a = [document, window, document];",
    ["document", "window"],
  ],
};

const NON_HITS: Record<string, string> = {
  "a comment and JSDoc":
    "// window.document\n/** {@link document} @param window x */\nexport const a = 1;",
  "a string and a template": "export const a = ['window', `document ${1}`];",
  "a variable": "const document = { a: 1 };\nexport const a = document.a;",
  "a variable of a script file":
    "const location = { a: 1 };\nconst a = location.a;",
  "a variable used before its declaration":
    "export const f = () => location;\nconst location = 1;",
  "a parameter": "export const f = (location: string) => location.length;",
  "a destructured parameter":
    "export const f = ({ window }: { window: number }) => window;",
  "destructuring a local in a parameter default and an assignment":
    "const o = { document: 1 };\nexport let d = 0;\n({ document: d } = o);\nexport const f = ({ document: x } = o) => x;",
  "a renamed destructured property":
    "export const f = ({ window: w }: { window: number }) => w;",
  "a catch variable":
    "export const f = () => { try { return 1; } catch (location) { return location; } };",
  "a shorthand of a local":
    "export const f = (location: string) => ({ location });",
  "a function and a class":
    "function navigator() {}\nclass XMLHttpRequest {}\nexport const a = [navigator, XMLHttpRequest];",
  "an import that does not resolve": `import { document } from "./missing";\nexport const a = document;`,
  "a renamed import": `import { window as w } from "./missing";\nexport const a = w;`,
  "a default and a namespace import": `import location, * as window from "./missing";\nexport const a = [location, window];`,
  "a property": "export const f = (x: any) => x.location.document;",
  "a property key": "export const a = { location: 1, window() {} };",
  "a class member":
    "export class A { location = 1; f() { return this.location; } }",
  "an enum member": "export enum E { window }\nexport const a = E.window;",
  "a type reference":
    "export type A = { location: string };\nexport type B = window.C | document;",
  "typeof in a type":
    "export type A = typeof window;\nexport const f = (x: typeof document) => x;",
  "an interface base": "export interface A extends window.B {}",
  "an interface base on globalThis":
    "export interface A extends globalThis.document {}",
  "an implemented type on globalThis":
    "export class A implements globalThis.document {}",
  "an implemented type": "export class A implements window.B {}",
  "a property of a bound globalThis":
    "export const f = (globalThis: any) => globalThis.document;",
  "a label": "location: for (;;) { break location; }\nexport {};",
  "an element and an attribute": "export const a = <location window={1} />;",
  "a name that contains one":
    "declare const windowSize: number;\nexport const a = windowSize;",
};

describe.each(Object.entries(LIBS))("checkDomGlobals %s", (_title, lib) => {
  it.each(Object.entries(HITS))("reports %s", (_name, [text, names]) => {
    assert.deepEqual(
      check(text, lib).map((v) => v.specifier),
      names,
    );
  });

  it.each(Object.entries(NON_HITS))("does not report %s", (_name, text) => {
    assert.deepEqual(check(text, lib), []);
  });
});

describe("checkDomGlobals", () => {
  it("reports each listed global", () => {
    for (const name of DOM_GLOBALS) {
      const [found] = check(`export const a = ${name};`, LIBS["with the DOM"]);
      assert.equal(found?.specifier, name);
    }
  });

  it("names every line once, in one finding", () => {
    const found = check(
      "export const a = window;\n\nexport const b = [window, window];",
      LIBS["with the DOM"],
    );
    assert.equal(found.length, 1);
    assert.match(found[0]!.detail, /^Browser global 'window' .*\(line 1, 3\)/);
  });
});

describe("hexagen-lint — dom-global-in-domain", () => {
  afterEach(removeFixtures);

  const RULE = "dom-global-in-domain";
  const ON = "domain_globals:\n  enforce: true\n";
  const MODEL = "packages/billing/src/domain/model.ts";
  const USE = "export const title = () => document.title;\n";
  const HIT = `${RULE} ${MODEL} document`;

  it("is off by default, and listed as off", async () => {
    for (const config of ["{}\n", "domain_globals:\n  enforce: false\n"]) {
      const root = await lintFixture({ [LINTER_CONFIG]: config, [MODEL]: USE });
      const report = await lintReport(root);
      assert.deepEqual([report.code, report.fresh], [0, []]);
      assert.ok(
        report.assumptions.rulesOff.some(
          (r) =>
            r.rule === RULE && r.enabledBy === "domain_globals.enforce: true",
        ),
      );
    }
  });

  it("exits 1 when turned on, and 0 once the baseline accepts it", async () => {
    const root = await lintFixture({ [LINTER_CONFIG]: ON, [MODEL]: USE });
    const report = await lintReport(root);
    assert.deepEqual([report.code, report.fresh], [1, [HIT]]);
    assert.ok(!report.assumptions.rulesOff.some((r) => r.rule === RULE));
    assert.deepEqual(report.assumptions.unknownConfigKeys, []);
    assert.equal((await runLint(root, "--update-baseline")).code, 0);
    const accepted = await lintReport(root);
    assert.deepEqual(
      [accepted.code, accepted.fresh, accepted.baselined],
      [0, [], [HIT]],
    );
  });

  it("is silent outside the domain and in a test beside the code", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: ON,
      "packages/billing/src/application/service.ts": USE,
      "packages/billing/src/infrastructure/page.ts": USE,
      "packages/billing/src/domain/model.test.ts": USE,
    });
    const result = await runLint(root);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /, browser globals in domain/);
  });
});
