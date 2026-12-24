/**
 * The planted-violation table: one row per way an arch-linter rule can fire.
 *
 * `planted-violations.test.ts` applies each row to a copy of a freshly generated
 * project and requires that the built linter exits 1 with exactly that finding.
 * It also requires at least one row for every rule id the linter's source can
 * emit, so a new rule needs a row here before its PR goes green.
 *
 * To add a row, append to `PLANTED_VIOLATIONS`. Several rows may share a rule.
 * Everything a row needs beyond its own files belongs in `PROJECT_FILES` or
 * `PROJECT_EDITS`: the clean run lints that same setup, which is what makes a
 * row's finding attributable to the row and not to the setup.
 */
import type { Manifest } from "@hexagen/sync";
import { DOM_GLOBALS } from "../../src/dom-global-violation.js";

export interface PlantedViolation {
  /** Rule id, as the linter reports it in `--json` (`fresh[].rule`). */
  rule: string;
  /** Test title; must be unique in the table. */
  title: string;
  /** Files written over the clean project: repo-relative posix path → text. */
  files?: Readonly<Record<string, string>>;
  /** Files deleted from the clean project (repo-relative posix paths). */
  remove?: readonly string[];
  /** Where the finding must be reported. */
  file: string;
  /**
   * The `specifier` half of the baseline key, "" when the rule has none. Pinned
   * so that a re-worded diagnostic cannot also move a consumer's baseline key.
   */
  specifier: string;
}

/**
 * What the generator is asked for: a shared kernel and three contexts, one
 * declared dependency (billing → orders) and one edge per transport.
 */
export const GENERATED_MANIFEST = {
  description: "Planted-violation project",
  system: "acme-app",
  scope: "acme",
  architecture: "modular-monolith",
  monorepo: { packageManager: "yarn@4.12.0", workspaces: ["packages/*"] },
  generator: {
    name: "@hexagen-monaco/sync",
    sync: { stubs: { enabled: true } },
  },
  bounded_contexts: [
    { name: "shared", type: "shared-kernel", description: "Shared kernel" },
    {
      name: "billing",
      type: "core",
      description: "Billing",
      depends_on: ["orders"],
      layers: {
        domain: { entities: ["Invoice"] },
        application: { ports: { in: ["Charge"], out: ["Ledger"] } },
        infrastructure: { adapters: ["Ledger"] },
      },
    },
    { name: "orders", type: "core", description: "Orders" },
    { name: "shipping", type: "core", description: "Shipping" },
  ],
  cross_context: [
    {
      consumer: "billing",
      provider: "orders",
      transport: "event-bus",
      events: ["OrderPlaced"],
    },
    { consumer: "shipping", provider: "orders", transport: "network" },
  ],
} as unknown as Manifest;

type ContextLayers = Record<string, unknown>;

/**
 * The generated manifest as a curated registry: billing's ports and adapters
 * named as the stubs export them, not as the generator's input spells them.
 */
function registryManifest(inPort: string): string {
  const manifest = structuredClone(GENERATED_MANIFEST) as unknown as {
    bounded_contexts: { name: string; layers?: ContextLayers }[];
  };
  for (const context of manifest.bounded_contexts) {
    if (context.name !== "billing") continue;
    context.layers = {
      application: { ports: { in: [inPort], out: ["LedgerPort"] } },
      infrastructure: { adapters: ["Ledger"] },
    };
  }
  // JSON is YAML, so no serializer is needed.
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

const MANIFEST_PATH = ".architecture/manifest.yaml";
const LINTER_CONFIG_PATH = ".architecture/invariants/linter-config.yaml";
const LAYER_RULES_PATH = ".architecture/invariants/layer-rules.yaml";
const ORDERS_PACKAGE_JSON = "packages/orders/package.json";
const ORDERS_SERVER_BARREL = "packages/orders/src/server.ts";

function ordersPackageJson(serverTypes: string): string {
  return `${JSON.stringify(
    {
      name: "@acme/orders",
      private: true,
      type: "module",
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
        "./server": { types: serverTypes, default: "./dist/server.js" },
      },
    },
    null,
    2,
  )}\n`;
}

/**
 * Setup laid over the generator's output before the clean run.
 *
 * Some rules are opt-in and a generated project ships with them off:
 * `subpath-convention`, the two server-marker rules,
 * `context-declaration-drift`, `npm-package-in-application`,
 * `dom-global-in-domain`, `source-outside-layers`, and the import rules on forms
 * other than import declarations. The setup switches them on and gives the tree a
 * correct server barrel and a correct registry, so they run and find nothing.
 */
export const PROJECT_FILES: Readonly<Record<string, string>> = {
  [MANIFEST_PATH]: registryManifest("ChargePort"),
  [ORDERS_PACKAGE_JSON]: ordersPackageJson("./dist/server.d.ts"),
  [ORDERS_SERVER_BARREL]: `// @hexagen-server-only\nexport const serverOnly = 1;\n`,
};

/** Edits to files the generator wrote. Each must change its file. */
export const PROJECT_EDITS: readonly {
  path: string;
  edit: (text: string) => string;
}[] = [
  {
    path: LINTER_CONFIG_PATH,
    edit: (text) => `${text}
subpath_conventions:
  server:
    allowed_consumers: [shipping]
    enforcement: error
    require_marker: true

context_declarations:
  enforce: true

import_forms:
  enforce: true

application_packages:
  enforce: true

domain_globals:
  enforce: true

source_outside_layers:
  enforce: true
`,
  },
  {
    // `application-layer-import` holds the application layer to its
    // `allowed_imports` list when this is false.
    path: LAYER_RULES_PATH,
    edit: (text) =>
      text.replace(
        "allowed_in_all_layers: true",
        "allowed_in_all_layers: false",
      ),
  },
];

const DOMAIN_FILE = "packages/billing/src/domain/model/planted.ts";
const APPLICATION_FILE = "packages/billing/src/application/planted.ts";
const INFRASTRUCTURE_FILE = "packages/billing/src/infrastructure/planted.ts";
const IN_PORT_FILE =
  "packages/billing/src/application/ports/in/planted.in-port.ts";
const LEDGER_ADAPTER = "infrastructure/adapters/Ledger.adapter.js";

/** A file whose only import is `specifier`. */
function importing(specifier: string): string {
  return `import * as planted from "${specifier}";\nexport const used = planted;\n`;
}

export const PLANTED_VIOLATIONS: readonly PlantedViolation[] = [
  {
    rule: "cross-package-import",
    title: "a context imports one its depends_on does not declare",
    files: { [INFRASTRUCTURE_FILE]: importing("@acme/shipping") },
    file: INFRASTRUCTURE_FILE,
    specifier: "@acme/shipping",
  },
  {
    rule: "subpath-convention",
    title: "a context outside allowed_consumers imports a /server subpath",
    files: { [INFRASTRUCTURE_FILE]: importing("@acme/orders/server") },
    file: INFRASTRUCTURE_FILE,
    specifier: "@acme/orders/server",
  },
  {
    rule: "domain-layer-import",
    title: "a domain file imports another context, even a declared one",
    files: { [DOMAIN_FILE]: importing("@acme/orders") },
    file: DOMAIN_FILE,
    specifier: "@acme/orders",
  },
  {
    rule: "application-layer-import",
    title: "an application file imports another context, even a declared one",
    files: { [APPLICATION_FILE]: importing("@acme/orders") },
    file: APPLICATION_FILE,
    specifier: "@acme/orders",
  },
  {
    rule: "cross-layer-relative-import",
    title: "a domain file reaches into infrastructure",
    files: { [DOMAIN_FILE]: importing(`../../${LEDGER_ADAPTER}`) },
    file: DOMAIN_FILE,
    specifier: `../../${LEDGER_ADAPTER}`,
  },
  {
    rule: "cross-layer-relative-import",
    title: "an application file reaches into infrastructure",
    files: { [APPLICATION_FILE]: importing(`../${LEDGER_ADAPTER}`) },
    file: APPLICATION_FILE,
    specifier: `../${LEDGER_ADAPTER}`,
  },
  {
    rule: "node-builtin-in-layer",
    title: "a domain file imports a Node builtin",
    files: { [DOMAIN_FILE]: importing("node:fs") },
    file: DOMAIN_FILE,
    specifier: "node:fs",
  },
  {
    rule: "node-builtin-in-layer",
    title: "an application file imports a Node builtin",
    files: { [APPLICATION_FILE]: importing("node:fs") },
    file: APPLICATION_FILE,
    specifier: "node:fs",
  },
  {
    rule: "npm-package-in-domain",
    title: "a domain file imports an npm package",
    files: { [DOMAIN_FILE]: importing("zod") },
    file: DOMAIN_FILE,
    specifier: "zod",
  },
  {
    rule: "cross-package-import",
    title: "a context re-exports one its depends_on does not declare",
    files: { [INFRASTRUCTURE_FILE]: `export * from "@acme/shipping";\n` },
    file: INFRASTRUCTURE_FILE,
    specifier: "@acme/shipping",
  },
  {
    rule: "cross-layer-relative-import",
    title: "a domain file loads infrastructure with a dynamic import",
    files: {
      [DOMAIN_FILE]: `export const load = () => import("../../${LEDGER_ADAPTER}");\n`,
    },
    file: DOMAIN_FILE,
    specifier: `../../${LEDGER_ADAPTER}`,
  },
  {
    rule: "node-builtin-in-layer",
    title: "a domain file requires a Node builtin",
    files: {
      [DOMAIN_FILE]: `declare const require: (id: string) => unknown;\nexport const loaded = require("node:fs");\n`,
    },
    file: DOMAIN_FILE,
    specifier: "node:fs",
  },
  {
    rule: "npm-package-in-domain",
    title: "a domain file names an npm package in an import type",
    files: { [DOMAIN_FILE]: `export type Planted = typeof import("zod");\n` },
    file: DOMAIN_FILE,
    specifier: "zod",
  },
  ...Object.entries({
    "imports an npm package": importing("zod"),
    "re-exports an npm package": `export * from "zod";\n`,
    "loads an npm package with a dynamic import": `export const load = () => import("zod");\n`,
    "requires an npm package": `declare const require: (id: string) => unknown;\nexport const loaded = require("zod");\n`,
    "names an npm package in an import type": `export type Planted = typeof import("zod");\n`,
    "names an npm package in an import equals": `import planted = require("zod");\nexport const used = planted;\n`,
  }).map(([what, text]) => ({
    rule: "npm-package-in-application",
    title: `an application file ${what}`,
    files: { [APPLICATION_FILE]: text },
    file: APPLICATION_FILE,
    specifier: "zod",
  })),
  ...DOM_GLOBALS.map((name) => ({
    rule: "dom-global-in-domain",
    title: `a domain file uses the browser global ${name}`,
    files: { [DOMAIN_FILE]: `export const planted = () => ${name};\n` },
    file: DOMAIN_FILE,
    specifier: name,
  })),
  ...["planted.ts", "planted.tsx", "planted.mts", "planted.cts"].map(
    (name) => ({
      rule: "source-outside-layers",
      title: `${name} sits directly under src/`,
      files: {
        [`packages/billing/src/${name}`]: "export const planted = 1;\n",
      },
      file: `packages/billing/src/${name}`,
      specifier: "",
    }),
  ),
  {
    rule: "in-port-unknown",
    title: "an in-port method takes an unknown parameter",
    files: {
      [IN_PORT_FILE]: `export interface PlantedPort {\n  run(request: unknown): void;\n}\n`,
    },
    file: IN_PORT_FILE,
    specifier: "PlantedPort.run:request",
  },
  {
    rule: "server-marker-unexpected",
    title: "a file that is not a server barrel carries the server-only marker",
    files: {
      [INFRASTRUCTURE_FILE]: `// @hexagen-server-only\nexport const planted = 1;\n`,
    },
    file: INFRASTRUCTURE_FILE,
    specifier: "",
  },
  {
    rule: "server-marker-missing",
    title: "a server barrel lost its marker",
    files: { [ORDERS_SERVER_BARREL]: `export const serverOnly = 1;\n` },
    file: ORDERS_SERVER_BARREL,
    specifier: "",
  },
  {
    rule: "server-marker-missing",
    title: "a ./server export maps to no source file",
    files: { [ORDERS_PACKAGE_JSON]: ordersPackageJson("./dist/absent.d.ts") },
    file: ORDERS_PACKAGE_JSON,
    specifier: "",
  },
  {
    rule: "context-declaration-drift",
    title: "the registry declares an in-port nothing exports",
    files: { [MANIFEST_PATH]: registryManifest("GhostPort") },
    file: MANIFEST_PATH,
    specifier: "ports.in:GhostPort",
  },
  {
    rule: "required-communication",
    title: "an event-bus edge lost its publisher port",
    remove: [
      "packages/orders/src/application/ports/out/message-publisher.out-port.ts",
    ],
    file: "packages/orders/src/application/ports/out/message-publisher.out-port.ts",
    specifier: "event-bus",
  },
];
