/**
 * The classifier, apart from git: every case is a pair of rule sets.
 *
 * `changes()` returns what the head permits that the base did not. For each
 * loosening the reverse direction is asserted to be empty as well, so a rule
 * that reports any difference cannot pass for one that reports loosening.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  classifyBaselineLoosened,
  classifyRulesLoosened,
  resolveWorkspacesDir,
  type RuleSet,
} from "../src/rules-loosened.js";

const ctx = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  type: "core",
  ...extra,
});

const MANIFEST = {
  scope: "acme",
  bounded_contexts: [ctx("billing"), ctx("orders"), ctx("shared")],
};
const LAYERS = {
  layers: {
    domain: { allowed_imports: ["@acme/shared"] },
    application: { allowed_imports: ["domain", "@acme/shared"] },
    infrastructure: { allowed_imports: ["domain", "application"] },
  },
};
const rules = (overrides: Partial<RuleSet> = {}): RuleSet => ({
  manifest: MANIFEST,
  linterConfig: { global_whitelist: ["@acme/shared"] },
  layerRules: LAYERS,
  ...overrides,
});
const contexts = (...list: unknown[]) => ({
  ...MANIFEST,
  bounded_contexts: list,
});
const config = (extra: Record<string, unknown>) => ({
  linterConfig: { global_whitelist: ["@acme/shared"], ...extra },
});

function changes(
  base: RuleSet,
  head: RuleSet,
  pathExists?: (p: string) => boolean,
): string[] {
  return classifyRulesLoosened({
    base,
    head,
    ...(pathExists ? { pathExists } : {}),
  }).map((l) => `${l.kind} | ${l.subject} | ${l.change}`);
}

function loosens(tight: RuleSet, loose: RuleSet, expected: string[]): void {
  assert.deepEqual(changes(tight, loose), expected);
  assert.deepEqual(changes(loose, tight), [], "the reverse is tightening");
}

describe("classifyRulesLoosened — nothing to report", () => {
  it("is silent for equal rules and for no config at all", () => {
    assert.deepEqual(changes(rules(), rules()), []);
    assert.deepEqual(changes({ manifest: {} }, { manifest: {} }), []);
  });

  it("is silent for a pure reordering", () => {
    const base = rules({
      manifest: contexts(
        ctx("billing", { depends_on: ["orders", "shared"] }),
        ctx("orders"),
        ctx("shared"),
      ),
      linterConfig: {
        global_whitelist: ["@acme/shared", "@acme/shared/**"],
        package_rules: [
          { name: "billing", allowed_imports: ["@acme/a", "@acme/b"] },
          { name: "orders", allowed_imports: ["@acme/c"] },
        ],
        domain_package_allowlist: [
          { package: "billing", allowed_packages: ["zod", "js-yaml"] },
          { package: "orders", allowed_packages: ["zod"] },
        ],
      },
      layout: { ignore: ["a", "b"] },
    });
    const head = rules({
      manifest: contexts(
        ctx("shared"),
        ctx("orders"),
        ctx("billing", { depends_on: ["shared", "orders"] }),
      ),
      linterConfig: {
        domain_package_allowlist: [
          { package: "orders", allowed_packages: ["zod"] },
          { package: "billing", allowed_packages: ["js-yaml"] },
          { package: "billing", allowed_packages: ["zod"] },
        ],
        package_rules: [
          { name: "orders", allowed_imports: ["@acme/c"] },
          { name: "billing", allowed_imports: ["@acme/b", "@acme/a"] },
        ],
        global_whitelist: ["@acme/shared/**", "@acme/shared"],
      },
      layerRules: {
        layers: {
          infrastructure: { allowed_imports: ["application", "domain"] },
          application: { allowed_imports: ["@acme/shared", "domain"] },
          domain: { allowed_imports: ["@acme/shared"] },
        },
      },
      layout: { ignore: ["b/", "a"] },
    });
    assert.deepEqual(changes(base, head), []);
  });

  it("is silent when a grant moves between lists or an explicit default is written", () => {
    const viaManifest = rules({
      manifest: contexts(ctx("billing", { depends_on: ["orders"] })),
    });
    const viaConfig = rules({
      manifest: contexts(ctx("billing")),
      ...config({
        package_rules: [{ name: "billing", allowed_imports: ["@acme/orders"] }],
      }),
    });
    assert.deepEqual(changes(viaManifest, viaConfig), []);
    assert.deepEqual(changes(viaConfig, viaManifest), []);
    assert.deepEqual(
      changes(
        rules({ linterConfig: undefined }),
        rules({ linterConfig: { global_whitelist: ["@acme/shared"] } }),
      ),
      [],
    );
  });

  it("is silent when the project renames its own scope", () => {
    const renamed = rules({
      manifest: { ...MANIFEST, scope: "umbrella" },
      linterConfig: { global_whitelist: ["@umbrella/shared"] },
      layerRules: {
        layers: {
          ...LAYERS.layers,
          domain: { allowed_imports: ["@umbrella/shared"] },
        },
      },
    });
    assert.deepEqual(changes(rules(), renamed), []);
  });
});

describe("classifyRulesLoosened — dependency edges", () => {
  it("reports a new depends_on edge", () => {
    loosens(
      rules(),
      rules({
        manifest: contexts(
          ctx("billing", { depends_on: ["orders"] }),
          ctx("orders"),
          ctx("shared"),
        ),
      }),
      ["edge-permitted | billing | depends_on permits orders"],
    );
  });

  it("reports a context turned into a shared kernel once, not per context", () => {
    loosens(
      rules(),
      rules({
        manifest: contexts(
          ctx("billing", { depends_on: ["orders"] }),
          ctx("orders", { type: "shared-kernel" }),
          ctx("shared"),
        ),
      }),
      [
        "edge-permitted | every context | may import orders (type: shared-kernel)",
      ],
    );
  });

  it("reports a lifted cannot_import only when something else grants the import", () => {
    const manifest = contexts(
      ctx("billing", { depends_on: ["orders"] }),
      ctx("orders"),
    );
    const deny = config({
      package_rules: [{ name: "billing", cannot_import: ["orders"] }],
    });
    loosens(rules({ manifest, ...deny }), rules({ manifest }), [
      "rule-off | billing | cannot_import no longer denies orders",
    ]);
    assert.deepEqual(changes(rules(deny), rules()), []);
  });

  it("does not report a grant that cannot_import still beats", () => {
    const deny = config({
      package_rules: [{ name: "billing", cannot_import: ["orders"] }],
    });
    assert.deepEqual(
      changes(
        rules(deny),
        rules({
          ...deny,
          manifest: contexts(
            ctx("billing", { depends_on: ["orders"] }),
            ctx("orders"),
            ctx("shared"),
          ),
        }),
      ),
      [],
    );
  });

  it("reports a dropped transport requirement, but not one whose context is gone", () => {
    const edge = {
      cross_context: [
        { consumer: "billing", provider: "orders", transport: "network" },
      ],
    };
    loosens(rules({ manifest: { ...MANIFEST, ...edge } }), rules(), [
      "rule-off | billing -> orders (network) | required transport is not checked",
    ]);
    assert.deepEqual(
      changes(
        rules({ manifest: { ...MANIFEST, ...edge } }),
        rules({ manifest: contexts(ctx("billing"), ctx("shared")) }),
        () => false,
      ),
      [],
    );
  });
});

describe("classifyRulesLoosened — allow-lists", () => {
  it("reports an added entry, and one widened from a path to a glob", () => {
    loosens(
      rules(),
      rules({
        linterConfig: { global_whitelist: ["@acme/shared", "@acme/orders/**"] },
      }),
      ["allow-list | every context | global_whitelist permits @acme/orders/**"],
    );
    loosens(
      rules(
        config({
          package_rules: [
            { name: "billing", allowed_imports: ["@acme/orders/client"] },
          ],
        }),
      ),
      rules(
        config({
          package_rules: [
            { name: "billing", allowed_imports: ["@acme/orders"] },
          ],
        }),
      ),
      ["allow-list | billing | package_rules permits @acme/orders"],
    );
  });

  it("reports a rule written ahead of the context it names", () => {
    assert.deepEqual(
      changes(
        rules(),
        rules(
          config({
            package_rules: [
              { name: "future", allowed_imports: ["@acme/orders"] },
            ],
          }),
        ),
      ),
      ["allow-list | future | package_rules permits @acme/orders"],
    );
  });

  it("reports a domain package, and a grant widened to every context", () => {
    const one = config({
      domain_package_allowlist: [
        { package: "billing", allowed_packages: ["zod"] },
      ],
    });
    loosens(rules(), rules(one), [
      "allow-list | billing | domain_package_allowlist permits zod in the domain layer",
    ]);
    loosens(
      rules(one),
      rules(
        config({
          domain_package_allowlist: [
            { package: "*", allowed_packages: ["zod"] },
          ],
        }),
      ),
      [
        "allow-list | every context | domain_package_allowlist permits zod in the domain layer",
      ],
    );
  });

  it("reports an application package only where the rule runs on both sides", () => {
    const granting = (enforce: boolean, ...names: string[]) =>
      rules(
        config({
          application_packages: { enforce },
          application_package_allowlist: [
            { package: "billing", allowed_packages: names },
          ],
        }),
      );
    loosens(granting(true), granting(true, "zod"), [
      "allow-list | billing | application_package_allowlist permits zod in the application layer",
    ]);
    assert.deepEqual(changes(granting(false), granting(false, "zod")), []);
    // Turning the rule on with its first exceptions is a tightening.
    assert.deepEqual(changes(granting(false), granting(true, "zod")), []);
    assert.deepEqual(changes(rules(), granting(true, "zod")), []);
    loosens(granting(true, "zod"), granting(false), [
      "rule-off | npm-package-in-application | application_packages.enforce is no longer true",
    ]);
  });

  it("reports a new consumer and a new marker exclusion", () => {
    const server = (extra: Record<string, unknown>) =>
      rules(
        config({
          subpath_conventions: {
            server: {
              allowed_consumers: ["billing"],
              enforcement: "error",
              require_marker: true,
              ...extra,
            },
          },
        }),
      );
    loosens(
      server({}),
      server({
        allowed_consumers: ["orders", "billing"],
        marker_exclusions: [{ package: "orders", reason: "r" }],
      }),
      [
        "allow-list | server-marker | marker_exclusions exempts orders",
        "allow-list | subpath-convention (server) | permits orders",
      ],
    );
  });
});

describe("classifyRulesLoosened — rules turned off", () => {
  it("reports an opt-in rule switched off", () => {
    loosens(
      rules(config({ context_declarations: { enforce: true } })),
      rules(config({ context_declarations: { enforce: "true" } })),
      [
        "rule-off | context-declaration-drift | context_declarations.enforce is no longer true",
      ],
    );
  });

  it("reports the other import forms no longer enforced", () => {
    loosens(rules(config({ import_forms: { enforce: true } })), rules(), [
      "rule-off | import rules on forms other than import declarations | import_forms.enforce is no longer true",
    ]);
  });

  it("reports the browser-global rule no longer enforced", () => {
    loosens(rules(config({ domain_globals: { enforce: true } })), rules(), [
      "rule-off | dom-global-in-domain | domain_globals.enforce is no longer true",
    ]);
  });

  it("reports a file kept outside the layers only where the rule runs on both sides", () => {
    const keeping = (enforce: boolean, ...files: string[]) =>
      rules(
        config({
          source_outside_layers: { enforce },
          source_outside_layers_allowlist: [
            { package: "billing", allowed_files: files },
          ],
        }),
      );
    loosens(keeping(true), keeping(true, "lock.ts"), [
      "allow-list | billing | source_outside_layers_allowlist permits lock.ts directly under src/",
    ]);
    // Turning the rule on with its first exceptions is a tightening.
    assert.deepEqual(changes(rules(), keeping(true, "lock.ts")), []);
    loosens(keeping(true, "lock.ts"), keeping(false), [
      "rule-off | source-outside-layers | source_outside_layers.enforce is no longer true",
    ]);
  });

  describe("source-outside-layers, compared by effect", () => {
    /** The rule on; files mapped by layout.yaml and allow-listed for billing. */
    const source = (mapped: string[], allowed: string[] = []) =>
      rules({
        ...config({
          source_outside_layers: { enforce: true },
          source_outside_layers_allowlist: [
            { package: "billing", allowed_files: allowed },
          ],
        }),
        layout: {
          contexts: {
            billing: {
              root: "packages/billing",
              layers: { infrastructure: mapped },
            },
          },
        },
      });
    const reported = (base: RuleSet, head: RuleSet) =>
      changes(base, head).filter((c) => /source.outside.layers/.test(c));
    const none = source([]);
    const byMapping = (dir: string) =>
      `rule-off | billing: ${dir} | source-outside-layers no longer reports it`;
    const byName = (context: string, name: string) =>
      `allow-list | ${context} | source_outside_layers_allowlist permits ${name} directly under src/`;

    it("reports a mapping or an entry that takes a file from the rule", () => {
      for (const dir of ["src", "src/lock.ts"]) {
        assert.deepEqual(reported(none, source([dir])), [byMapping(dir)]);
      }
      assert.deepEqual(reported(none, source([], ["lock.ts"])), [
        byName("billing", "lock.ts"),
      ]);
      // `src` takes every file, also where one was listed by name.
      assert.deepEqual(
        reported(source([], ["probe.ts"]), source(["src"], ["probe.ts"])),
        [byMapping("src")],
      );
    });

    it("says nothing about an entry point, a test or a declaration file", () => {
      for (const name of ["index.ts", "foo.test.ts", "env.d.ts"]) {
        assert.deepEqual(reported(none, source([`src/${name}`])), [], name);
        assert.deepEqual(reported(none, source([], [name])), [], name);
      }
    });

    it("says nothing about a mapping of a file the base already permits", () => {
      const listed = source([], ["lock.ts"]);
      assert.deepEqual(
        reported(listed, source(["src/lock.ts"], ["lock.ts"])),
        [],
      );
      assert.deepEqual(reported(listed, source(["src/lock.ts"])), []);
    });

    it("says nothing about an entry for a file the base maps", () => {
      for (const dir of ["src/lock.ts", "src"]) {
        assert.deepEqual(
          reported(source([dir]), source([], ["lock.ts"])),
          [],
          dir,
        );
      }
    });

    it("says nothing about src mapped for a context the base does not have", () => {
      const head = source([]);
      head.layout = {
        contexts: {
          shipping: {
            root: "packages/shipping",
            layers: { domain: ["src"] },
          },
          undeclared: { root: "x", layers: { domain: ["src/lock.ts"] } },
        },
      };
      head.manifest = contexts(...MANIFEST.bounded_contexts, ctx("shipping"));
      assert.deepEqual(reported(none, head), []);
    });

    it("says nothing about a mapping the rule does not match", () => {
      assert.deepEqual(reported(none, source(["./src"])), []);
      assert.deepEqual(reported(none, source(["src/adapters"])), []);
      assert.deepEqual(reported(source(["src"]), source(["src/lock.ts"])), []);
    });
  });

  it("reports a convention removed, downgraded, or without its marker", () => {
    const server = (extra: Record<string, unknown>) =>
      rules(config({ subpath_conventions: { server: { ...extra } } }));
    loosens(server({ enforcement: "error" }), rules(), [
      "rule-off | subpath-convention (server) | the convention was removed",
    ]);
    loosens(server({ enforcement: "error" }), server({ enforcement: "warn" }), [
      "rule-off | subpath-convention (server) | enforcement went from error to a warning",
    ]);
    loosens(server({ require_marker: true }), server({}), [
      "rule-off | server-marker | require_marker is no longer set",
    ]);
  });
});

describe("classifyRulesLoosened — layers", () => {
  it("reports a wider allowed_imports, for a layer and for an override", () => {
    loosens(
      rules(),
      rules({
        layerRules: {
          layers: {
            ...LAYERS.layers,
            domain: { allowed_imports: ["@acme/shared", "application"] },
          },
        },
      }),
      ["edge-permitted | domain layer | allowed_imports permits application"],
    );
    loosens(
      rules(),
      rules({
        layerRules: {
          layers: {
            ...LAYERS.layers,
            "billing/domain": {
              allowed_imports: ["@acme/shared", "@acme/orders"],
            },
          },
        },
      }),
      [
        "edge-permitted | billing/domain layer | allowed_imports permits @acme/orders",
      ],
    );
  });

  it("reports a deleted rule whose fallback permits more", () => {
    const { application, infrastructure } = LAYERS.layers;
    assert.deepEqual(
      changes(
        rules(),
        rules({ layerRules: { layers: { application, infrastructure } } }),
      ),
      ["edge-permitted | domain layer | allowed_imports permits domain"],
    );
  });

  it("reports the shared kernel opened to every layer", () => {
    loosens(
      rules({
        layerRules: {
          ...LAYERS,
          shared_kernel: { allowed_in_all_layers: false },
        },
      }),
      rules(),
      ["edge-permitted | every layer | may import the shared kernel"],
    );
  });

  it("reports a custom layer name that is no longer recognised", () => {
    const withCustom = rules({
      layerRules: {
        layers: { ...LAYERS.layers, gateways: { allowed_imports: ["domain"] } },
      },
    });
    assert.deepEqual(changes(withCustom, rules()), [
      "rule-off | gateways layer | imports into it no longer count as crossing a layer",
    ]);
    assert.deepEqual(changes(rules(), withCustom), []);
  });

  it("reports a directory remapped out of the domain layer, once", () => {
    const layout = (layers: Record<string, string[]>) => ({
      layout: { contexts: { billing: { root: "packages/billing", layers } } },
    });
    loosens(
      rules(layout({ domain: ["src/core"] })),
      rules(layout({ infrastructure: ["src/core"] })),
      [
        "rule-off | billing: src/core/ | the domain-layer rules no longer apply",
      ],
    );
    assert.deepEqual(
      changes(rules(), rules({ layout: { layers: ["core", "services"] } })),
      [
        "rule-off | src/application/ | the application-layer rules no longer apply",
        "rule-off | src/domain/ | the domain-layer rules no longer apply",
      ],
    );
  });
});

describe("classifyRulesLoosened — paths", () => {
  it("reports a new ignore pattern, not one an existing pattern covers", () => {
    loosens(rules(), rules({ layout: { ignore: ["packages/billing/gen"] } }), [
      "path-excluded | packages/billing/gen | hidden by ignore",
    ]);
    assert.deepEqual(
      changes(
        rules({ layout: { ignore: ["packages/billing"] } }),
        rules({
          layout: { ignore: ["packages/billing/", "/packages/billing/gen"] },
        }),
      ),
      [],
    );
  });

  it("reports a context that is undeclared or moved while its directory stays", () => {
    const without = rules({
      manifest: contexts(ctx("billing"), ctx("shared")),
    });
    assert.deepEqual(changes(rules(), without), [
      "path-excluded | packages/orders | context 'orders' is no longer declared",
    ]);
    assert.deepEqual(
      changes(rules(), without, (p) => p !== "packages/orders"),
      [],
      "the directory went with the context",
    );
    assert.deepEqual(
      changes(
        rules(),
        rules({ layout: { contexts: { orders: { root: "lib/orders" } } } }),
      ),
      [
        "path-excluded | packages/orders | context 'orders' now points elsewhere",
      ],
    );
  });

  it("reports test directories that stop being checked, and a dropped scope", () => {
    loosens(
      rules(),
      rules(
        config({ test_double_rules: { allowed_cross_package_imports: true } }),
      ),
      [
        "path-excluded | __tests__/ | imports in test directories are not checked",
      ],
    );
    loosens(rules({ layout: { scopes: ["legacy"] } }), rules(), [
      "rule-off | @legacy/* | imports under this scope are not matched to contexts",
    ]);
  });
});

describe("classifyRulesLoosened — malformed input", () => {
  it("reads a value of the wrong shape as absent", () => {
    assert.deepEqual(
      changes(rules(), {
        manifest: { scope: "acme", bounded_contexts: [null, 1, { name: 2 }] },
        linterConfig: { global_whitelist: "x", package_rules: [null] },
        layerRules: { layers: { domain: null, application: "x" } },
        layout: { ignore: "x", contexts: [], layers: 3 },
      }).filter((c) => !c.startsWith("path-excluded") && !/layer \|/.test(c)),
      [],
    );
  });
});

describe("classifyBaselineLoosened", () => {
  const entry = { rule: "r", file: "a.ts", specifier: "x" };

  it("reports growth and a longer expiry, not shrinkage or a shorter one", () => {
    const seen = (base: object[], head: object[]) =>
      classifyBaselineLoosened(base as never, head as never).map(
        (l) => l.change,
      );
    assert.deepEqual(seen([], [entry]), ["entry added"]);
    assert.deepEqual(seen([entry], []), []);
    const until = (expires: string) => ({ ...entry, expires });
    assert.deepEqual(seen([until("2027-01-01")], [until("2027-02-01")]), [
      "expiry moved from 2027-01-01 to 2027-02-01",
    ]);
    assert.deepEqual(seen([until("2027-01-01")], [entry]), [
      "expiry moved from 2027-01-01 to never",
    ]);
    assert.deepEqual(seen([until("2027-02-01")], [until("2027-01-01")]), []);
    assert.deepEqual(seen([entry], [until("2027-01-01")]), []);
  });
});

describe("resolveWorkspacesDir", () => {
  it("takes the first non-app glob, else packages", () => {
    assert.equal(resolveWorkspacesDir({}), "packages");
    assert.equal(
      resolveWorkspacesDir({ monorepo: { workspaces: ["apps/*", "libs/*"] } }),
      "libs",
    );
  });
});
