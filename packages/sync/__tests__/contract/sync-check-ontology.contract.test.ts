/**
 * `sync --check` over the generated ontology files, from the built CLI: exit
 * code, message and JSON line for each outcome, and no trace of it in a project
 * without the manifest key.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  assertBuiltArtifactsPresent,
  cleanupFixture,
  createPublishedLayoutFixture,
  describeResult,
  EXIT_ZERO_STUB,
  runHexagen,
  VALID_MANIFEST,
  writeBinStub,
  type ContractFixture,
  type RunResult,
} from "../helpers/published-layout.js";

const OUT = "packages/shared/ontology";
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

describe("sync --check with an ontology (built CLI)", () => {
  let fix: ContractFixture;
  const at = (rel: string): string => path.join(fix.root, rel);
  const check = (...args: string[]): Promise<RunResult> =>
    runHexagen(fix, ["sync", "--check", "--allow-dirty", ...args]);
  const json = async (): Promise<{
    code: number;
    line: Record<string, unknown>;
  }> => {
    const run = await check("--json");
    return { code: run.code, line: JSON.parse(run.stdout) };
  };

  beforeAll(async () => {
    await assertBuiltArtifactsPresent();
    fix = await createPublishedLayoutFixture(
      VALID_MANIFEST,
      "hexagen-oncheck-",
    );
    await writeBinStub(at("node_modules/.bin"), "turbo", EXIT_ZERO_STUB);
    execFileSync("git", ["init", "-q"], { cwd: fix.root });
    const sync = await runHexagen(fix, [
      "sync",
      "--force-root",
      "--allow-dirty",
      "--trust",
    ]);
    assert.equal(sync.code, 0, describeResult(sync));
  });
  afterAll(() => cleanupFixture(fix.root));

  it("without the key: converged, `ontology` null, and no mention of it", async () => {
    const plain = await check();
    assert.equal(plain.code, 0, describeResult(plain));
    assert.doesNotMatch(plain.stdout + plain.stderr, /ontology/i);
    const { code, line } = await json();
    assert.equal(code, 0);
    assert.equal(line.ontology, null);
  });

  it("with the key: missing, converged, modified and refused", async () => {
    await fs.writeFile(at(".architecture/manifest.yaml"), MANIFEST);
    await fs.writeFile(at(".architecture/ontology.yaml"), ONTOLOGY);

    const missing = await check();
    assert.equal(missing.code, 1, describeResult(missing));
    assert.match(missing.stderr, new RegExp(`${OUT}/schema.ts \\(missing\\)`));
    assert.match(missing.stderr, /hexagen ontology generate/);

    const generate = await runHexagen(fix, ["ontology", "generate"]);
    assert.equal(generate.code, 0, describeResult(generate));
    const converged = await json();
    assert.equal(converged.code, 0, JSON.stringify(converged.line));
    assert.equal(converged.line.status, "converged");

    await fs.appendFile(at(`${OUT}/schema.ts`), "// edited\n");
    const modified = await json();
    assert.equal(modified.code, 1);
    assert.equal(modified.line.status, "drift");
    assert.deepEqual(modified.line.files, []);
    assert.equal((modified.line.pending as { total: number }).total, 0);
    assert.deepEqual(modified.line.ontology, {
      status: "drift",
      files: [{ path: `${OUT}/schema.ts`, kind: "modified" }],
      reason: null,
    });

    await fs.writeFile(at(".architecture/ontology.yaml"), "a: [");
    const refused = await json();
    assert.equal(refused.code, 1);
    assert.equal(refused.line.status, "could-not-run");
    assert.match(
      refused.line.reason as string,
      /^ontology: \[MALFORMED_ONTOLOGY\]/,
    );
  });

  it("a plain sync says it does not generate these files", async () => {
    const run = await runHexagen(fix, ["sync", "--dry-run", "--allow-dirty"]);
    assert.equal(run.code, 0, describeResult(run));
    assert.match(run.stdout, /run `hexagen ontology generate` to write it/);
  });
});
