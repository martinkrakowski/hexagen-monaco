import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runOntologyGenerate } from "../../../src/commands/ontology/generate.js";
import {
  checkOntologyOutput,
  describeOntologyCheck,
} from "../../../src/commands/sync/ontology-check.js";
import type { Manifest } from "../../../src/types/manifest.js";

const OUT = "packages/db/src/generated";
const SOURCE = `schema_version: "1.0"
access:
  roles:
    owner: [general]
entities:
  - name: Customer
    bounded_context: intake
    sensitivity_group: general
    identity_keys: [email]
    provenance: [seed]
    properties:
      id: { type: uuid }
      email: { type: string }
links: []
kinetic_actions: []
`;
const MANIFEST = `system: acme-app
bounded_contexts:
  - name: intake
    type: core
ontology:
  source: .architecture/ontology.yaml
  out_dir: ${OUT}
`;

const withOntology = (source: string, outDir: string): Manifest => ({
  bounded_contexts: [{ name: "intake", type: "core" }],
  ontology: { source, out_dir: outDir },
});
const manifest = withOntology(".architecture/ontology.yaml", OUT);

let root: string;
const at = (rel: string): string => path.join(root, rel);

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-ontology-check-")),
  );
  await fs.mkdir(at(".architecture"));
  await fs.writeFile(at(".architecture/manifest.yaml"), MANIFEST);
  await fs.writeFile(at(".architecture/ontology.yaml"), SOURCE);
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

describe("checkOntologyOutput", () => {
  it("is null without the manifest key", async () => {
    expect(
      await checkOntologyOutput(root, { bounded_contexts: [] }),
    ).toBeNull();
  });

  it("does not read a generated file above 64 MiB", async () => {
    await runOntologyGenerate({ root });
    // Grown without writing the bytes.
    await fs.truncate(at(`${OUT}/rls.sql`), 64 * 1024 * 1024 + 1);
    const check = await checkOntologyOutput(root, manifest);
    expect(check?.status).toBe("could-not-run");
    expect(check?.reason).toContain("[BOUNDS_EXCEEDED]");
    expect(check?.reason).toContain("larger than 67108864 bytes");
  });

  it("calls every file missing before the first generate, and converges after it", async () => {
    const before = await checkOntologyOutput(root, manifest);
    expect(before).toEqual({
      status: "drift",
      files: ["contracts.ts", "rls.sql", "schema.ts", "verify.ts"].map(
        (name) => ({
          path: `${OUT}/${name}`,
          kind: "missing",
        }),
      ),
      reason: null,
    });
    expect(describeOntologyCheck(before!)).toContain(
      "Run `hexagen ontology generate`",
    );
    await expect(fs.lstat(at("packages"))).rejects.toThrow();

    expect((await runOntologyGenerate({ root })).exitCode).toBe(0);
    const after = await checkOntologyOutput(root, manifest);
    expect(after).toEqual({ status: "converged", files: [], reason: null });
    expect(describeOntologyCheck(after!)).toBeNull();
  });

  it("names a missing and a modified file, and --only leaves out the rest", async () => {
    await runOntologyGenerate({ root });
    await fs.rm(at(`${OUT}/rls.sql`));
    await fs.appendFile(at(`${OUT}/schema.ts`), "// edited\n");
    const check = await checkOntologyOutput(root, manifest);
    expect(check?.files).toEqual([
      { path: `${OUT}/rls.sql`, kind: "missing" },
      { path: `${OUT}/schema.ts`, kind: "modified" },
    ]);
    const scoped = await checkOntologyOutput(root, manifest, [
      `${OUT}/schema.ts`,
    ]);
    expect(scoped?.files.map((file) => file.kind)).toEqual(["modified"]);
    const elsewhere = await checkOntologyOutput(root, manifest, ["apps"]);
    expect(elsewhere?.status).toBe("converged");
  });

  it("a changed source makes the generated files drift", async () => {
    await runOntologyGenerate({ root });
    await fs.writeFile(
      at(".architecture/ontology.yaml"),
      SOURCE.replace(
        "email: { type: string }",
        "$&\n      age: { type: number }",
      ),
    );
    expect((await checkOntologyOutput(root, manifest))?.status).toBe("drift");
  });

  it.each([
    ["before the first generate", false],
    ["after it", true],
  ])("a refused source is could-not-run %s", async (_name, generated) => {
    if (generated) await runOntologyGenerate({ root });
    await fs.writeFile(at(".architecture/ontology.yaml"), "a: [");
    const check = await checkOntologyOutput(root, manifest);
    expect(check?.status).toBe("could-not-run");
    expect(check?.reason).toContain("[MALFORMED_ONTOLOGY]");
    expect(describeOntologyCheck(check!)).toContain("could not run");
  });

  it.each([
    ["out_dir", withOntology(".architecture/ontology.yaml", "../outside")],
    ["source", withOntology("../ontology.yaml", OUT)],
  ])(
    "a path in %s that leaves the workspace is could-not-run",
    async (key, bad) => {
      const check = await checkOntologyOutput(root, bad);
      expect(check?.status).toBe("could-not-run");
      expect(check?.reason).toContain(`ontology.${key}`);
    },
  );
});
