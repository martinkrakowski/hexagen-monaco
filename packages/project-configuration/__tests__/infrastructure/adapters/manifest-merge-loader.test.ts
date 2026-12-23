import assert from "node:assert/strict";
import { describe, it, afterEach } from "vitest";
import { mkdir, truncate, writeFile, rm } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  isIndexManifest,
  mergeSplitManifest,
} from "../../../src/infrastructure/adapters/manifest-merge-loader.js";
import { PortContractValidationError } from "../../../src/domain/model/manifest-schema/port-contract-schema.js";

describe("isIndexManifest", () => {
  it("returns true for valid index manifest with version 2.0 and bounded_contexts with .file", () => {
    const parsed = {
      version: "2.0",
      system: "test-system",
      bounded_contexts: [
        {
          name: "my-context",
          type: "core",
          file: "contexts/core/my-context/context.yaml",
        },
      ],
    };
    assert.strictEqual(isIndexManifest(parsed), true);
  });

  it("returns false for monolithic manifest with bounded_contexts containing .layers", () => {
    const parsed = {
      bounded_contexts: [
        {
          name: "my-context",
          type: "core",
          description: "Test",
          layers: { domain: { entities: ["TestEntity"] } },
        },
      ],
    };
    assert.strictEqual(isIndexManifest(parsed), false);
  });

  it("returns false for null input", () => {
    assert.strictEqual(isIndexManifest(null), false);
  });

  it("returns false for non-object input", () => {
    assert.strictEqual(isIndexManifest("string"), false);
    assert.strictEqual(isIndexManifest(42), false);
    assert.strictEqual(isIndexManifest(true), false);
  });

  it("returns false when version is not 2.0", () => {
    const parsed = {
      version: "1.0",
      bounded_contexts: [
        {
          name: "my-context",
          type: "core",
          file: "contexts/core/my-context/context.yaml",
        },
      ],
    };
    assert.strictEqual(isIndexManifest(parsed), false);
  });

  it("returns false when bounded_contexts is missing", () => {
    const parsed = { version: "2.0" };
    assert.strictEqual(isIndexManifest(parsed), false);
  });

  it("returns false when bounded_contexts entries have no .file property", () => {
    const parsed = {
      version: "2.0",
      bounded_contexts: [{ name: "my-context", type: "core" }],
    };
    assert.strictEqual(isIndexManifest(parsed), false);
  });
});

describe("mergeSplitManifest", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  async function setupDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "mml-test-"));
    tmpDir = dir;
    return dir;
  }

  it("loads a monolithic manifest.yaml as passthrough", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    await mkdir(archDir, { recursive: true });

    const monolithicYaml = [
      `system: test-system`,
      `scope: test-scope`,
      `bounded_contexts:`,
      `  - name: my-context`,
      `    type: core`,
      `    description: A test context`,
      `    layers:`,
      `      domain:`,
      `        entities:`,
      `          - TestEntity`,
    ].join("\n");

    const manifestPath = join(archDir, "manifest.yaml");
    await writeFile(manifestPath, monolithicYaml, "utf-8");

    const result = await mergeSplitManifest(dir, manifestPath);

    assert.strictEqual(result.system, "test-system");
    assert.strictEqual(result.scope, "test-scope");
    assert.ok(Array.isArray(result.bounded_contexts));
    assert.strictEqual(result.bounded_contexts!.length, 1);
    assert.strictEqual(result.bounded_contexts![0].name, "my-context");
  });

  it("refuses a context file that is not a regular file or is too large", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    await mkdir(join(archDir, "folder"), { recursive: true });
    await writeFile(join(archDir, "large.yaml"), "");
    await truncate(join(archDir, "large.yaml"), 32 * 1024 * 1024 + 1);
    const manifestPath = join(archDir, "manifest.yaml");

    for (const [file, reason] of [
      ["folder", /Not a regular file/],
      ["large.yaml", /Larger than/],
    ] as const) {
      await writeFile(
        manifestPath,
        `system: demo\ndescription: Demo\nversion: "2.0"\nbounded_contexts:\n  - name: a\n    type: core\n    file: ${file}\n`,
      );
      await assert.rejects(mergeSplitManifest(dir, manifestPath), reason);
    }
  });

  it("merges index manifest with context files", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const contextsDir = join(archDir, "contexts", "core", "ctx-a");
    const contextsDir2 = join(archDir, "contexts", "supporting", "ctx-b");
    await mkdir(contextsDir, { recursive: true });
    await mkdir(contextsDir2, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: merge fixture`,
      `system: merge-system`,
      `scope: merge-scope`,
      `bounded_contexts:`,
      `  - name: ctx-a`,
      `    type: core`,
      `    plane: core`,
      `    status: active`,
      `    file: contexts/core/ctx-a/context.yaml`,
      `  - name: ctx-b`,
      `    type: supporting`,
      `    plane: supporting`,
      `    status: active`,
      `    file: contexts/supporting/ctx-b/context.yaml`,
    ].join("\n");

    const contextA = [
      `name: ctx-a`,
      `type: core`,
      `description: Context A`,
      `layers:`,
      `  domain:`,
      `    entities:`,
      `      - EntityA`,
      `  application:`,
      `    use_cases:`,
      `      - DoA`,
      `depends_on:`,
      `  - shared`,
    ].join("\n");

    const contextB = [
      `name: ctx-b`,
      `type: supporting`,
      `description: Context B`,
      `layers:`,
      `  infrastructure:`,
      `    adapters:`,
      `      - AdapterB`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(join(contextsDir, "context.yaml"), contextA, "utf-8");
    await writeFile(join(contextsDir2, "context.yaml"), contextB, "utf-8");

    const result = await mergeSplitManifest(
      dir,
      join(archDir, "manifest.yaml"),
    );

    assert.strictEqual(result.system, "merge-system");
    assert.strictEqual(result.scope, "merge-scope");
    assert.strictEqual(result.bounded_contexts!.length, 2);

    const ctxA = result.bounded_contexts!.find((c) => c.name === "ctx-a");
    const ctxB = result.bounded_contexts!.find((c) => c.name === "ctx-b");

    assert.ok(ctxA);
    assert.strictEqual(ctxA.type, "core");
    assert.strictEqual(ctxA.plane, "core");
    assert.strictEqual(ctxA.status, "active");
    assert.deepStrictEqual(ctxA.depends_on, ["shared"]);

    assert.ok(ctxB);
    assert.strictEqual(ctxB.type, "supporting");
    assert.strictEqual(ctxB.plane, "supporting");
  });

  it("throws when index manifest references a missing context file", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    await mkdir(archDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: missing-context fixture`,
      `system: test-system`,
      `bounded_contexts:`,
      `  - name: missing`,
      `    type: core`,
      `    file: contexts/core/missing/context.yaml`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Context file not found/);
        return true;
      },
    );
  });

  it("throws with context name when context file fails BoundedContextSchema validation", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const ctxDir = join(archDir, "contexts", "core", "bad-ctx");
    await mkdir(ctxDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: bad-context fixture`,
      `system: test-system`,
      `bounded_contexts:`,
      `  - name: bad-ctx`,
      `    type: core`,
      `    file: contexts/core/bad-ctx/context.yaml`,
    ].join("\n");

    const badContext = [
      `name: bad-ctx`,
      `type: INVALID_TYPE`,
      `description: missing required fields`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(join(ctxDir, "context.yaml"), badContext, "utf-8");

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /bad-ctx/);
        return true;
      },
    );
  });

  it("merges app entries loaded from separate files", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const appsDir = join(archDir, "apps");
    const ctxDir = join(archDir, "contexts", "core", "my-context");
    await mkdir(appsDir, { recursive: true });
    await mkdir(ctxDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: app-merge fixture`,
      `system: app-system`,
      `bounded_contexts:`,
      `  - name: my-context`,
      `    type: core`,
      `    file: contexts/core/my-context/context.yaml`,
      `apps:`,
      `  - name: web`,
      `    file: apps/web.app.yaml`,
    ].join("\n");

    const contextYaml = [
      `name: my-context`,
      `type: core`,
      `description: Test context`,
      `layers:`,
      `  domain:`,
      `    entities:`,
      `      - TestEntity`,
    ].join("\n");

    const appYaml = [`name: web`, `framework: next.js`].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(join(ctxDir, "context.yaml"), contextYaml, "utf-8");
    await writeFile(join(appsDir, "web.app.yaml"), appYaml, "utf-8");

    const result = await mergeSplitManifest(
      dir,
      join(archDir, "manifest.yaml"),
    );

    assert.ok(Array.isArray(result.apps));
    assert.strictEqual(result.apps!.length, 1);
    assert.strictEqual(
      (result.apps![0] as Record<string, unknown>).name,
      "web",
    );
    assert.strictEqual(
      (result.apps![0] as Record<string, unknown>).framework,
      "next.js",
    );
  });

  it("carries cross_context edges declared on an index manifest", async () => {
    // `IndexManifestSchema` is `.strict()` and did not declare `cross_context`,
    // so a split manifest could not legally carry an edge — which made the
    // arch-linter's `required-communication` rule unreachable for every split
    // project. This pins both halves: the schema accepts it, the merge keeps it.
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const ctxDir = join(archDir, "contexts", "core", "billing");
    await mkdir(ctxDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: cross-context fixture`,
      `bounded_contexts:`,
      `  - name: billing`,
      `    type: core`,
      `    file: contexts/core/billing/context.yaml`,
      `cross_context:`,
      `  - consumer: billing`,
      `    provider: ledger`,
      `    transport: event-bus`,
      `    events:`,
      `      - InvoiceIssued`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(
      join(ctxDir, "context.yaml"),
      [`name: billing`, `type: core`].join("\n"),
      "utf-8",
    );

    const result = await mergeSplitManifest(
      dir,
      join(archDir, "manifest.yaml"),
    );

    assert.deepStrictEqual(result.cross_context, [
      {
        consumer: "billing",
        provider: "ledger",
        transport: "event-bus",
        events: ["InvoiceIssued"],
      },
    ]);
  });

  it("fails loudly when workspace_config names a file that is not there", async () => {
    // Degrading quietly here would reproduce the original defect exactly: a
    // green load of a manifest missing its whole `monorepo`/`generator` half.
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const ctxDir = join(archDir, "contexts", "core", "billing");
    await mkdir(ctxDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: missing side-car fixture`,
      `bounded_contexts:`,
      `  - name: billing`,
      `    type: core`,
      `    file: contexts/core/billing/context.yaml`,
      `workspace_config: workspace.config.yaml`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(
      join(ctxDir, "context.yaml"),
      [`name: billing`, `type: core`].join("\n"),
      "utf-8",
    );

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Workspace config file not found/);
        return true;
      },
    );
  });

  it("merges the side-car's generator block into the merged manifest", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const ctxDir = join(archDir, "contexts", "core", "billing");
    await mkdir(ctxDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: side-car generator fixture`,
      `bounded_contexts:`,
      `  - name: billing`,
      `    type: core`,
      `    file: contexts/core/billing/context.yaml`,
      `workspace_config: workspace.config.yaml`,
    ].join("\n");

    const sideCarYaml = [
      `generator:`,
      `  name: "@hexagen-monaco/sync"`,
      `  version: 0.2.0`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(
      join(archDir, "workspace.config.yaml"),
      sideCarYaml,
      "utf-8",
    );
    await writeFile(
      join(ctxDir, "context.yaml"),
      [`name: billing`, `type: core`].join("\n"),
      "utf-8",
    );

    const result = await mergeSplitManifest(
      dir,
      join(archDir, "manifest.yaml"),
    );

    assert.deepStrictEqual(result.generator, {
      name: "@hexagen-monaco/sync",
      version: "0.2.0",
    });
  });

  it("rejects an index entry missing `file:` instead of skipping it", async () => {
    // The index branch never skips a context. `file` is required on every
    // index entry, so an entry without one fails the index parse and takes the
    // whole load down by name — it is not quietly dropped from the result.
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const ctxDir = join(archDir, "contexts", "core", "billing");
    await mkdir(ctxDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: half-pointer fixture`,
      `bounded_contexts:`,
      `  - name: billing`,
      `    type: core`,
      `    file: contexts/core/billing/context.yaml`,
      `  - name: shipping`,
      `    type: core`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(
      join(ctxDir, "context.yaml"),
      [`name: billing`, `type: core`].join("\n"),
      "utf-8",
    );

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Index manifest validation failed/);
        assert.match(err.message, /"file"/);
        return true;
      },
    );
  });

  it("never loses contexts when a flat manifest is misread as an index", async () => {
    // The merged form carries `version: '2.0'` and the context subtree is
    // passthrough, so a flat manifest whose records happen to carry a string
    // `file` key does satisfy `isIndexManifest`. Pin what that costs: the load
    // fails loudly on the records that have no pointer. It cannot return a
    // manifest with those contexts silently missing.
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    await mkdir(archDir, { recursive: true });

    const flatYaml = [
      `version: '2.0'`,
      `description: flat manifest with an incidental file key`,
      `bounded_contexts:`,
      `  - name: alpha`,
      `    type: core`,
      `    file: some/incidental/value.txt`,
      `  - name: beta`,
      `    type: core`,
      `  - name: gamma`,
      `    type: core`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), flatYaml, "utf-8");

    assert.strictEqual(
      isIndexManifest({
        version: "2.0",
        bounded_contexts: [
          { name: "alpha", type: "core", file: "some/incidental/value.txt" },
          { name: "beta", type: "core" },
        ],
      }),
      true,
    );

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Index manifest validation failed/);
        return true;
      },
    );
  });

  it("rejects a workspace_config pointer that escapes .architecture/", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const ctxDir = join(archDir, "contexts", "core", "billing");
    await mkdir(ctxDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: traversing side-car fixture`,
      `bounded_contexts:`,
      `  - name: billing`,
      `    type: core`,
      `    file: contexts/core/billing/context.yaml`,
      `workspace_config: ../../etc/passwd`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(
      join(ctxDir, "context.yaml"),
      [`name: billing`, `type: core`].join("\n"),
      "utf-8",
    );

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Path traversal detected/);
        return true;
      },
    );
  });

  it("throws on path traversal in context file reference", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    await mkdir(archDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: traversal fixture`,
      `system: traversal-test`,
      `bounded_contexts:`,
      `  - name: evil`,
      `    type: core`,
      `    file: ../../etc/passwd`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Path traversal detected/);
        return true;
      },
    );
  });

  it("throws on path traversal in app file reference", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const ctxDir = join(archDir, "contexts", "core", "my-context");
    await mkdir(ctxDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: app-traversal fixture`,
      `system: traversal-test`,
      `bounded_contexts:`,
      `  - name: my-context`,
      `    type: core`,
      `    file: contexts/core/my-context/context.yaml`,
      `apps:`,
      `  - name: evil-app`,
      `    file: ../../../etc/shadow`,
    ].join("\n");

    const contextYaml = [
      `name: my-context`,
      `type: core`,
      `description: Test context`,
      `layers:`,
      `  domain:`,
      `    entities:`,
      `      - TestEntity`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(join(ctxDir, "context.yaml"), contextYaml, "utf-8");

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Path traversal detected/);
        return true;
      },
    );
  });

  it("throws on invalid app YAML that fails AppSchema validation", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const appsDir = join(archDir, "apps");
    const ctxDir = join(archDir, "contexts", "core", "my-context");
    await mkdir(appsDir, { recursive: true });
    await mkdir(ctxDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: bad-app fixture`,
      `system: bad-app-test`,
      `bounded_contexts:`,
      `  - name: my-context`,
      `    type: core`,
      `    file: contexts/core/my-context/context.yaml`,
      `apps:`,
      `  - name: bad-app`,
      `    file: apps/bad.app.yaml`,
    ].join("\n");

    const contextYaml = [
      `name: my-context`,
      `type: core`,
      `description: Test context`,
      `layers:`,
      `  domain:`,
      `    entities:`,
      `      - TestEntity`,
    ].join("\n");

    const badAppYaml = `driver: not-a-valid-driver`;

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(join(ctxDir, "context.yaml"), contextYaml, "utf-8");
    await writeFile(join(appsDir, "bad.app.yaml"), badAppYaml, "utf-8");

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /App file.*validation failed/);
        return true;
      },
    );
  });
});

// PR-C1 (RCA #6): the schemaVersion gate runs on the RAW yaml BEFORE any
// `.strict()` zod parse — a future-toolchain manifest must fail with the
// guided message, never with zod's "unrecognized key" misdiagnosis. The
// legacy case (no schemaVersion at all) is pinned by the passthrough test
// above. This seam is shared by every reader: the `hexagen` commands via
// @hexagen/sync's loader re-export, the arch-linter via its ADR-0068 bundle.
describe("mergeSplitManifest schemaVersion gate (PR-C1)", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  async function writeManifest(yamlText: string): Promise<string> {
    tmpDir = await mkdtemp(join(tmpdir(), "mml-version-test-"));
    const archDir = join(tmpDir, ".architecture");
    await mkdir(archDir, { recursive: true });
    const manifestPath = join(archDir, "manifest.yaml");
    await writeFile(manifestPath, yamlText, "utf-8");
    return manifestPath;
  }

  it("a flat manifest stamped with the current version parses (strict schema knows the key)", async () => {
    const manifestPath = await writeManifest(
      [
        `schemaVersion: 1`,
        `system: stamped-system`,
        `bounded_contexts:`,
        `  - name: my-context`,
        `    type: core`,
      ].join("\n"),
    );

    const result = await mergeSplitManifest(tmpDir, manifestPath);
    assert.strictEqual(result.schemaVersion, 1);
    assert.strictEqual(result.system, "stamped-system");
  });

  it("an index manifest stamped with the current version parses and the merge carries the stamp", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "mml-version-test-"));
    const archDir = join(tmpDir, ".architecture");
    const ctxDir = join(archDir, "contexts", "core", "ctx-a");
    await mkdir(ctxDir, { recursive: true });
    await writeFile(
      join(archDir, "manifest.yaml"),
      [
        `schemaVersion: 1`,
        `version: '2.0'`,
        `description: stamped index`,
        `system: stamped-index`,
        `bounded_contexts:`,
        `  - name: ctx-a`,
        `    type: core`,
        `    file: contexts/core/ctx-a/context.yaml`,
      ].join("\n"),
      "utf-8",
    );
    await writeFile(
      join(ctxDir, "context.yaml"),
      [`name: ctx-a`, `type: core`, `description: Context A`].join("\n"),
      "utf-8",
    );

    const result = await mergeSplitManifest(
      tmpDir,
      join(archDir, "manifest.yaml"),
    );
    assert.strictEqual(result.schemaVersion, 1);
    assert.strictEqual(result.bounded_contexts!.length, 1);
  });

  it("a future-version FLAT manifest fails with the guided message, not a zod unrecognized-key error", async () => {
    // The unknown key is the point: without the raw-yaml gate, `.strict()`
    // would reject `some_future_key` first and misreport "too new" as
    // "malformed".
    const manifestPath = await writeManifest(
      [
        `schemaVersion: 99`,
        `some_future_key: from-a-newer-toolchain`,
        `system: future-system`,
        `bounded_contexts:`,
        `  - name: my-context`,
        `    type: core`,
      ].join("\n"),
    );

    await assert.rejects(
      () => mergeSplitManifest(tmpDir, manifestPath),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(
          err.message,
          /schemaVersion 99 is newer than this toolchain supports/,
        );
        assert.match(err.message, /@hexagen-monaco\/sync/);
        assert.doesNotMatch(err.message, /[Uu]nrecognized key/);
        return true;
      },
    );
  });

  it("a future-version INDEX manifest fails the same way (gate precedes IndexManifestSchema too)", async () => {
    const manifestPath = await writeManifest(
      [
        `schemaVersion: 99`,
        `some_future_key: from-a-newer-toolchain`,
        `version: '2.0'`,
        `description: future index`,
        `bounded_contexts:`,
        `  - name: ctx-a`,
        `    type: core`,
        `    file: contexts/core/ctx-a/context.yaml`,
      ].join("\n"),
    );

    await assert.rejects(
      () => mergeSplitManifest(tmpDir, manifestPath),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(
          err.message,
          /schemaVersion 99 is newer than this toolchain supports/,
        );
        assert.doesNotMatch(err.message, /[Uu]nrecognized key/);
        return true;
      },
    );
  });

  it("a corrupted stamp is a hard error naming the expectation", async () => {
    const manifestPath = await writeManifest(
      [
        `schemaVersion: "two"`,
        `system: corrupt-system`,
        `bounded_contexts: []`,
      ].join("\n"),
    );

    await assert.rejects(
      () => mergeSplitManifest(tmpDir, manifestPath),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /expected a positive integer/);
        return true;
      },
    );
  });
});

describe("mergeSplitManifest port-contract validation (H1)", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  async function setupDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "mml-contract-test-"));
    tmpDir = dir;
    return dir;
  }

  it("refuses duplicate field keys in a port contract during manifest load", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    await mkdir(archDir, { recursive: true });

    const manifestYaml = [
      `system: dup-system`,
      `scope: dup-scope`,
      `bounded_contexts:`,
      `  - name: ctx`,
      `    type: core`,
      `    layers:`,
      `      application:`,
      `        ports:`,
      `          out:`,
      `            - name: TypedPort`,
      `              contracts:`,
      `                request:`,
      `                  kind: object`,
      `                  exact: true`,
      `                  fields:`,
      `                    a:`,
      `                      kind: string`,
      `                      maxLength: 5`,
      `                    a:`,
      `                      kind: string`,
      `                      maxLength: 5`,
    ].join("\n");

    const manifestPath = join(archDir, "manifest.yaml");
    await writeFile(manifestPath, manifestYaml, "utf-8");

    await assert.rejects(
      () => mergeSplitManifest(dir, manifestPath),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /duplicated mapping key/);
        return true;
      },
    );
  });

  it("mergeSplitManifest refuses a port contract missing an explicit string bound with PortContractValidationError naming the port and path", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    await mkdir(archDir, { recursive: true });

    const manifestYaml = [
      `system: bound-system`,
      `scope: bound-scope`,
      `bounded_contexts:`,
      `  - name: ctx`,
      `    type: core`,
      `    layers:`,
      `      application:`,
      `        ports:`,
      `          in:`,
      `            - name: UnboundedPort`,
      `              contracts:`,
      `                request:`,
      `                  kind: string`,
    ].join("\n");

    const manifestPath = join(archDir, "manifest.yaml");
    await writeFile(manifestPath, manifestYaml, "utf-8");

    await assert.rejects(
      () => mergeSplitManifest(dir, manifestPath),
      (err: unknown) => {
        assert.ok(err instanceof PortContractValidationError);
        assert.equal(err.code, "MISSING_BOUND");
        assert.equal(err.portName, "UnboundedPort");
        assert.match(err.contractPath, /contracts\.request/);
        return true;
      },
    );
  });

  it("mergeSplitManifest accepts a port without contracts and a port with a valid contracts block", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    await mkdir(archDir, { recursive: true });

    const manifestYaml = [
      `system: ok-system`,
      `scope: ok-scope`,
      `bounded_contexts:`,
      `  - name: ctx`,
      `    type: core`,
      `    layers:`,
      `      application:`,
      `        ports:`,
      `          in:`,
      `            - PlainPort`,
      `            - name: TypedPort`,
      `              contracts:`,
      `                request:`,
      `                  kind: object`,
      `                  exact: true`,
      `                  fields:`,
      `                    id:`,
      `                      kind: integer`,
      `                      min: 0`,
    ].join("\n");

    const manifestPath = join(archDir, "manifest.yaml");
    await writeFile(manifestPath, manifestYaml, "utf-8");

    const result = await mergeSplitManifest(dir, manifestPath);
    assert.equal(result.bounded_contexts![0].name, "ctx");
  });

  it("mergeSplitManifest refuses an invalid contract in a split context file", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const contextsDir = join(archDir, "contexts", "core", "ctx-c");
    await mkdir(contextsDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: split contract fixture`,
      `system: split-bad-system`,
      `scope: split-bad-scope`,
      `bounded_contexts:`,
      `  - name: ctx-c`,
      `    type: core`,
      `    file: contexts/core/ctx-c/context.yaml`,
    ].join("\n");

    const contextYaml = [
      `name: ctx-c`,
      `type: core`,
      `layers:`,
      `  application:`,
      `    ports:`,
      `      out:`,
      `        - name: SplitBadPort`,
      `          contracts:`,
      `            request:`,
      `              kind: string`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(join(contextsDir, "context.yaml"), contextYaml, "utf-8");

    await assert.rejects(
      () => mergeSplitManifest(dir, join(archDir, "manifest.yaml")),
      (err: unknown) => {
        assert.ok(err instanceof PortContractValidationError);
        assert.equal(err.code, "MISSING_BOUND");
        assert.equal(err.portName, "SplitBadPort");
        assert.match(err.contractPath, /contracts\.request/);
        return true;
      },
    );
  });

  it("mergeSplitManifest accepts a valid contract in a split context file", async () => {
    const dir = await setupDir();
    const archDir = join(dir, ".architecture");
    const contextsDir = join(archDir, "contexts", "core", "ctx-d");
    await mkdir(contextsDir, { recursive: true });

    const indexYaml = [
      `version: '2.0'`,
      `description: split contract fixture`,
      `system: split-ok-system`,
      `scope: split-ok-scope`,
      `bounded_contexts:`,
      `  - name: ctx-d`,
      `    type: core`,
      `    file: contexts/core/ctx-d/context.yaml`,
    ].join("\n");

    const contextYaml = [
      `name: ctx-d`,
      `type: core`,
      `layers:`,
      `  application:`,
      `    ports:`,
      `      out:`,
      `        - name: SplitOkPort`,
      `          contracts:`,
      `            request:`,
      `              kind: object`,
      `              exact: true`,
      `              fields:`,
      `                id:`,
      `                  kind: integer`,
      `                  min: 0`,
    ].join("\n");

    await writeFile(join(archDir, "manifest.yaml"), indexYaml, "utf-8");
    await writeFile(join(contextsDir, "context.yaml"), contextYaml, "utf-8");

    const result = await mergeSplitManifest(
      dir,
      join(archDir, "manifest.yaml"),
    );
    assert.ok(result.bounded_contexts!.some((c) => c.name === "ctx-d"));
  });
});
