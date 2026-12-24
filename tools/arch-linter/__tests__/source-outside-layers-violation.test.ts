/** `source-outside-layers`: opt-in, one allow-list of file names per context. */
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  checkSourceOutsideLayers,
  type SourceOutsideLayersInput,
} from "../src/source-outside-layers-violation.js";
import {
  LINTER_CONFIG,
  lintFixture,
  lintReport,
  removeFixtures,
  runLint,
} from "./support/lint-fixture.js";

const RULE = "source-outside-layers";
const ON = "source_outside_layers:\n  enforce: true\n";
const CODE = "export const a = 1;\n";
const LOCK = "packages/billing/src/lock.ts";
/** The specifier is empty: the finding is about the file. */
const HIT = `${RULE} ${LOCK} `;
const ROOT = "/repo/packages/billing";

const check = (
  pathInContext: string,
  more: Partial<SourceOutsideLayersInput> = {},
) =>
  checkSourceOutsideLayers({
    filePath: `${ROOT}/${pathInContext}`,
    contextRoot: ROOT,
    contextName: "billing",
    ...more,
  });

describe("checkSourceOutsideLayers", () => {
  const reported = (paths: string[]) => paths.filter((p) => check(p));

  it("reports a source file directly under src/", () => {
    const files = [
      "src/lock.ts",
      "src/view.tsx",
      "src/node.mts",
      "src/node.cts",
      "src/index.tsx",
      "src/Index.ts",
      "src/cli.mts",
      "src/main.ts",
      "src/lock.test-d.ts",
    ];
    assert.deepEqual(reported(files), files);
  });

  it("does not report an entry point, a subdirectory, a test or declaration file, or another place", () => {
    assert.deepEqual(
      reported([
        "src/index.ts",
        "src/server.ts",
        "src/client.ts",
        "src/cli.ts",
        "src/domain/lock.ts",
        "src/utils/lock.ts",
        "src/env.d.ts",
        "src/env.d.mts",
        "src/env.d.cts",
        "src/lock.test.ts",
        "src/view.spec.tsx",
        "src/node.test.mts",
        "src/node.test.cts",
        "src/data.json",
        "src/Lock.TS",
        "Src/lock.ts",
        "vitest.config.ts",
        "scripts/src/lock.ts",
        "../orders/src/lock.ts",
      ]),
      [],
    );
  });

  it("reads Windows separators on either side", () => {
    const at = (filePath: string, contextRoot: string) =>
      checkSourceOutsideLayers({
        filePath,
        contextRoot,
        contextName: "billing",
      }) !== null;
    const root = "C:\\repo\\packages\\billing";
    assert.ok(at("C:/repo/packages/billing/src/lock.ts", root));
    assert.ok(at(`${root}\\src\\lock.ts`, `${root}\\`));
    assert.ok(!at(`${root}\\src\\domain\\lock.ts`, root));
  });

  it("honours an entry for the context or for all, by exact name", () => {
    const allows = (entry: { package: string; allowed_files?: string[] }) =>
      check("src/lock.ts", { allowlist: [entry] }) === null;
    assert.ok(allows({ package: "billing", allowed_files: ["lock.ts"] }));
    assert.ok(allows({ package: "*", allowed_files: ["lock.ts"] }));
    assert.ok(!allows({ package: "orders", allowed_files: ["lock.ts"] }));
    assert.ok(!allows({ package: "Billing", allowed_files: ["lock.ts"] }));
    assert.ok(!allows({ package: "billing", allowed_files: ["Lock.ts"] }));
    assert.ok(!allows({ package: "billing" }));
    // A string is not a list of names, though it contains this one.
    const scalar = { package: "billing", allowed_files: "old-lock.ts" };
    assert.ok(!allows(scalar as unknown as { package: string }));
  });

  it("leaves out what layout.yaml maps to a layer", () => {
    const mapped = [
      "src",
      "src/",
      "src/lock.ts",
      "/src/lock.ts",
      "src\\lock.ts",
    ];
    for (const dir of mapped) {
      assert.equal(
        check("src/lock.ts", { layerDirs: { domain: [dir] } }),
        null,
        dir,
      );
    }
    for (const dir of ["src/domain", "src/lo"]) {
      assert.ok(check("src/lock.ts", { layerDirs: { domain: [dir] } }), dir);
    }
  });
});

describe("hexagen-lint — source-outside-layers", () => {
  afterEach(removeFixtures);

  it("is off by default, and listed as off", async () => {
    for (const config of [
      "{}\n",
      "source_outside_layers:\n  enforce: false\n",
    ]) {
      const root = await lintFixture({ [LINTER_CONFIG]: config, [LOCK]: CODE });
      const report = await lintReport(root);
      assert.deepEqual([report.code, report.fresh], [0, []]);
      assert.ok(
        report.assumptions.rulesOff.some(
          (r) =>
            r.rule === RULE &&
            r.enabledBy === "source_outside_layers.enforce: true",
        ),
      );
    }
  });

  it("exits 1 when turned on, and 0 once the baseline accepts it", async () => {
    const root = await lintFixture({ [LINTER_CONFIG]: ON, [LOCK]: CODE });
    const report = await lintReport(root);
    assert.deepEqual([report.code, report.fresh], [1, [HIT]]);
    assert.ok(!report.assumptions.rulesOff.some((r) => r.rule === RULE));
    assert.equal((await runLint(root, "--update-baseline")).code, 0);
    const accepted = await lintReport(root);
    assert.deepEqual(
      [accepted.code, accepted.fresh, accepted.baselined],
      [0, [], [HIT]],
    );
  });

  it("honours the allow-list, and lists its entry only while the rule is on", async () => {
    const list =
      "source_outside_layers_allowlist:\n  - { package: billing, allowed_files: [lock.ts, gone.ts] }\n";
    const root = await lintFixture({
      [LINTER_CONFIG]: `${ON}${list}`,
      [LOCK]: CODE,
    });
    const report = await lintReport(root);
    // `gone.ts` matches no file: it is listed, not reported.
    assert.deepEqual([report.code, report.fresh], [0, []]);
    assert.deepEqual(report.assumptions.unknownConfigKeys, []);
    const listed = (entries: typeof report.assumptions.allowListEntries) =>
      entries
        .filter((e) => e.list === "source_outside_layers_allowlist")
        .map((e) => `${e.context} ${e.value}`);
    assert.deepEqual(listed(report.assumptions.allowListEntries), [
      "billing lock.ts",
      "billing gone.ts",
    ]);
    assert.match(
      (await runLint(root)).stdout,
      /, source files outside the layers/,
    );
    await fs.writeFile(path.join(root, LINTER_CONFIG), list, "utf8");
    const off = await lintReport(root);
    assert.deepEqual(listed(off.assumptions.allowListEntries), []);
  });

  it("applies an allow-list to its own context only", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: `${ON}source_outside_layers_allowlist:\n  - { package: billing, allowed_files: [lock.ts] }\n`,
      [LOCK]: CODE,
      "packages/orders/src/lock.ts": CODE,
    });
    const report = await lintReport(root);
    assert.deepEqual(report.fresh, [`${RULE} packages/orders/src/lock.ts `]);
  });

  it("exits 2 on a malformed allow-list", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: `${ON}source_outside_layers_allowlist:\n  - { package: billing, allowed_files: lock.ts }\n`,
      [LOCK]: CODE,
    });
    const result = await runLint(root);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /source_outside_layers_allowlist\.0\./);
  });

  it("leaves out test files and a file layout.yaml maps to a layer", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: ON,
      "packages/billing/src/lock.test.ts": CODE,
      "packages/billing/src/view.spec.tsx": CODE,
      "packages/orders/src/order.ts": CODE,
      ".architecture/layout.yaml":
        "contexts:\n  orders:\n    root: packages/orders\n    layers:\n      domain: [src]\n",
    });
    const report = await lintReport(root);
    assert.deepEqual([report.code, report.fresh], [0, []]);
  });

  it("follows a context root nested in a group, and one that is a link", async () => {
    const root = await lintFixture({
      [LINTER_CONFIG]: ON,
      "packages/group/billing-impl/src/lock.ts": CODE,
      "vendor/orders/src/lock.ts": CODE,
      ".architecture/layout.yaml":
        "contexts:\n  billing:\n    root: packages/group/billing-impl\n",
    });
    await fs.rm(path.join(root, "packages/orders"), { recursive: true });
    await fs.symlink(
      path.join(root, "vendor/orders"),
      path.join(root, "packages/orders"),
      "junction",
    );
    const report = await lintReport(root);
    assert.deepEqual(
      [report.code, report.fresh],
      [
        1,
        [
          `${RULE} packages/group/billing-impl/src/lock.ts `,
          `${RULE} packages/orders/src/lock.ts `,
        ],
      ],
    );
  });
});
