import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  buildVerdictAssumptions,
  collectAllowListEntries,
  collectRulesInactive,
  collectRulesOff,
  findUnknownLinterConfigKeys,
  formatAssumptionDetails,
  formatStrictFailures,
  type VerdictFacts,
} from "../src/verdict-assumptions.js";

const facts = (overrides: Partial<VerdictFacts> = {}): VerdictFacts => ({
  coverage: "full",
  scope: "@acme",
  linterConfig: {},
  layerRules: {},
  applicationLayer: "application",
  baseRef: { compared: false, ref: null },
  baselined: [],
  baselineEntries: [],
  ruleFilesMissing: [],
  modulesSkipped: [],
  moduleRootsMissing: [],
  ignoredPaths: [],
  filesHidden: 0,
  computedImports: [],
  applications: [],
  strict: false,
  ...overrides,
});

describe("collectRulesInactive", () => {
  const rules = (
    layers: Record<string, string[] | null>,
    sharedEverywhere?: boolean,
  ) =>
    ({
      layers: Object.fromEntries(
        Object.entries(layers).map(([name, allowed]) => [
          name,
          allowed && { allowed_imports: allowed },
        ]),
      ),
      ...(sharedEverywhere === undefined
        ? {}
        : { shared_kernel: { allowed_in_all_layers: sharedEverywhere } }),
    }) as unknown as VerdictFacts["layerRules"];
  const inactive = (r: VerdictFacts["layerRules"]) =>
    collectRulesInactive(r, "@acme", "application").map((i) => i.context);

  it("names a rule the settings leave nothing to report, per context", () => {
    const listed = { application: ["domain", "@acme/shared"] };
    assert.deepEqual(inactive(rules(listed)), [null]);
    assert.deepEqual(inactive(rules(listed, true)), [null]);
    assert.deepEqual(inactive(rules(listed, false)), []);
    assert.deepEqual(inactive(rules({ application: ["domain"] })), []);
    assert.deepEqual(
      inactive(
        rules({
          application: ["domain"],
          "billing/application": ["@acme/shared"],
        }),
      ),
      ["billing"],
    );
  });

  it("agrees with the rule on absent rules and on a layer with no body", () => {
    assert.deepEqual(inactive({} as VerdictFacts["layerRules"]), []);
    assert.deepEqual(inactive(rules({ application: null })), [null]);
  });
});

describe("findUnknownLinterConfigKeys", () => {
  it("names a mistyped key and one written at the wrong depth", () => {
    const keys = findUnknownLinterConfigKeys({
      global_whitlist: ["@acme/shared"],
      subpath_conventions: {
        server: { allowed_consumers: [] },
        require_marker: true,
      },
      package_rules: [
        { name: "a", allow: [] },
        { name: "b", allow: [] },
      ],
    }).map((k) => k.key);
    assert.deepEqual(keys, [
      "global_whitlist",
      "package_rules[].allow",
      "subpath_conventions.require_marker",
    ]);
  });

  it("accepts every key the linter reads", () => {
    assert.deepEqual(
      findUnknownLinterConfigKeys({
        global_whitelist: [],
        domain_package_allowlist: [{ package: "a", allowed_packages: ["x"] }],
        package_rules: [
          {
            name: "a",
            restricted_to: [],
            cannot_import: [],
            allowed_imports: [],
          },
        ],
        test_double_rules: { paths: [], allowed_cross_package_imports: true },
        subpath_conventions: {
          server: {
            allowed_consumers: [],
            enforcement: "error",
            require_marker: true,
            marker_exclusions: [{ package: "a", reason: "r" }],
          },
        },
        import_forms: { enforce: true },
        context_declarations: { enforce: true },
        domain_globals: { enforce: true },
        source_outside_layers: { enforce: true },
        source_outside_layers_allowlist: [
          { package: "a", allowed_files: ["x.ts"] },
        ],
        application_packages: { enforce: true },
        application_package_allowlist: [
          { package: "a", allowed_packages: ["x"] },
        ],
      }),
      [],
    );
  });

  it("does not mistake an inherited property name for a known key", () => {
    assert.deepEqual(
      findUnknownLinterConfigKeys({ constructor: 1, toString: 2 }).map(
        (k) => k.key,
      ),
      ["constructor", "toString"],
    );
  });
});

describe("collectAllowListEntries", () => {
  it("lists the built-in whitelist only when the config declares none", () => {
    assert.deepEqual(collectAllowListEntries({}, "@acme"), [
      {
        list: "global_whitelist (built-in default)",
        context: null,
        value: "@acme/shared",
      },
    ]);
    assert.deepEqual(
      collectAllowListEntries({ global_whitelist: [] }, "@acme"),
      [],
    );
  });

  it("lists one entry per grant, and only the first rule of a name", () => {
    const entries = collectAllowListEntries(
      {
        global_whitelist: [],
        domain_package_allowlist: [
          { package: "billing", allowed_packages: ["zod", "js-yaml"] },
        ],
        package_rules: [
          { name: "billing", allowed_imports: ["@acme/orders"] },
          { name: "billing", allowed_imports: ["@acme/not-in-effect"] },
        ],
        test_double_rules: { allowed_cross_package_imports: true },
      },
      "@acme",
    ).map((e) => `${e.context ?? "*"} ${e.value}`);
    assert.deepEqual(entries, [
      "billing zod",
      "billing js-yaml",
      "billing @acme/orders",
      "* __tests__/",
    ]);
  });

  it("lists an application package only while its rule is on", () => {
    const entries = (enforce: unknown) =>
      collectAllowListEntries(
        {
          global_whitelist: [],
          application_packages: { enforce },
          application_package_allowlist: [
            { package: "billing", allowed_packages: ["zod"] },
          ],
        },
        "@acme",
      );
    assert.deepEqual(entries("true"), []);
    assert.deepEqual(entries(true), [
      {
        list: "application_package_allowlist",
        context: "billing",
        value: "zod",
      },
    ]);
  });

  it("tolerates values of the wrong shape", () => {
    assert.deepEqual(
      collectAllowListEntries(
        {
          global_whitelist: "x",
          package_rules: [null, 1, { name: 3 }],
          domain_package_allowlist: { a: 1 },
          subpath_conventions: [],
        },
        "@acme",
      ),
      [],
    );
  });
});

describe("collectRulesOff", () => {
  it("names every opt-in rule for an empty config, none for a full one", () => {
    assert.equal(collectRulesOff({}).length, 8);
    assert.deepEqual(
      collectRulesOff({
        context_declarations: { enforce: true },
        import_forms: { enforce: true },
        application_packages: { enforce: true },
        domain_globals: { enforce: true },
        source_outside_layers: { enforce: true },
        subpath_conventions: { server: { require_marker: true }, client: {} },
      }),
      [],
    );
  });

  it("treats a non-literal enforce as off, as the rule itself does", () => {
    const off = collectRulesOff({ context_declarations: { enforce: "true" } });
    assert.ok(off.some((r) => r.rule === "context-declaration-drift"));
  });
});

describe("buildVerdictAssumptions", () => {
  const entry = {
    rule: "npm-package-in-domain",
    file: "a.ts",
    specifier: "zod",
  };

  it("counts an accepted baseline entry once and leaves out one not used", () => {
    const a = buildVerdictAssumptions(
      facts({
        baselined: [
          { ...entry, message: "m" },
          { ...entry, message: "m" },
        ],
        baselineEntries: [
          { ...entry, reason: "why", expires: "2099-01-01" },
          { ...entry, file: "gone.ts" },
        ],
      }),
    );
    assert.deepEqual(a.baselineAccepted, [
      { ...entry, reason: "why", expires: "2099-01-01" },
    ]);
  });

  it("states zeros and the missing comparison in the summary", () => {
    const { summary } = buildVerdictAssumptions(facts());
    assert.match(summary, /0 baseline entries accepted/);
    assert.match(summary, /0 module roots not found/);
    assert.match(summary, /base ref not compared/);
    assert.match(summary, /applications not checked/);
    const compared = buildVerdictAssumptions(
      facts({ baseRef: { compared: true, ref: "origin/main" } }),
    );
    assert.match(compared.summary, /compared with origin\/main/);
  });

  it("counts strict failures only when strict is on, and never for a choice", () => {
    const problems = {
      moduleRootsMissing: [{ module: "orders", root: "packages/orders" }],
      ruleFilesMissing: [{ file: "layer-rules.yaml", effect: "defaults" }],
      linterConfig: { typo: 1 },
    };
    assert.equal(buildVerdictAssumptions(facts(problems)).strict.failures, 0);
    const strict = buildVerdictAssumptions(
      facts({ ...problems, strict: true }),
    );
    assert.equal(strict.strict.failures, 3);
    assert.equal(formatStrictFailures(strict).length, 3);
    // Opt-in rules are off here too, and they are not a failure.
    assert.ok(strict.rulesOff.length > 0);
    assert.equal(
      buildVerdictAssumptions(facts({ strict: true })).strict.failures,
      0,
    );
  });
});

describe("formatAssumptionDetails", () => {
  it("prints an entry per count and leaves out empty sections", () => {
    const text = formatAssumptionDetails(
      buildVerdictAssumptions(
        facts({
          ignoredPaths: [{ pattern: "packages/x/gen", filesHidden: 2 }],
          filesHidden: 2,
          applications: ["web"],
        }),
      ),
    ).join("\n");
    assert.match(text, /packages\/x\/gen: 2 files/);
    assert.match(text, /applications \(web\): arch-linter finding 0001/);
    assert.doesNotMatch(text, /Module roots not found/);
  });
});
