/**
 * What a violation message has to say, for every rule: the finding first, then
 * what is allowed, then the fix. See `src/diagnostic-text.ts` for the limits
 * these cases pin.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import {
  layerFix,
  listNames,
  renderDiagnostic,
} from "../src/diagnostic-text.js";
import { checkContextDeclarations } from "../src/context-declaration-violation.js";
import {
  buildManifestImportGrants,
  describeCrossPackageViolation,
} from "../src/cross-package-violation.js";
import { describeLayerImportViolation } from "../src/layer-import-violation.js";
import {
  checkCrossLayerRelativeImport,
  checkNodeBuiltinInLayer,
  checkNpmPackageInApplication,
  checkNpmPackageInDomain,
} from "../src/layer-purity-violation.js";
import { checkSourceOutsideLayers } from "../src/source-outside-layers-violation.js";
import { checkRequiredCommunication } from "../src/required-communication-violation.js";
import {
  checkMissingMarker,
  checkUnexpectedMarker,
} from "../src/server-marker-violation.js";
import {
  describeSubpathViolation,
  type LinterConfig,
} from "../src/subpath-violation.js";

const SCOPE = "@acme";
const GRANTS = buildManifestImportGrants([
  { name: "shared", type: "shared-kernel" },
  { name: "billing", depends_on: ["orders"] },
  { name: "orders", depends_on: ["catalog"] },
  { name: "catalog" },
  { name: "shipping" },
]);
const CONFIG: LinterConfig = {
  global_whitelist: ["@acme/shared", "@acme/shared/**"],
  package_rules: [{ name: "shipping", cannot_import: ["billing"] }],
  subpath_conventions: {
    server: {
      allowed_consumers: ["shipping"],
      enforcement: "error",
      require_marker: true,
    },
  },
};

function crossPackage(from: string, to: string): string {
  return describeCrossPackageViolation(
    from,
    `${SCOPE}/${to}`,
    to,
    SCOPE,
    CONFIG,
    GRANTS,
  );
}

function relativeImport(sourceLayer: string, specifier: string): string {
  const violation = checkCrossLayerRelativeImport({
    filePath: `/repo/packages/billing/src/${sourceLayer}/thing.ts`,
    moduleSpecifier: specifier,
    sourceLayer,
    allowed: ["@acme/shared"],
    scope: SCOPE,
    workspacesDir: "packages",
  });
  assert.ok(violation, "expected a violation");
  return violation.detail;
}

function drift(
  name: string,
  exported: string[],
  others: string[] = [],
): string {
  const violation = checkContextDeclarations({
    contextName: "billing",
    declared: [name, ...others].map((declaredName) => ({
      section: "ports.in" as const,
      name: declaredName,
    })),
    exportedNames: new Set(exported),
  }).find((candidate) => candidate.name === name);
  assert.ok(violation, "expected a violation");
  return violation.message;
}

function serverExport(existing: string[]): string {
  const root = path.join(path.sep, "repo", "packages", "orders");
  const violation = checkMissingMarker(
    root,
    "orders",
    { "./server": { types: "./dist/absent.d.ts" } },
    CONFIG,
    () => "",
    (candidate) =>
      existing.some((rel) => candidate === path.join(root, ...rel.split("/"))),
  );
  assert.ok(violation, "expected a violation");
  return violation.message;
}

function required<T>(value: T | null | undefined): T {
  assert.ok(value, "expected a violation");
  return value;
}

const BARREL = "/repo/packages/orders/src/server.ts";
const PASTE = "Paste into";

const MESSAGES: Record<string, string> = {
  "cross-package-import": crossPackage("billing", "shipping"),
  "cross-package-import, denied": crossPackage("shipping", "billing"),
  "cross-package-import, cycle": crossPackage("catalog", "billing"),
  "subpath-convention": describeSubpathViolation(
    "billing",
    "@acme/orders/server",
    "server",
    CONFIG,
  ),
  "domain-layer-import": describeLayerImportViolation(
    "domain",
    "@acme/orders",
    ["@acme/shared"],
  ),
  "application-layer-import": describeLayerImportViolation(
    "application",
    "@acme/orders",
    ["domain", "@acme/shared"],
  ),
  "cross-layer-relative-import, domain": relativeImport(
    "domain",
    "../infrastructure/db.js",
  ),
  "cross-layer-relative-import, application": relativeImport(
    "application",
    "../infrastructure/db.js",
  ),
  "node-builtin-in-layer": required(
    checkNodeBuiltinInLayer("application", "node:fs"),
  ).detail,
  "npm-package-in-domain": required(
    checkNpmPackageInDomain({
      moduleSpecifier: "zod/v4",
      contextName: "billing",
      scope: SCOPE,
    }),
  ).detail,
  "npm-package-in-application": required(
    checkNpmPackageInApplication({
      moduleSpecifier: "zod/v4",
      contextName: "billing",
      scope: SCOPE,
    }),
  ).detail,
  "source-outside-layers": required(
    checkSourceOutsideLayers({
      filePath: "/repo/packages/billing/src/helper.ts",
      contextRoot: "/repo/packages/billing",
      contextName: "billing",
    }),
  ).detail,
  "server-marker-unexpected": required(
    checkUnexpectedMarker(
      "/repo/packages/billing/src/clock.ts",
      "// @hexagen-server-only\n",
      CONFIG,
    ),
  ).message,
  "server-marker-missing": required(
    checkMissingMarker(
      "/repo/packages/orders",
      "orders",
      { "./server": "./dist/server.js" },
      CONFIG,
      () => "export {};\n",
      () => true,
    ),
  ).message,
  "server-marker-missing, broken export": serverExport([]),
  "server-marker-missing, broken export with a barrel": serverExport([
    "src/server.ts",
  ]),
  "context-declaration-drift": drift("GhostPort", ["ChargePort"]),
  "context-declaration-drift, evident spelling": drift("Charge", [
    "ChargePort",
  ]),
  "required-communication": required(
    checkRequiredCommunication(
      [{ consumer: "billing", provider: "orders", transport: "event-bus" }],
      "/repo/packages",
      () => false,
    )[0],
  ).message,
  "required-communication, unsafe name": required(
    checkRequiredCommunication(
      [{ consumer: "../../etc", provider: "orders", transport: "event-bus" }],
      "/repo/packages",
      () => true,
    )[0],
  ).message,
};

describe("violation messages", () => {
  for (const [rule, message] of Object.entries(MESSAGES)) {
    it(`${rule}: says what is allowed and how to fix it`, () => {
      assert.match(message, /\n {2}Allowed: \S/);
      assert.match(message, /\n {2}Fix: \S/);
      assert.doesNotMatch(message, /undefined/);
    });

    it(`${rule}: never offers an exception as the fix`, () => {
      assert.doesNotMatch(
        message,
        /allow-?list|whitelist|baseline|exception|exclusion|suppress|ignore/i,
      );
    });

    it(`${rule}: keeps continuation lines readable by the web adapter`, () => {
      // The adapter trims each line and starts a new violation at "- ".
      const continuation = message.split("\n").slice(1);
      assert.ok(continuation.length > 0);
      for (const line of continuation) {
        assert.ok(line.trim().length > 0, "blank line inside a message");
        assert.ok(!line.trim().startsWith("- "), line);
      }
    });
  }
});

describe("what a context may import", () => {
  it("lists depends_on, shared kernels and config grants from the manifest", () => {
    assert.match(
      crossPackage("billing", "shipping"),
      /'billing' may import: @acme\/orders, @acme\/shared, @acme\/shared\/\*\*\n/,
    );
  });

  it("calls a new dependency a design decision and offers nothing to paste", () => {
    const message = crossPackage("billing", "shipping");
    assert.match(message, /design decision/);
    assert.ok(!message.includes(PASTE));
  });

  it("does not offer a new dependency that the config denies", () => {
    const message = crossPackage("shipping", "billing");
    assert.match(message, /explicitly denied 'billing'/);
    assert.doesNotMatch(message, /design decision/);
  });

  it("does not offer a new dependency that would close a cycle", () => {
    // billing → orders → catalog, so catalog → billing is a cycle two hops long.
    const message = crossPackage("catalog", "billing");
    assert.match(message, /'billing' already depends on 'catalog'/);
    assert.doesNotMatch(message, /design decision/);
  });

  it("terminates on a manifest that already contains a cycle", () => {
    const grants = buildManifestImportGrants([
      { name: "a", depends_on: ["b"] },
      { name: "b", depends_on: ["a"] },
      { name: "c" },
    ]);
    assert.match(
      describeCrossPackageViolation("c", "@acme/a", "a", SCOPE, {}, grants),
      /design decision/,
    );
  });
});

describe("text to paste", () => {
  it("is the marker line for a server barrel without one", () => {
    assert.match(
      MESSAGES["server-marker-missing"],
      /Paste into line 1: \/\/ @hexagen-server-only$/,
    );
  });

  it("is the marker the check accepts", () => {
    const pasted = MESSAGES["server-marker-missing"].split(": ").at(-1);
    const violation = checkMissingMarker(
      path.dirname(path.dirname(BARREL)),
      "orders",
      { "./server": "./dist/server.js" },
      CONFIG,
      () => `${pasted}\nexport {};\n`,
      () => true,
    );
    assert.equal(violation, null);
  });

  it("is the export mapping only when src/server.ts exists", () => {
    assert.match(serverExport(["src/server.ts"]), /"\.\/server": \{ "types"/);
    assert.ok(!serverExport([]).includes(PASTE));
  });

  it("is the exported spelling when exactly one export fits", () => {
    assert.match(
      drift("Charge", ["ChargePort", "LedgerPort"]),
      /: ChargePort$/,
    );
    assert.match(drift("charge.port.ts", ["ChargePort"]), /: ChargePort$/);
  });

  it("is absent when two exports fit", () => {
    assert.ok(!drift("charge", ["Charge", "ChargePort"]).includes(PASTE));
  });

  it("is absent when the only fit is already declared", () => {
    assert.ok(!drift("Charge", ["ChargePort"], ["ChargePort"]).includes(PASTE));
  });
});

describe("helpers", () => {
  it("shortens a long list and removes duplicates", () => {
    const names = Array.from({ length: 14 }, (_, i) => `c${i}`);
    assert.equal(listNames(["a", "a", "b"]), "a, b");
    assert.equal(listNames([]), "(none)");
    assert.match(listNames([...names, "c0"]), /, c11 and 2 more$/);
  });

  it("keeps the finding on the first line", () => {
    const text = renderDiagnostic({ found: "F", allowed: "A", fix: "X" });
    assert.equal(text, "F\n  Allowed: A\n  Fix: X");
  });

  it("sends the domain to its caller and the application to a port", () => {
    assert.match(layerFix("domain", "'x'"), /pass it in/);
    assert.match(layerFix("application", "'x'"), /application\/ports\/out/);
  });
});
