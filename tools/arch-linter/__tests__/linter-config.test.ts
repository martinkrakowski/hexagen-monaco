/**
 * Loading `linter-config.yaml`: the size bound and the shape of the opt-in
 * rules' keys. Every refusal here is the linter's existing config error.
 */
import { afterEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  MAX_LINTER_CONFIG_BYTES,
  parseLinterConfig,
} from "../src/linter-config.js";
import {
  LINTER_CONFIG,
  lintFixture,
  removeFixtures,
  runLint,
} from "./support/lint-fixture.js";

/** YAML text → the field the error must name. */
const REFUSED: Record<string, string> = {
  "source_outside_layers: on": "source_outside_layers",
  "source_outside_layers: { enforce: 1 }": "source_outside_layers.enforce",
  "source_outside_layers: { enforce: true, files: [] }":
    "source_outside_layers",
  "source_outside_layers_allowlist: { a: [x.ts] }":
    "source_outside_layers_allowlist",
  "source_outside_layers_allowlist: [{ allowed_files: [x.ts] }]":
    "source_outside_layers_allowlist.0.package",
  "source_outside_layers_allowlist: [{ package: a, allowed_files: x.ts }]":
    "source_outside_layers_allowlist.0.allowed_files",
  "source_outside_layers_allowlist: [{ package: a, allowed_packages: [x] }]":
    "source_outside_layers_allowlist.0",
  "source_outside_layers_allowlist: [{ package: a, allowed_files: [utils/x.ts] }]":
    "source_outside_layers_allowlist.0.allowed_files.0",
  "source_outside_layers_allowlist: [{ package: a, allowed_files: [x] }]":
    "source_outside_layers_allowlist.0.allowed_files.0",
  "source_outside_layers_allowlist: [{ package: a, allowed_files: ['*.ts'] }]":
    "source_outside_layers_allowlist.0.allowed_files.0",
  [`source_outside_layers_allowlist: [{ package: ${"a".repeat(256)} }]`]:
    "source_outside_layers_allowlist.0.package",
  [`source_outside_layers_allowlist: [{ package: a, allowed_files: [${"a".repeat(253)}.ts] }]`]:
    "source_outside_layers_allowlist.0.allowed_files.0",
  [`source_outside_layers_allowlist: [{ package: a, allowed_files: [${"x.ts,".repeat(1001)}] }]`]:
    "source_outside_layers_allowlist.0.allowed_files",
  [`source_outside_layers_allowlist: [${"{ package: a },".repeat(1001)}]`]:
    "source_outside_layers_allowlist",
  "domain_globals: true": "domain_globals",
  "domain_globals: { enforce: 1 }": "domain_globals.enforce",
  "domain_globals: { enforce: true, names: [fetch] }": "domain_globals",
  "application_packages: true": "application_packages",
  "application_packages:": "application_packages",
  'application_packages: { enforce: "true" }': "application_packages.enforce",
  "application_packages: { enforce: true, enforced: true }":
    "application_packages",
  "application_package_allowlist: zod": "application_package_allowlist",
  "application_package_allowlist: { package: a }":
    "application_package_allowlist",
  "application_package_allowlist: [zod]": "application_package_allowlist.0",
  "application_package_allowlist: [{ allowed_packages: [zod] }]":
    "application_package_allowlist.0.package",
  "application_package_allowlist: [{ package: a, allowed_packages: not-zod }]":
    "application_package_allowlist.0.allowed_packages",
  "application_package_allowlist: [{ package: a, allowed_packages: [1] }]":
    "application_package_allowlist.0.allowed_packages.0",
  "application_package_allowlist: [{ package: a, allow: [zod] }]":
    "application_package_allowlist.0",
};

describe("hexagen-lint — linter-config.yaml", () => {
  afterEach(removeFixtures);

  it.each(Object.entries(REFUSED))("exits 2 for %s", async (yaml, field) => {
    const root = await lintFixture({ [LINTER_CONFIG]: `${yaml}\n` });
    const result = await runLint(root, "--json");
    assert.equal(result.code, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /FATAL ERROR: linter-config\.yaml exists but could not be loaded/,
    );
    assert.ok(result.stderr.includes(` ${field}: `), result.stderr);
  });

  it("reads a file of the largest size, and exits 2 for one byte more", async () => {
    const config = "application_packages: { enforce: false }\n#";
    const padded = (bytes: number) => config.padEnd(bytes, "x");
    const largest = await lintFixture({
      [LINTER_CONFIG]: padded(MAX_LINTER_CONFIG_BYTES),
    });
    const ok = await runLint(largest);
    assert.equal(ok.code, 0, ok.stderr);
    const larger = await lintFixture({
      [LINTER_CONFIG]: padded(MAX_LINTER_CONFIG_BYTES + 1),
    });
    const refused = await runLint(larger);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /larger than 1048576 bytes/);
  });

  /** Names that every JavaScript object also answers to. */
  const RESERVED = ["__proto__", "constructor", "prototype"];
  const SERVICE = {
    "packages/billing/src/application/service.ts":
      'import * as used from "zod";\nexport const a = used;\n',
  };

  it.each(RESERVED)(
    "exits 2 for %s inside the two keys, so it sets nothing",
    async (name) => {
      for (const [yaml, field] of [
        [
          `application_packages: { ${name}: { enforce: true } }`,
          "application_packages",
        ],
        [
          `application_packages: { enforce: true }\napplication_package_allowlist: [{ package: billing, ${name}: { allowed_packages: [zod] } }]`,
          "application_package_allowlist.0",
        ],
      ]) {
        const root = await lintFixture({
          ...SERVICE,
          [LINTER_CONFIG]: `${yaml}\n`,
        });
        const result = await runLint(root, "--json");
        assert.equal(result.code, 2, result.stderr);
        assert.ok(result.stderr.includes(` ${field}: `), result.stderr);
      }
    },
  );

  it.each(RESERVED)(
    "takes no switch and no grant from a top-level %s key",
    async (name) => {
      const off = await lintFixture({
        ...SERVICE,
        [LINTER_CONFIG]: `${name}: { application_packages: { enforce: true } }\n`,
      });
      assert.equal((await runLint(off)).code, 0);
      const ungranted = await lintFixture({
        ...SERVICE,
        [LINTER_CONFIG]: `application_packages: { enforce: true }\n${name}: { application_package_allowlist: [{ package: billing, allowed_packages: [zod] }] }\n`,
      });
      assert.equal((await runLint(ungranted)).code, 1);
    },
  );

  it("takes an allow-list name with any TypeScript extension", () => {
    const config = {
      source_outside_layers_allowlist: [
        { package: "a", allowed_files: ["a.ts", "b.tsx", "c.mts", "d.cts"] },
      ],
    };
    assert.equal(parseLinterConfig(config), config);
  });

  it("leaves every other key as it was, whatever its shape", () => {
    const config = {
      global_whitelist: "x",
      domain_package_allowlist: [{ package: "a", allowed_packages: "zod" }],
      import_forms: { enforce: "true", other: 1 },
      typo: null,
    };
    assert.equal(parseLinterConfig(config), config);
  });
});
