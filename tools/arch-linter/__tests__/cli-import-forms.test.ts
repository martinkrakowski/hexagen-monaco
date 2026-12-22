/**
 * The import rules on references that are not import declarations: the same
 * finding an import declaration gives, reported by default and a violation with
 * `import_forms.enforce: true`. Runs `dist/cli.js`.
 */
import { afterEach, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "dist", "cli.js");
const ENFORCE = "import_forms:\n  enforce: true\n";
const CONFIG = ".architecture/invariants/linter-config.yaml";
const DOMAIN = "packages/billing/src/domain/planted.ts";

const FILES: Record<string, string> = {
  ".architecture/manifest.yaml": `system: acme-app
scope: acme
architecture: modular-monolith
bounded_contexts:
  - { name: billing, type: core, description: Billing }
  - { name: orders, type: core, description: Orders }
  - { name: shared, type: shared-kernel, description: Shared }
`,
  ".architecture/invariants/layer-rules.yaml": `layers:
  domain:
    access_rule: internal-only
    allowed_imports: ["@acme/shared"]
  application:
    access_rule: ports-only
    allowed_imports: ["domain", "@acme/shared"]
`,
  [CONFIG]: 'global_whitelist: ["@acme/shared"]\n',
  "tsconfig.base.json": `{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "strict": true, "baseUrl": ".", "paths": { "@acme/*": ["packages/*/src/index.ts"] } } }\n`,
  "package.json": `{ "name": "fixture-root", "private": true, "workspaces": ["packages/*"] }\n`,
  "packages/billing/src/index.ts": "export const billing = 1;\n",
  "packages/billing/src/domain/money.ts": "export type Money = number;\n",
  "packages/billing/src/application/service.ts": "export const run = 1;\n",
  "packages/billing/src/infrastructure/db.ts": "export const db = 1;\n",
  "packages/orders/src/index.ts": "export const order = 1;\n",
  "packages/shared/src/index.ts": "export const ok = 1;\n",
};

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runLinter(root: string, ...args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [CLI, "--root", root, ...args],
      { cwd: root, timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({
          code: typeof error?.code === "number" ? error.code : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

const show = (r: RunResult) =>
  `exit=${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;

interface Finding {
  rule: string;
  file: string;
  specifier: string;
  form: string;
}
interface Line {
  fresh: Finding[];
  importForms: { enforced: boolean; findings: Finding[] };
  assumptions: { computedImports: { file: string; line: number }[] };
}
const lineOf = (r: RunResult) => JSON.parse(r.stdout) as Line;

const roots: string[] = [];

async function fixture(overrides: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "hexagen-lint-forms-"),
  );
  roots.push(root);
  for (const [rel, contents] of Object.entries({ ...FILES, ...overrides })) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, "utf8");
  }
  return root;
}

/** One file per row; written as an import declaration, each breaks `rule`. */
const PLANTED: { rule: string; file: string; specifier: string }[] = [
  {
    rule: "cross-layer-relative-import",
    file: "packages/billing/src/domain/layer.ts",
    specifier: "../application/service",
  },
  {
    rule: "cross-layer-relative-import",
    file: "packages/billing/src/application/layer.ts",
    specifier: "../infrastructure/db",
  },
  {
    rule: "cross-package-import",
    file: "packages/billing/src/domain/context.ts",
    specifier: "@acme/orders",
  },
  {
    rule: "node-builtin-in-layer",
    file: "packages/billing/src/domain/builtin.ts",
    specifier: "node:fs",
  },
  {
    rule: "npm-package-in-domain",
    file: "packages/billing/src/domain/npm.ts",
    specifier: "left-pad",
  },
];

/** `rule|file|specifier` of every finding, with each row written by `write`. */
async function plant(write: (specifier: string) => string): Promise<string[]> {
  const files = PLANTED.map((row) => [row.file, write(row.specifier)]);
  const root = await fixture({
    ...(Object.fromEntries(files) as Record<string, string>),
    [CONFIG]: ENFORCE,
  });
  const r = await runLinter(root, "--json");
  assert.equal(r.code, 1, show(r));
  return [
    ...new Set(
      lineOf(r).fresh.map((f) => `${f.rule}|${f.file}|${f.specifier}`),
    ),
  ].sort();
}

const FORMS: Record<string, (specifier: string) => string> = {
  "re-export": (s) => `export * from "${s}";\n`,
  "dynamic import": (s) => `export const load = () => import("${s}");\n`,
  require: (s) =>
    `declare const require: (id: string) => unknown;\nexport const loaded = require("${s}");\n`,
  "import type": (s) => `export type T = typeof import("${s}");\n`,
};

describe("hexagen-lint — import forms", () => {
  beforeAll(async () => {
    await fs.stat(CLI);
  });
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })),
    );
  });

  it("every row is a violation when written as an import declaration", async () => {
    const found = await plant((specifier) => `import "${specifier}";\n`);
    for (const { rule, file, specifier } of PLANTED) {
      assert.ok(found.includes(`${rule}|${file}|${specifier}`), rule);
    }
  });

  it.each(Object.entries(FORMS))(
    "%s: gives the findings an import declaration gives",
    async (_form, write) => {
      assert.deepEqual(
        await plant(write),
        await plant((specifier) => `import "${specifier}";\n`),
      );
    },
  );

  it("reports without failing until the project opts in", async () => {
    const root = await fixture({
      [DOMAIN]: FORMS["re-export"]!("../application/service"),
    });
    const r = await runLinter(root, "--json");
    assert.equal(r.code, 0, show(r));
    const { fresh, importForms } = lineOf(r);
    assert.deepEqual(fresh, []);
    assert.equal(importForms.enforced, false);
    assert.deepEqual(
      importForms.findings.map((f) => `${f.form} ${f.specifier}`),
      ["re-export ../application/service"],
    );
    assert.match(r.stderr, /Not enforced \(import_forms\.enforce is off\)/);
  });

  it("allows what an import may do: a permitted package, the same layer, a test file", async () => {
    const root = await fixture({
      [CONFIG]: `${ENFORCE}test_double_rules:\n  allowed_cross_package_imports: true\n`,
      [DOMAIN]:
        'export * from "@acme/shared";\nexport type { Money } from "./money";\nexport const load = () => import("@acme/shared");\n',
      "packages/billing/__tests__/domain/a.test.ts":
        'export * from "@acme/orders";\n',
    });
    const r = await runLinter(root, "--json");
    assert.equal(r.code, 0, show(r));
    assert.deepEqual(lineOf(r).importForms.findings, []);
  });

  it("can be adopted through the baseline", async () => {
    const root = await fixture({
      [CONFIG]: ENFORCE,
      [DOMAIN]: FORMS["dynamic import"]!("node:fs"),
    });
    const write = await runLinter(root, "--update-baseline");
    assert.equal(write.code, 0, show(write));
    const r = await runLinter(root);
    assert.equal(r.code, 0, show(r));
  });

  it("does not repeat a finding the import declaration already gives", async () => {
    const root = await fixture({
      [CONFIG]: ENFORCE,
      [DOMAIN]:
        'import { run } from "../application/service";\nexport { run as again } from "../application/service";\nexport const a = run;\n',
    });
    const r = await runLinter(root, "--json");
    assert.equal(r.code, 1, show(r));
    assert.equal(lineOf(r).fresh.length, 1, show(r));
  });

  it("names a computed import path in the domain as not checked", async () => {
    const root = await fixture({
      [DOMAIN]: "export const load = (name: string) => import(name);\n",
    });
    const r = await runLinter(root, "--json");
    assert.equal(r.code, 0, show(r));
    assert.deepEqual(lineOf(r).assumptions.computedImports, [
      { file: DOMAIN, line: 1 },
    ]);
    const strict = await runLinter(root, "--strict-assumptions");
    assert.equal(strict.code, 1, show(strict));
  });
});
