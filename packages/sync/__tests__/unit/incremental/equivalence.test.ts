// equivalence.test.ts – byte-identical output guarantee (issue #907, §2.C).
//
// On the same tree, `sync --check` (full), a warm-cache `sync --check`, and
// `sync --check --since <ref>` MUST produce identical SyncRunSummary counts,
// identical `files: DriftFile[]`, identical buildSyncCheckJson output
// (modulo timingsMs) and identical exit-relevant facts (totalOps/errors/
// manifestMissing). Fixtures cover: converged tree, deleted generated
// package.json, deleted layer barrel, extra empty barrel, drifted codec,
// drifted codec-test, and a preserved hand-written stub.
//
// The engine runs in self-regen dry-run (`--check`) mode against a temp
// workspace whose manifest lives on disk — the production shape. The tree is
// converged once with a REAL run so the generated targets exist, then each
// drift case commits its mutation so `--since HEAD` resolves a clean,
// empty diff (scoping everything to the cache-guarded path).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import { SyncEngine } from "../../../src/sync-engine.js";
import type { SyncFlags } from "../../../src/config.js";
import type { SyncRunSummary } from "../../../src/results.js";
import { buildSyncCheckJson } from "../../../src/commands/sync/check-json.js";
import {
  CHECK_CACHE_GENERATOR_KEYS,
  cacheFilePath,
} from "../../../src/incremental/check-cache.js";

const silentLogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  errorWithException: () => {},
};

const MANIFEST_YAML = `system: eq-test
scope: eq
architecture: modular-monolith
generator:
  sync:
    layers:
      domain:
        folder: src/domain
      application:
        folder: src/application
        subfolders:
          - ports/in
          - ports/out
          - use-cases
      infrastructure:
        folder: src/infrastructure
        subfolders:
          - adapters
    packageJson:
      protectedKeys:
        - scripts
    stubs:
      enabled: true
  codec:
    runtimeModule: "@fleet/shared"
bounded_contexts:
  - name: app
    type: core
    description: App context
    layers:
      domain:
        entities:
          - Invoice
      application:
        use_cases:
          - PlaceOrder
        ports:
          in:
            - name: PlaceOrder
              contracts:
                request:
                  kind: object
                  exact: true
                  fields:
                    qty:
                      kind: integer
                      min: 0
                      max: 5
  - name: shared
    type: shared-kernel
    description: Shared primitives
    layers:
      domain: {}
`;

const HAND_WRITTEN_STUB_REL =
  "packages/app/src/application/use-cases/PlaceOrder.use-case.ts";

let fixtureRoot: string | null = null;

afterEach(async () => {
  if (fixtureRoot) {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = null;
  }
});

async function createConvergedFixture(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  fixtureRoot = root;
  await fs.writeFile(
    path.join(root, "package.json"),
    `${JSON.stringify(
      { name: "eq-fixture", private: true, workspaces: ["packages/*"] },
      null,
      2,
    )}\n`,
  );
  // node_modules (the cache home) stays porcelain-invisible.
  await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n");
  await fs.mkdir(path.join(root, ".architecture"), { recursive: true });
  await fs.writeFile(
    path.join(root, ".architecture", "manifest.yaml"),
    MANIFEST_YAML,
  );
  await fs.mkdir(
    path.join(root, "packages", "app", "src", "application", "use-cases"),
    { recursive: true },
  );
  await fs.writeFile(
    path.join(root, HAND_WRITTEN_STUB_REL),
    "// hand-written — the generator must preserve this file\nexport class PlaceOrderUseCase {}\n",
  );

  // Converge with one REAL run (preflight skipped; linter bin absent →
  // non-strict warn-and-skip), then commit so --since resolves cleanly.
  await runEngine(root, { real: true });
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(
    root,
    "-c",
    "user.email=eq@test.invalid",
    "-c",
    "user.name=Eq",
    "commit",
    "-qm",
    "converged",
  );
  return root;
}

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
}

async function runEngine(
  root: string,
  opts: {
    since?: string;
    real?: boolean;
    logger?: SyncFlags["logger"];
  } = {},
): Promise<SyncRunSummary> {
  const flags: SyncFlags = {
    dryRun: !opts.real,
    force: false,
    forceRoot: false,
    allowDirty: true,
    strict: false,
    check: !opts.real,
    since: opts.since,
    mode: "self-regen",
    logger: opts.logger ?? silentLogger,
  };
  const engine = new SyncEngine(flags, { targetRoot: root, noPreflight: true });
  return engine.run();
}

/** Strip the run-relative facts: duration + phase timings. */
function normalize(summary: SyncRunSummary): string {
  const clone: Record<string, unknown> = { ...summary };
  delete clone.durationMs;
  delete clone.phaseTimingsMs;
  return JSON.stringify(clone);
}

function normalizedJson(summary: SyncRunSummary | undefined): string {
  const payload: Record<string, unknown> = {
    ...(buildSyncCheckJson(summary, undefined) as object),
  };
  delete payload.timingsMs;
  return JSON.stringify(payload);
}

async function commitDrift(root: string, message: string): Promise<void> {
  git(root, "add", "-A");
  git(
    root,
    "-c",
    "user.email=eq@test.invalid",
    "-c",
    "user.name=Eq",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    message,
  );
}

/**
 * The equivalence harness: full check → warm-cache check → --since check,
 * all byte-identical (modulo timings). `expectDrift` guards against a
 * vacuous pass: the case must actually exhibit the drift it exists for.
 */
async function expectEquivalence(
  root: string,
  opts: { expectDrift?: boolean; since?: string } = {},
): Promise<void> {
  const full = await runEngine(root);
  const warm = await runEngine(root);
  const since = await runEngine(root, { since: opts.since ?? "HEAD" });

  const nFull = normalize(full);
  assert.equal(
    normalize(warm),
    nFull,
    `warm-cache check diverged from the full check`,
  );
  assert.equal(
    normalize(since),
    nFull,
    `--since check diverged from the full check`,
  );
  assert.equal(
    normalizedJson(full),
    normalizedJson(warm),
    "buildSyncCheckJson output must be identical (warm vs full)",
  );
  assert.equal(
    normalizedJson(full),
    normalizedJson(since),
    "buildSyncCheckJson output must be identical (--since vs full)",
  );

  if (opts.expectDrift) {
    assert.ok(
      full.totalOps > 0,
      `the drift fixture must plan at least one op (totalOps=${full.totalOps})`,
    );
  } else {
    assert.equal(
      full.totalOps,
      0,
      `the converged fixture must plan zero ops: ${JSON.stringify(full.files ?? [])}`,
    );
    assert.equal(full.errors, 0);
    assert.equal(full.manifestMissing, false);
  }
}

describe("sync --check equivalence: full vs warm-cache vs --since", () => {
  it("converged monorepo (incl. the preserved hand-written stub)", async () => {
    const root = await createConvergedFixture("hexagen-eq-converged-");
    await expectEquivalence(root);
    // The hand-written stub stayed preserved through every variant: the
    // warm run replays its `skipped` bucket byte-identically.
    const warm = await runEngine(root);
    assert.ok(warm.skipped > 0, "the hand-written stub must be skipped");
  });

  it("drift: deleted generated package.json", async () => {
    const root = await createConvergedFixture("hexagen-eq-pkg-");
    await fs.rm(path.join(root, "packages", "app", "package.json"));
    await commitDrift(root, "drift: remove generated package.json");
    await expectEquivalence(root, { expectDrift: true });
  });

  it("drift: deleted layer barrel", async () => {
    const root = await createConvergedFixture("hexagen-eq-barrel-");
    const barrel = path.join(root, "packages", "app", "src", "domain", "index.ts");
    await fs.rm(barrel);
    await commitDrift(root, "drift: remove layer barrel");
    await expectEquivalence(root, { expectDrift: true });
  });

  it("drift: extra empty barrel", async () => {
    const root = await createConvergedFixture("hexagen-eq-empty-barrel-");
    // ports/out is an empty-ish declared subfolder (only a .gitkeep): an
    // `export {};` barrel there is the generator's to delete.
    await fs.writeFile(
      path.join(
        root,
        "packages",
        "app",
        "src",
        "application",
        "ports",
        "out",
        "index.ts",
      ),
      "export {};\n",
    );
    await commitDrift(root, "drift: extra empty barrel");
    await expectEquivalence(root, { expectDrift: true });
  });

  it("drift: hand-edited generated codec", async () => {
    const root = await createConvergedFixture("hexagen-eq-codec-");
    const codecPath = path.join(
      root,
      "packages",
      "app",
      "src",
      "application",
      "ports",
      "in",
      "PlaceOrder.codec.ts",
    );
    const before = await fs.readFile(codecPath, "utf8");
    await fs.writeFile(codecPath, `${before}// hand-edited\n`);
    await commitDrift(root, "drift: hand-edit generated codec");
    await expectEquivalence(root, { expectDrift: true });
  });

  it("drift: hand-edited generated codec test", async () => {
    const root = await createConvergedFixture("hexagen-eq-codec-test-");
    const testPath = path.join(
      root,
      "packages",
      "app",
      "__tests__",
      "codecs",
      "PlaceOrder.codec.test.ts",
    );
    const before = await fs.readFile(testPath, "utf8");
    await fs.writeFile(testPath, `${before}// hand-edited\n`);
    await commitDrift(root, "drift: hand-edit generated codec test");
    await expectEquivalence(root, { expectDrift: true });
  });

  it("a warm cache actually HITS: core generators are not re-run and the persisted entry carries every bucket (FIX 3)", async () => {
    const root = await createConvergedFixture("hexagen-eq-cache-hit-");
    // Cold run: populates and persists the cache.
    await runEngine(root);

    // Warm run with a capturing logger: the engine must log real cache hits
    // for the core generators AND the CodecTests pass (the latter is a
    // debug-level line).
    const infos: string[] = [];
    const capturing = {
      ...silentLogger,
      info: (msg: string) => {
        infos.push(msg);
      },
      debug: (msg: string) => {
        infos.push(msg);
      },
    };
    await runEngine(root, { logger: capturing });
    assert.ok(
      infos.some((m) =>
        m.includes("Skipping cached generators for module: app (check cache)"),
      ),
      `the warm run must hit the cache for the core generators; got:\n${infos.join("\n")}`,
    );
    assert.ok(
      infos.some((m) => m.includes("check cache hit for app: skipping CodecTests")),
      `the warm run must hit the cache for the CodecTests pass; got:\n${infos.join("\n")}`,
    );

    // The persisted entry must carry ALL generator buckets — a record that
    // overwrote instead of merging would leave only the last writer's bucket
    // and force a permanent warm-cache re-run of the core generators.
    const persisted = JSON.parse(
      await fs.readFile(cacheFilePath(root), "utf8"),
    ) as { modules: Record<string, { generators: Record<string, unknown> }> };
    const entry = persisted.modules["app"];
    assert.ok(entry, "the app module must be persisted in the cache");
    for (const key of CHECK_CACHE_GENERATOR_KEYS) {
      assert.ok(
        key in entry.generators,
        `the persisted entry must carry the "${key}" bucket (have: ${Object.keys(entry.generators).join(", ")})`,
      );
    }
  });

  it("drift: --since re-verifies the changed module when its sources move", async () => {
    const root = await createConvergedFixture("hexagen-eq-since-src-");
    // Change a module SOURCE file and COMMIT it; diff against the PRE-touch
    // commit makes `app` the affected module, which must be force
    // re-verified even though its generated outputs are unchanged (this is
    // the scoping path, not the cache path).
    const base = execFileSync("git", ["-C", root, "rev-parse", "HEAD"])
      .toString()
      .trim();
    const entityPath = path.join(
      root,
      "packages",
      "app",
      "src",
      "domain",
      "entities",
      "Invoice.ts",
    );
    await fs.writeFile(
      entityPath,
      `${await fs.readFile(entityPath, "utf8")}\n// touched\n`,
    );
    await commitDrift(root, "touch a source file in app");
    const since = await runEngine(root, { since: base });
    const full = await runEngine(root);
    assert.equal(normalize(since), normalize(full));
  });
});
