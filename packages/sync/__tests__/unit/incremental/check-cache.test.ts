// check-cache.test.ts – hostile-input + fail-closed contract of the
// `sync --check` input-hash cache (issue #907, dispatch §3 + §5).
//
// Every case below pins ONE direction: any anomaly in the on-disk cache —
// truncated/invalid JSON, oversized file, symlinked path, prototype-polluting
// keys, `..` traversal, unknown generator keys, version/hash gate mismatch,
// changed or missing input/output file — DISCARDS the cache (in whole or in
// part) and forces a full re-verification. Nothing here may ever turn into a
// bogus "converged".

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import {
  CHECK_CACHE_SCHEMA_VERSION,
  GLOBAL_INPUT_UNREADABLE,
  MAX_MODULE_FILES,
  CheckCacheStore,
  cacheFilePath,
  computeGlobalInputs,
  computeManifestHash,
  isSafeRelPath,
  loadCheckCache,
  scanModuleDir,
} from "../../../src/incremental/check-cache.js";

const silentLogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  errorWithException: () => {},
};

const TOOLCHAIN = "0.0.0-test";

let fixtureRoot: string | null = null;

afterEach(async () => {
  if (fixtureRoot) {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = null;
  }
});

async function makeWorkspace(): Promise<string> {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-check-cache-"));
  await fs.mkdir(path.join(fixtureRoot, "packages", "alpha", "src"), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(fixtureRoot, "packages", "alpha", "src", "thing.ts"),
    "export const thing = 1;\n",
  );
  await fs.writeFile(
    path.join(fixtureRoot, "packages", "alpha", "src", "index.ts"),
    'export * from "./thing.js";\n',
  );
  return fixtureRoot;
}

function load(workspace: string) {
  return computeGlobalInputs(workspace).then((globalInputs) =>
    loadCheckCache({
      workspaceRoot: workspace,
      logger: silentLogger,
      toolchainVersion: TOOLCHAIN,
      manifestHash: computeManifestHash({ description: "m" }),
      globalInputs,
    }),
  );
}

describe("CheckCacheStore — record / lookup round-trip", () => {
  it("a recorded clean module is replayed while the tree is unchanged", async () => {
    const ws = await makeWorkspace();
    const store = await load(ws);
    const recorded = await store.record(ws, "alpha", {
      Barrels: {
        created: [],
        skipped: [],
        updated: [],
        deleted: [],
        unchanged: [path.join(ws, "packages", "alpha", "src", "index.ts")],
        totalOps: 0,
      },
    });
    assert.ok(recorded, "a clean module must be recordable");

    // Replay without a save/load round-trip (same-run memo).
    const entry = await store.lookup("alpha");
    assert.ok(entry);
    assert.deepEqual(Object.keys(entry.generators), ["Barrels"]);

    // And after persistence + reload.
    await store.save(ws, silentLogger, new Set(["alpha"]));
    const reloaded = await load(ws);
    const again = await reloaded.lookup("alpha");
    assert.ok(again, "a persisted clean entry must survive reload");
    assert.equal(again.generators["Barrels"]?.unchanged.length, 1);
  });

  it("refuses to record a module with planned drift or errors", async () => {
    const ws = await makeWorkspace();
    const store = await load(ws);
    const dirty = await store.record(ws, "alpha", {
      Stubs: {
        created: [path.join(ws, "packages", "alpha", "src", "new.ts")],
        skipped: [],
        updated: [],
        deleted: [],
        unchanged: [],
        totalOps: 1,
      },
    });
    assert.equal(dirty, null);
    assert.equal(await store.lookup("alpha"), null);
  });

  it("a changed input file, missing output, changed output or an extra file invalidates the entry", async () => {
    const ws = await makeWorkspace();
    const recordClean = async (): Promise<CheckCacheStore> => {
      const fresh = await load(ws);
      await fresh.record(ws, "alpha", {
        Barrels: {
          created: [],
          skipped: [],
          updated: [],
          deleted: [],
          unchanged: [path.join(ws, "packages", "alpha", "src", "index.ts")],
          totalOps: 0,
        },
      });
      return fresh;
    };
    const resetModule = async (): Promise<void> => {
      await fs.rm(path.join(ws, "packages", "alpha"), {
        recursive: true,
        force: true,
      });
      await fs.mkdir(path.join(ws, "packages", "alpha", "src"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(ws, "packages", "alpha", "src", "thing.ts"),
        "export const thing = 1;\n",
      );
      await fs.writeFile(
        path.join(ws, "packages", "alpha", "src", "index.ts"),
        'export * from "./thing.js";\n',
      );
    };

    const cases: Array<{ name: string; mutate: () => Promise<void> }> = [
      {
        name: "input changed",
        mutate: async () => {
          await fs.writeFile(
            path.join(ws, "packages", "alpha", "src", "thing.ts"),
            "export const thing = 2;\n",
          );
        },
      },
      {
        name: "output missing",
        mutate: async () => {
          await fs.rm(path.join(ws, "packages", "alpha", "src", "index.ts"));
        },
      },
      {
        name: "output changed (hand-edited generated file — the drift case)",
        mutate: async () => {
          await fs.writeFile(
            path.join(ws, "packages", "alpha", "src", "index.ts"),
            "export * from './thing.js'; // hand-edited\n",
          );
        },
      },
      {
        name: "unrecorded extra file appeared",
        mutate: async () => {
          await fs.writeFile(
            path.join(ws, "packages", "alpha", "src", "stray.ts"),
            "export const stray = 1;\n",
          );
        },
      },
      {
        name: "unrecorded extra DIRECTORY appeared (the empty legacy dir case)",
        mutate: async () => {
          await fs.mkdir(path.join(ws, "packages", "alpha", "legacy"));
        },
      },
    ];

    for (const { name, mutate } of cases) {
      // Record on a fresh store, persist, mutate, then look up through a
      // RELOADED store (lookup memoizes validation within one store/run —
      // sound for the engine's dry-run, so the test must cross the save/load
      // boundary to re-validate against the mutated tree).
      const store = await recordClean();
      await store.save(ws, silentLogger);
      await mutate();
      const reloaded = await load(ws);
      assert.equal(
        await reloaded.lookup("alpha"),
        null,
        `${name}: the entry must fail validation and force a re-run`,
      );
      await resetModule();
    }
  });
});

describe("loadCheckCache — header gates", () => {
  it("discards entries on a manifestHash mismatch", async () => {
    const ws = await makeWorkspace();
    const store = await load(ws);
    await store.record(ws, "alpha", {
      Codecs: {
        created: [],
        skipped: [],
        updated: [],
        deleted: [],
        unchanged: [],
        totalOps: 0,
      },
    });
    await store.save(ws, silentLogger);

    const mismatched = await loadCheckCache({
      workspaceRoot: ws,
      logger: silentLogger,
      toolchainVersion: TOOLCHAIN,
      manifestHash: "different-manifest",
      globalInputs: {
        "package.json": null,
        "tsconfig.base.json": null,
        "turbo.json": null,
        ".prettierrc.json": null,
      },
    });
    assert.equal(await mismatched.lookup("alpha"), null);
  });

  it("discards entries on a toolchainVersion mismatch", async () => {
    const ws = await makeWorkspace();
    const store = await load(ws);
    await store.record(ws, "alpha", {
      Codecs: {
        created: [],
        skipped: [],
        updated: [],
        deleted: [],
        unchanged: [],
        totalOps: 0,
      },
    });
    await store.save(ws, silentLogger);

    const mismatched = await loadCheckCache({
      workspaceRoot: ws,
      logger: silentLogger,
      toolchainVersion: "9.9.9-other",
      manifestHash: computeManifestHash({ description: "m" }),
      globalInputs: {
        "package.json": null,
        "tsconfig.base.json": null,
        "turbo.json": null,
        ".prettierrc.json": null,
      },
    });
    assert.equal(await mismatched.lookup("alpha"), null);
  });

  it("discards entries when a global input changed", async () => {
    const ws = await makeWorkspace();
    const store = await load(ws);
    await store.record(ws, "alpha", {
      Codecs: {
        created: [],
        skipped: [],
        updated: [],
        deleted: [],
        unchanged: [],
        totalOps: 0,
      },
    });
    await store.save(ws, silentLogger);

    await fs.writeFile(path.join(ws, "package.json"), '{"name":"changed"}\n');
    const after = await load(ws);
    assert.equal(await after.lookup("alpha"), null);
  });
});

describe("loadCheckCache — hostile on-disk cache", () => {
  const MH = computeManifestHash({ description: "m" });
  const HEADER = {
    schemaVersion: CHECK_CACHE_SCHEMA_VERSION,
    toolchainVersion: TOOLCHAIN,
    manifestHash: MH,
    globalInputs: {
      "package.json": null,
      "tsconfig.base.json": null,
      "turbo.json": null,
      ".prettierrc.json": null,
    },
  };

  async function writeRaw(ws: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(cacheFilePath(ws)), { recursive: true });
    await fs.writeFile(cacheFilePath(ws), content, "utf8");
  }

  it("truncated / invalid JSON is discarded, not crashed on", async () => {
    const ws = await makeWorkspace();
    await writeRaw(ws, '{"schemaVersion": 1, "mod');
    const store = await load(ws);
    assert.equal(await store.lookup("alpha"), null);
  });

  it("a non-object cache (array, string, null) is discarded", async () => {
    for (const raw of ["[]", '"x"', "null", "42"]) {
      const ws = await makeWorkspace();
      await writeRaw(ws, raw);
      const store = await load(ws);
      assert.equal(await store.lookup("alpha"), null, raw);
    }
  });

  it("an oversized cache file is discarded before parsing", async () => {
    const ws = await makeWorkspace();
    const padding = "x".repeat(5 * 1024 * 1024);
    await writeRaw(
      ws,
      `{"schemaVersion":1,"toolchainVersion":"${TOOLCHAIN}","pad":"${padding}"}`,
    );
    const store = await load(ws);
    assert.equal(await store.lookup("alpha"), null);
  });

  it("a symlinked cache path is never followed", async () => {
    const ws = await makeWorkspace();
    const target = path.join(ws, "real-cache.json");
    await writeRaw(ws, "{}");
    await fs.rename(cacheFilePath(ws), target);
    await fs.symlink(target, cacheFilePath(ws));
    const store = await load(ws);
    assert.equal(await store.lookup("alpha"), null);
  });

  it("__proto__ keys in the persisted JSON are refused (raw strings, since object literals would SET the prototype instead of writing the key)", async () => {
    const goodModule = '{"outputs":{},"inputs":{},"generators":{}}';
    const GI =
      '"globalInputs":{"package.json":null,"tsconfig.base.json":null,"turbo.json":null,".prettierrc.json":null}';
    const cases: string[] = [
      // top-level __proto__ key
      `{"schemaVersion":1,"__proto__":{"x":1}}`,
      // module key is __proto__
      `{"schemaVersion":1,"toolchainVersion":"${TOOLCHAIN}","manifestHash":"${MH}",${GI},"modules":{"__proto__":${goodModule}}}`,
      // input record key is __proto__
      `{"schemaVersion":1,"toolchainVersion":"${TOOLCHAIN}","manifestHash":"${MH}",${GI},"modules":{"alpha":{"outputs":{},"inputs":{"__proto__":{"kind":"dir","hash":null}},"generators":{}}}}`,
      // generator key is constructor
      `{"schemaVersion":1,"toolchainVersion":"${TOOLCHAIN}","manifestHash":"${MH}",${GI},"modules":{"alpha":{"outputs":{},"inputs":{},"generators":{"constructor":{"unchanged":[],"skipped":[]}}}}}`,
      // a "constructor" key must not become a handle onto Object.prototype
      `{"schemaVersion":1,"toolchainVersion":"${TOOLCHAIN}","manifestHash":"${MH}","globalInputs":{"constructor":null,"package.json":null,"tsconfig.base.json":null,"turbo.json":null,".prettierrc.json":null},"modules":{}}`,
    ];
    for (const raw of cases) {
      const ws = await makeWorkspace();
      await writeRaw(ws, raw);
      const store = await load(ws);
      assert.equal(await store.lookup("alpha"), null, raw);
    }
  });

  it("`..` traversal and absolute paths in cached paths are refused", async () => {
    const ws = await makeWorkspace();
    await writeRaw(
      ws,
      JSON.stringify({
        ...HEADER,
        manifestHash: computeManifestHash({ description: "m" }),
        modules: {
          alpha: {
            outputs: {},
            inputs: {
              "../../../etc/passwd": { kind: "file", hash: "a".repeat(64) },
            },
            generators: {},
          },
        },
      }),
    );
    const store = await load(ws);
    assert.equal(await store.lookup("alpha"), null);
  });

  it("an unknown generator key in a bucket is refused", async () => {
    const ws = await makeWorkspace();
    await writeRaw(
      ws,
      JSON.stringify({
        ...HEADER,
        manifestHash: computeManifestHash({ description: "m" }),
        modules: {
          alpha: {
            outputs: {},
            inputs: {},
            generators: { NotARealGenerator: { unchanged: [], skipped: [] } },
          },
        },
      }),
    );
    const store = await load(ws);
    assert.equal(await store.lookup("alpha"), null);
  });

  it("a non-hex or wrong-length hash is refused", async () => {
    const ws = await makeWorkspace();
    await writeRaw(ws, JSON.stringify({ ...HEADER, manifestHash: "nothex" }));
    const store = await load(ws);
    assert.equal(await store.lookup("alpha"), null);
  });
});

describe("scanModuleDir / isSafeRelPath helpers", () => {
  it("excludes build-artifact directories and tsbuildinfo files", async () => {
    const ws = await makeWorkspace();
    await fs.mkdir(path.join(ws, "packages", "alpha", "dist"), {
      recursive: true,
    });
    await fs.writeFile(path.join(ws, "packages", "alpha", "dist", "a.js"), "x");
    await fs.writeFile(
      path.join(ws, "packages", "alpha", "tsconfig.tsbuildinfo"),
      "{}",
    );
    const scanned = await scanModuleDir(ws, "alpha");
    assert.ok("packages/alpha/src/thing.ts" in scanned.records);
    assert.ok(!("packages/alpha/dist/a.js" in scanned.records));
    assert.ok(!("packages/alpha/tsconfig.tsbuildinfo" in scanned.records));
    assert.equal(scanned.complete, true);
  });

  it("isSafeRelPath rejects traversal, absolute and control-character paths", () => {
    for (const bad of [
      "",
      "/abs",
      "C:\\x",
      "../up",
      "a/../b",
      "a//b",
      "./a",
      "a\0b",
      "a\nb",
      "__proto__",
      "a/__proto__/b",
    ]) {
      assert.equal(isSafeRelPath(bad), false, bad);
    }
    for (const good of ["src/index.ts", "packages/alpha/src/x.ts", "a.b-c/d.ts"])
      assert.equal(isSafeRelPath(good), true, good);
  });

  it("save prunes modules that are no longer bounded contexts", async () => {
    const ws = await makeWorkspace();
    const store = await load(ws);
    await store.record(ws, "alpha", {
      Codecs: {
        created: [],
        skipped: [],
        updated: [],
        deleted: [],
        unchanged: [],
        totalOps: 0,
      },
    });
    await store.save(ws, silentLogger, new Set(["beta"]));
    const reloaded = await load(ws);
    assert.equal(await reloaded.lookup("alpha"), null);
  });

  it("computeGlobalInputs hashes present files and nulls absent ones", async () => {
    const ws = await makeWorkspace();
    const inputs = await computeGlobalInputs(ws);
    assert.equal(inputs["package.json"], null);
    assert.equal(inputs["tsconfig.base.json"], null);
    const store = new CheckCacheStore(
      {
        schemaVersion: CHECK_CACHE_SCHEMA_VERSION,
        toolchainVersion: TOOLCHAIN,
        manifestHash: "x",
        globalInputs: inputs,
        modules: {},
      },
      ws,
    );
    assert.ok(store);
  });

  it("a global input that exists but is UNREADABLE is never treated as absent (FIX 2)", async () => {
    const ws = await makeWorkspace();
    // A directory named like a config file: reading it fails with EISDIR —
    // a read ERROR, not absence.
    await fs.rm(path.join(ws, "turbo.json"), { force: true });
    await fs.mkdir(path.join(ws, "turbo.json"));
    const inputs = await computeGlobalInputs(ws);
    assert.equal(inputs["turbo.json"], GLOBAL_INPUT_UNREADABLE);
    assert.notEqual(inputs["turbo.json"], null);

    // The sentinel can never satisfy the header gate: record + save with the
    // file absent, then make it unreadable — the reloaded store must discard
    // everything instead of matching "absent".
    const store = await load(ws);
    await store.record(ws, "alpha", {
      Codecs: {
        created: [],
        skipped: [],
        updated: [],
        deleted: [],
        unchanged: [],
        totalOps: 0,
      },
    });
    await store.save(ws, silentLogger);
    await fs.rm(path.join(ws, "turbo.json"), { recursive: true, force: true });
    await fs.mkdir(path.join(ws, "turbo.json"));
    const reloaded = await load(ws);
    assert.equal(
      await reloaded.lookup("alpha"),
      null,
      "an unreadable global input must fail the header gate and force a full check",
    );
  });
});

describe("scanModuleDir incompleteness is uncacheable (FIX 1)", () => {
  it("a walk truncated at MAX_MODULE_FILES flags itself incomplete and record refuses it", async () => {
    const ws = await makeWorkspace();
    // Push the module past the per-module walk budget with flat files.
    const extra = MAX_MODULE_FILES + 1 - 3; // 3 entries already in the fixture
    const dir = path.join(ws, "packages", "alpha", "bulk");
    await fs.mkdir(dir, { recursive: true });
    for (let i = 0; i < extra; i += 500) {
      await Promise.all(
        Array.from({ length: Math.min(500, extra - i) }, (_, k) =>
          fs.writeFile(path.join(dir, `f${i + k}.ts`), "x\n"),
        ),
      );
    }

    const scan = await scanModuleDir(ws, "alpha");
    assert.equal(
      scan.complete,
      false,
      "a scan truncated at the file budget must be flagged incomplete",
    );
    assert.ok(Object.keys(scan.records).length <= MAX_MODULE_FILES);

    const store = await load(ws);
    const recorded = await store.record(ws, "alpha", {
      Barrels: {
        created: [],
        skipped: [],
        updated: [],
        deleted: [],
        unchanged: [path.join(ws, "packages", "alpha", "src", "index.ts")],
        totalOps: 0,
      },
    });
    assert.equal(
      recorded,
      null,
      "record must refuse an incomplete scan — it can never be cached",
    );
    assert.equal(await store.lookup("alpha"), null);
  });
});

describe("CheckCacheStore.record merges generator buckets (FIX 3)", () => {
  it("a second record call for the same module keeps the first call's buckets", async () => {
    const ws = await makeWorkspace();
    const store = await load(ws);
    const core = await store.record(ws, "alpha", {
      Barrels: {
        created: [],
        skipped: [path.join(ws, "packages", "alpha", "src", "thing.ts")],
        updated: [],
        deleted: [],
        unchanged: [path.join(ws, "packages", "alpha", "src", "index.ts")],
        totalOps: 0,
      },
    });
    assert.ok(core, "the core record must succeed");
    const codecTests = await store.record(ws, "alpha", {
      CodecTests: {
        created: [],
        skipped: [],
        updated: [],
        deleted: [],
        unchanged: [],
        totalOps: 0,
      },
    });
    assert.ok(codecTests, "the CodecTests record must succeed");

    // Same-run view AND the persisted shape: the entry must carry BOTH the
    // core buckets and CodecTests — an overwrite would strand the core
    // generators into a permanent warm-cache re-run.
    const entry = await store.lookup("alpha");
    assert.ok(entry);
    assert.deepEqual(Object.keys(entry.generators).sort(), [
      "Barrels",
      "CodecTests",
    ]);
    assert.equal(entry.generators["Barrels"]?.unchanged.length, 1);

    await store.save(ws, silentLogger);
    const reloaded = await load(ws);
    const persisted = await reloaded.lookup("alpha");
    assert.ok(persisted);
    assert.deepEqual(Object.keys(persisted.generators).sort(), [
      "Barrels",
      "CodecTests",
    ]);
    // The bucket's output must still validate against the merged outputs map.
    assert.equal(
      persisted.generators["Barrels"]?.unchanged[0],
      "packages/alpha/src/index.ts",
    );
    assert.ok(persisted.outputs["packages/alpha/src/index.ts"]);
  });
});
