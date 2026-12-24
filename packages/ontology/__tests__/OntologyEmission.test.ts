import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkOntologyDiskDrift,
  emitOntologyFromDisk,
  isGeneratedOntologyFile,
  ONTOLOGY_GENERATED_MARKER,
} from "../src/index.js";

const SOURCE = fileURLToPath(
  new URL("./fixtures/customer-project.ontology.json", import.meta.url),
);
const knownBoundedContexts = new Set(["intake", "projects", "billing"]);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ontology-emission-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("emitOntologyFromDisk", () => {
  it("returns the files the disk drift check then calls converged", async () => {
    const emitted = await emitOntologyFromDisk({
      ontologyPath: SOURCE,
      knownBoundedContexts,
    });
    if (!emitted.success) throw emitted.error;
    expect(emitted.value.map((file) => file.path)).toEqual([
      "contracts.ts",
      "rls.sql",
      "schema.ts",
      "verify.ts",
    ]);
    for (const file of emitted.value) {
      await writeFile(path.join(dir, file.path), file.content);
    }
    const report = await checkOntologyDiskDrift({
      ontologyPath: SOURCE,
      outDir: dir,
      knownBoundedContexts,
    });
    expect(report).toMatchObject({
      success: true,
      value: { status: "converged" },
    });
  });

  it.each([
    ["an empty path", "", "MALFORMED_ONTOLOGY"],
    ["a missing source", "/nonexistent/ontology.yaml", "MALFORMED_ONTOLOGY"],
  ])("refuses %s with a typed error", async (_name, ontologyPath, code) => {
    const emitted = await emitOntologyFromDisk({
      ontologyPath,
      knownBoundedContexts,
    });
    expect(emitted).toMatchObject({ success: false, error: { code } });
  });

  it("refuses a context the caller does not know", async () => {
    const emitted = await emitOntologyFromDisk({
      ontologyPath: SOURCE,
      knownBoundedContexts: new Set(["intake"]),
    });
    expect(emitted.success).toBe(false);
  });
});

describe("isGeneratedOntologyFile", () => {
  it("recognises every file of the default emitter", async () => {
    const emitted = await emitOntologyFromDisk({
      ontologyPath: SOURCE,
      knownBoundedContexts,
    });
    if (!emitted.success) throw emitted.error;
    for (const file of emitted.value) {
      expect(isGeneratedOntologyFile(file.content), file.path).toBe(true);
    }
  });

  it("does not take a mention of the marker for the generated comment", () => {
    for (const content of [
      "",
      "export const mine = 1;\n",
      `// mine\n// ${ONTOLOGY_GENERATED_MARKER} Emitter\n`,
      `// not ${ONTOLOGY_GENERATED_MARKER} Emitter\n`,
    ]) {
      expect(isGeneratedOntologyFile(content), content).toBe(false);
    }
  });
});
