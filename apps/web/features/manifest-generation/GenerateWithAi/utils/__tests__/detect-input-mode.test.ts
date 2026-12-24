import { fileURLToPath } from "node:url";
import { test } from "vitest";
import assert from "node:assert/strict";
import { detectInputMode, parseMultiDocYaml } from "../detect-input-mode.js";
import fs from "node:fs";
import path from "node:path";

const fixturesDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../../..",
  "packages/agentic-interaction/__tests__/use-cases/staged-generation/fixtures",
);
const yamlPath = path.join(fixturesDir, "krakowski-portal.yaml");
const looseMdPath = path.join(fixturesDir, "krakowski-portal-loose.md");

test('detectInputMode("") returns "description"', () => {
  assert.strictEqual(detectInputMode(""), "description");
});

test('detectInputMode("Build a SaaS app") returns "description"', () => {
  assert.strictEqual(detectInputMode("Build a SaaS app"), "description");
});

test('detectInputMode(krakowskiYaml) returns "structured-config"', () => {
  const yaml = fs.readFileSync(yamlPath, "utf-8");
  assert.strictEqual(detectInputMode(yaml), "structured-config");
});

test('detectInputMode("bounded_contexts: []") returns "description" (empty array)', () => {
  assert.strictEqual(detectInputMode("bounded_contexts: []"), "description");
});

test('detectInputMode("{{ invalid }}") returns "description" (no throw)', () => {
  assert.strictEqual(detectInputMode("{{ invalid }}"), "description");
});

test('detectInputMode(looseMd) returns "semi-structured"', () => {
  const looseMd = fs.readFileSync(looseMdPath, "utf-8");
  assert.strictEqual(detectInputMode(looseMd), "semi-structured");
});

test('detectInputMode("This app has aggregates") returns "description" (1 hint)', () => {
  assert.strictEqual(detectInputMode("This app has aggregates"), "description");
});

test('detectInputMode("# Bounded Contexts\\n- aggregates: Foo") returns "semi-structured" (2 hints)', () => {
  assert.strictEqual(
    detectInputMode("# Bounded Contexts\n- aggregates: Foo"),
    "semi-structured",
  );
});

test('detectInputMode: pseudo-YAML with TS method signatures routes to "structured-config" (recovery)', () => {
  // Not valid YAML (the unquoted colons in the method signature make js-yaml
  // throw). Before recovery this fell to the hint path → "semi-structured" → the
  // lossy LLM conversion. sanitizePseudoYaml quotes it so the structured-config
  // path is reached instead.
  const pseudoYaml = `bounded_contexts:
  - name: Orders
    ports:
      primary:
        - name: OrderPort
          methods:
            - placeOrder(cmd: PlaceOrder): Promise<OrderId>
`;
  assert.strictEqual(detectInputMode(pseudoYaml), "structured-config");
});

test('detectInputMode: multi-document YAML with `---` separators routes to "structured-config"', () => {
  const multiDocYaml = `version: "1.0"
project: krakowski-portal
---
apps:
  - name: portal-web
    framework: nextjs
---
bounded_contexts:
  - name: IdentityAccess
    type: core
    responsibility: "Auth"
---
use_cases:
  IdentityAccess:
    - name: RegisterUser
`;
  assert.strictEqual(detectInputMode(multiDocYaml), "structured-config");
});

test('detectInputMode: Hexagen manifest dialect (contexts: + top-level ports/adapters) routes to "structured-config"', () => {
  // Previously fell to the hint path → "semi-structured" → the lossy LLM
  // conversion, even though mapManifestDialect imports it deterministically
  // (the alvaro-ai production failure). The shared isManifestDialect predicate
  // keeps this routing in lockstep with the server-side mapping.
  const manifestDialect = `name: alvaro-ai
displayName: Alvaro AI
contexts:
  - name: ImageDomain
    plane: Core
    path: packages/core/image-domain
  - name: Types
    plane: SharedKernel
    path: packages/shared/types
ports:
  - name: UpscalePort
    path: packages/core/image-domain/src/ports/upscale.port.ts
adapters:
  - name: RealESRGANAdapter
    implements: UpscalePort
    context: RealESRGANAdapter
`;
  assert.strictEqual(detectInputMode(manifestDialect), "structured-config");
});

test("detectInputMode: a contexts: list of bare strings is NOT the manifest dialect", () => {
  // Named objects are required; a string list is some other authoring style
  // and keeps its heuristic routing.
  const notDialect = `contexts:
  - Orders
  - Billing
`;
  assert.notStrictEqual(detectInputMode(notDialect), "structured-config");
});

/** Six lists, each holding ten aliases of the one before: a million values. */
const aliasExpansion = [
  "l0: &l0 [x, x, x, x, x, x, x, x, x, x]",
  ...[1, 2, 3, 4, 5].map(
    (n) =>
      `l${n}: &l${n} [${Array(10)
        .fill(`*l${n - 1}`)
        .join(", ")}]`,
  ),
].join("\n");

/** Small once merged, but the same 500 keys are copied 500 times on the way. */
const repeatedMerge = [
  `base: &base {${Array.from({ length: 500 }, (_, i) => `k${i}: 1`).join(", ")}}`,
  `merged: { <<: [${Array(500).fill("*base").join(", ")}] }`,
].join("\n");

function assertLeftToServer(content: string) {
  // Compared first: a failing assertion would otherwise print the whole value.
  const unread = parseMultiDocYaml(content) === null;
  assert.ok(unread, "expected parseMultiDocYaml to answer null");
  assert.strictEqual(detectInputMode(content), "structured-config");
}

test(
  "text over the alias limit is left to the server and not converted",
  { timeout: 2_000 },
  () => {
    assertLeftToServer(aliasExpansion);
    assertLeftToServer(`version: "1.0"\n---\n${aliasExpansion}`);
    // Not valid YAML until the recovery pass quotes the method signature.
    assertLeftToServer(
      `${aliasExpansion}\nmethods:\n  - place(cmd: Place): Promise<Id>\n`,
    );
  },
);

test(
  "text over the alias limit through merge keys is stopped while it is read",
  { timeout: 2_000 },
  () => {
    assertLeftToServer(repeatedMerge);
  },
);

test("text nested past the limit is left to the server and not converted", () => {
  const lists = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
  assert.notStrictEqual(parseMultiDocYaml(`a: ${lists(99)}`), null);
  assertLeftToServer(`a: ${lists(100)}`);
  // JSON is read by another parser and has the same limit.
  assert.strictEqual(
    detectInputMode(`{"a": ${lists(100)}}`),
    "structured-config",
  );
});

test("ordinary aliases are read as before", () => {
  const content = `defaults: &defaults
  type: core
owner: &owner Sales
bounded_contexts:
  - <<: *defaults
    name: *owner
`;
  assert.deepStrictEqual(parseMultiDocYaml(content), {
    defaults: { type: "core" },
    owner: "Sales",
    bounded_contexts: [{ type: "core", name: "Sales" }],
  });
  assert.strictEqual(detectInputMode(content), "structured-config");
});

test("a key named like a built-in member is merged", () => {
  const content = `constructor: first
---
bounded_contexts:
  - name: Orders
---
toString: second
`;
  assert.deepStrictEqual(parseMultiDocYaml(content), {
    constructor: "first",
    bounded_contexts: [{ name: "Orders" }],
    toString: "second",
  });
  assert.strictEqual(detectInputMode(content), "structured-config");
});

test(
  "documents over the limit only together are left to the server",
  { timeout: 2_000 },
  () => {
    // Five lists, each holding ten aliases of the one before: under the limit
    // in one document, over it in two.
    const section = (key: string) =>
      [
        `${key}:`,
        `  l0: &l0 [x, x, x, x, x, x, x, x, x, x]`,
        ...[1, 2, 3, 4].map(
          (n) =>
            `  l${n}: &l${n} [${Array(10)
              .fill(`*l${n - 1}`)
              .join(", ")}]`,
        ),
      ].join("\n");
    assert.notStrictEqual(parseMultiDocYaml(section("aggregates")), null);
    assertLeftToServer(`${section("aggregates")}\n---\n${section("entities")}`);
  },
);
