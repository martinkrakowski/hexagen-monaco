/**
 * `hexagen ontology generate` from the BUILT CLI in a published layout: the
 * fixture has no `@hexagen/*` package, so this also proves the ontology compiler
 * is inside the bundle.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  assertBuiltArtifactsPresent,
  cleanupFixture,
  createPublishedLayoutFixture,
  describeResult,
  runHexagen,
  runLint,
  VALID_MANIFEST,
  type ContractFixture,
} from "../helpers/published-layout.js";

const OUT = "packages/shared/src/generated";
const MANIFEST = `${VALID_MANIFEST}ontology:
  source: .architecture/ontology.yaml
  out_dir: ${OUT}
`;
const ONTOLOGY = `schema_version: "1.0"
access:
  roles:
    owner: [general]
entities:
  - name: Customer
    bounded_context: shared
    sensitivity_group: general
    identity_keys: [email]
    provenance: [seed]
    properties:
      id: { type: uuid }
      email: { type: string }
links: []
kinetic_actions: []
`;

describe("hexagen ontology generate (built CLI)", () => {
  let fix: ContractFixture;

  beforeAll(async () => {
    await assertBuiltArtifactsPresent();
    fix = await createPublishedLayoutFixture(MANIFEST, "hexagen-ontology-");
    await fs.writeFile(
      path.join(fix.root, ".architecture", "ontology.yaml"),
      ONTOLOGY,
    );
    // `manifest split` looks for the workspace root by its package.json.
    await fs.writeFile(
      path.join(fix.root, "package.json"),
      JSON.stringify({ name: "acme-app", workspaces: ["packages/*"] }),
    );
  });
  afterAll(() => cleanupFixture(fix.root));

  it("previews, writes, and then finds nothing to do", async () => {
    const preview = await runHexagen(fix, [
      "ontology",
      "generate",
      "--dry-run",
    ]);
    assert.equal(preview.code, 0, describeResult(preview));
    assert.match(preview.stdout, new RegExp(`would create ${OUT}/schema.ts`));
    await assert.rejects(fs.lstat(path.join(fix.root, OUT)));

    const written = await runHexagen(fix, ["ontology", "generate"]);
    assert.equal(written.code, 0, describeResult(written));
    assert.match(written.stdout, new RegExp(`created ${OUT}/schema.ts`));

    const again = await runHexagen(fix, ["ontology", "generate"]);
    assert.equal(again.code, 0, describeResult(again));
    assert.doesNotMatch(again.stdout, /created|updated/);
  });

  it("the linter accepts a manifest with the key", async () => {
    const lint = await runLint(fix);
    assert.doesNotMatch(lint.stdout + lint.stderr, /unrecognized key/i);
  });

  it("keeps the key through `manifest split`", async () => {
    const split = await runHexagen(fix, ["manifest", "split"]);
    assert.equal(split.code, 0, describeResult(split));
    const index = await fs.readFile(
      path.join(fix.root, ".architecture", "manifest.yaml"),
      "utf8",
    );
    assert.match(index, /^ontology:$/m);
    const result = await runHexagen(fix, ["ontology", "generate"]);
    assert.equal(result.code, 0, describeResult(result));
  });

  it("a usage error exits 2", async () => {
    const result = await runHexagen(fix, ["ontology", "generate", "--nope"]);
    assert.equal(result.code, 2, describeResult(result));
  });
});
