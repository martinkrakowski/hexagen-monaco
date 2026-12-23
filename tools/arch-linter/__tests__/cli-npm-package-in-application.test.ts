/**
 * `npm-package-in-application`: opt-in, one allow-list per context. That every
 * import form is caught is pinned by its rows in `planted-violations.ts`.
 */
import { afterEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  LINTER_CONFIG,
  lintFixture,
  lintReport,
  removeFixtures,
  runLint,
} from "./support/lint-fixture.js";

const RULE = "npm-package-in-application";
const ON = "application_packages:\n  enforce: true\n";
const SERVICE = "packages/billing/src/application/service.ts";
const HIT = `${RULE} ${SERVICE} zod`;
const importing = (specifier: string) =>
  `import * as used from "${specifier}";\nexport const a = used;\n`;

describe("hexagen-lint — npm-package-in-application", () => {
  afterEach(removeFixtures);

  it("is off by default, listed as off, and says nothing about a package", async () => {
    const root = await lintFixture({ [SERVICE]: importing("zod") });
    const report = await lintReport(root);
    assert.equal(report.code, 0);
    assert.deepEqual(report.fresh, []);
    assert.ok(
      report.assumptions.rulesOff.some(
        (r) =>
          r.rule === RULE &&
          r.enabledBy === "application_packages.enforce: true",
      ),
    );
    const human = await runLint(root);
    assert.match(human.stdout, /npm packages in domain\), subpath/);
  });

  it("exits 1 when turned on, and is no longer listed as off", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: ON,
      [SERVICE]: importing("zod"),
    });
    const report = await lintReport(root);
    assert.equal(report.code, 1);
    assert.deepEqual(report.fresh, [HIT]);
    assert.ok(!report.assumptions.rulesOff.some((r) => r.rule === RULE));
    assert.deepEqual(report.assumptions.unknownConfigKeys, []);
  });

  it("stays off without enforce, and with enforce: false", async () => {
    for (const value of ["{}", "{ enforce: false }"]) {
      const root = await lintFixture({
        [LINTER_CONFIG]: `application_packages: ${value}\n`,
        [SERVICE]: importing("zod"),
      });
      assert.equal((await lintReport(root)).code, 0);
    }
  });

  it("names a package whose resolved file is TypeScript source in node_modules", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: ON,
      "node_modules/zod/package.json":
        '{ "name": "zod", "version": "0.0.0", "exports": "./index.ts" }\n',
      "node_modules/zod/index.ts": "export const z = 1;\n",
      [SERVICE]: importing("zod"),
    });
    const report = await lintReport(root);
    assert.deepEqual([report.code, report.fresh], [1, [HIT]]);
  });

  it("honours an entry for the context and not one for another context", async () => {
    const allow = (context: string) =>
      `${ON}application_package_allowlist:\n  - package: ${context}\n    allowed_packages: [zod]\n`;
    const granted = await lintFixture({
      [LINTER_CONFIG]: allow("billing"),
      [SERVICE]: importing("zod/v4"),
    });
    const report = await lintReport(granted);
    assert.deepEqual([report.code, report.fresh], [0, []]);
    assert.ok(
      report.assumptions.allowListEntries.some(
        (e) => e.list === "application_package_allowlist" && e.value === "zod",
      ),
    );
    assert.match(
      (await runLint(granted)).stdout,
      /npm packages in domain and application\), subpath/,
    );

    const other = await lintFixture({
      [LINTER_CONFIG]: allow("orders"),
      [SERVICE]: importing("zod"),
    });
    assert.deepEqual((await lintReport(other)).fresh, [HIT]);
  });

  it("does not take the domain's allow-list, nor lend its own to the domain", async () => {
    const domain = "packages/billing/src/domain/model.ts";
    const root = await lintFixture({
      [LINTER_CONFIG]: `${ON}domain_package_allowlist:
  - { package: billing, allowed_packages: [zod] }
application_package_allowlist:
  - { package: billing, allowed_packages: [js-yaml] }
`,
      [SERVICE]: `${importing("zod")}export * from "js-yaml";\n`,
      [domain]: importing("js-yaml"),
    });
    assert.deepEqual((await lintReport(root)).fresh.sort(), [
      HIT,
      `npm-package-in-domain ${domain} js-yaml`,
    ]);
  });

  it("is silent outside the layer, in a test, and for what is not a package", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: ON,
      "packages/billing/src/infrastructure/db.ts": importing("zod"),
      "packages/billing/src/application/service.test.ts": importing("vitest"),
      "packages/billing/src/application/money.ts": "export const m = 1;\n",
      [SERVICE]:
        'import { m } from "./money";\nimport { m as alias } from "@/application/money";\nimport { ok } from "@acme/shared";\nexport const a = [m, alias, ok];\n',
    });
    const report = await lintReport(root);
    assert.deepEqual([report.code, report.fresh], [0, []]);
  });

  it("still names a package that tsconfig paths map to a declaration file", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: ON,
      "packages/billing/src/types/zod.d.ts": "export declare const z: 1;\n",
      [SERVICE]: importing("@/types/zod"),
    });
    assert.deepEqual((await lintReport(root)).fresh, [
      `${RULE} ${SERVICE} @/types/zod`,
    ]);
  });

  it("is accepted by the baseline, which leaves the exit code at 0", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: ON,
      [SERVICE]: importing("zod"),
    });
    assert.equal((await runLint(root, "--update-baseline")).code, 0);
    const report = await lintReport(root);
    assert.deepEqual(
      [report.code, report.fresh, report.baselined],
      [0, [], [HIT]],
    );
  });

  it("warns on another import form until import_forms.enforce is on", async () => {
    const files = { [SERVICE]: 'export * from "zod";\n' };
    const off = await lintFixture({ ...files, [LINTER_CONFIG]: ON });
    const warned = await runLint(off);
    assert.equal(warned.code, 0);
    assert.match(warned.stderr, /Not enforced .*\n.*\n\s+npm package 'zod'/);
    const both = await lintFixture({
      ...files,
      [LINTER_CONFIG]: `${ON}import_forms:\n  enforce: true\n`,
    });
    assert.deepEqual((await lintReport(both)).fresh, [HIT]);
  });

  it("adds no key to the JSON line", async () => {
    const root = await lintFixture({ [LINTER_CONFIG]: ON });
    assert.deepEqual((await lintReport(root)).keys, [
      "schemaVersion",
      "fresh",
      "baselined",
      "stale",
      "expired",
      "introduced",
      "baselineGrowth",
      "filesScanned",
      "assumptions",
      "rulesLoosened",
      "importForms",
    ]);
  });
});
