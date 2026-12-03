/**
 * `sync --check --since` + input-hash cache — CLI contract (issue #907).
 *
 * Spawns the BUILT dist/cli.js in the published consumer layout (same shape
 * as check-drift.contract.test.ts) and pins:
 *
 *   - `--check --json` and `--check --since <ref> --json` produce
 *     byte-identical output (modulo `timingsMs`) on converged and drifted
 *     trees, with the same exit codes;
 *   - the first `--check` persists the input-hash cache and the second one
 *     replays it with identical output;
 *   - a BAD ref fails closed to a full check (exit 0 on a converged tree,
 *     identical JSON — never a skipped-work "converged");
 *   - a CORRUPT cache file fails closed to a full check and the next run
 *     rebuilds it;
 *   - a global-invalidation change (.architecture/**) widens `--since` to a
 *     full check with a logged reason.
 *
 * POSIX-only (shell shims for the turbo/lint stubs), like the other suites.
 */
import assert from "node:assert/strict";
import { describe, it, beforeAll } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  type ContractFixture,
  createPublishedLayoutFixture,
  runProcess,
  runHexagen,
  describeResult,
  cleanupFixture,
  assertBuiltArtifactsPresent,
  writeBinStub,
  EXIT_ZERO_STUB,
} from "../helpers/published-layout.js";

const CHECK_MANIFEST = `system: acme-app
scope: acme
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
bounded_contexts:
  - name: shared
    type: shared-kernel
    description: Shared primitives
    layers:
      domain: {}
  - name: billing
    type: core
    description: Billing context
    layers:
      domain:
        entities:
          - Invoice
`;

export const CACHE_REL = path.join(
  "node_modules",
  ".cache",
  "hexagen",
  "sync-check-cache.json",
);

async function runGitOrThrow(args: string[], cwd: string): Promise<string> {
  const r = await runProcess("git", args, cwd);
  assert.equal(
    r.code,
    0,
    `git ${args.join(" ")} failed:\n${describeResult(r)}`,
  );
  return r.stdout;
}

async function gitCommitAll(root: string, message: string): Promise<void> {
  await runGitOrThrow(["add", "-A"], root);
  await runGitOrThrow(
    [
      "-c",
      "user.email=contract@test.invalid",
      "-c",
      "user.name=Contract Test",
      "commit",
      "-q",
      "-m",
      message,
    ],
    root,
  );
}

async function createConvergedFixture(
  prefix: string,
): Promise<ContractFixture> {
  const fix = await createPublishedLayoutFixture(CHECK_MANIFEST, prefix);
  await writeBinStub(
    path.join(fix.root, "node_modules", ".bin"),
    "turbo",
    EXIT_ZERO_STUB,
  );
  await fs.writeFile(path.join(fix.root, ".gitignore"), "node_modules/\n");
  await runGitOrThrow(["init", "-q"], fix.root);
  await gitCommitAll(fix.root, "fixture baseline");

  const sync = await runHexagen(fix, ["sync"]);
  assert.equal(
    sync.code,
    0,
    `converging sync must succeed:\n${describeResult(sync)}`,
  );
  await gitCommitAll(fix.root, "converged");
  return fix;
}

/** Parse the single JSON line and strip the run-relative `timingsMs`. */
function jsonWithoutTimings(stdout: string): string {
  const lines = stdout.trim().split("\n");
  assert.equal(lines.length, 1, `exactly one stdout line:\n${stdout}`);
  const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
  delete parsed.timingsMs;
  return JSON.stringify(parsed);
}

describe("sync --check --since + check cache (built dist in published layout)", () => {
  beforeAll(assertBuiltArtifactsPresent);

  it("converged tree: --since HEAD and the warm cache reproduce the full check byte-for-byte (modulo timingsMs)", async () => {
    const fix = await createConvergedFixture("hexagen-inc-converged-");
    try {
      const full = await runHexagen(fix, ["sync", "--check", "--json"]);
      assert.equal(full.code, 0, describeResult(full));
      const fullJson = jsonWithoutTimings(full.stdout);
      assert.match(fullJson, /"status":"converged"/);

      // The first --check persisted the cache.
      await fs.access(path.join(fix.root, CACHE_REL));

      // Warm cache: identical.
      const warm = await runHexagen(fix, ["sync", "--check", "--json"]);
      assert.equal(warm.code, 0, describeResult(warm));
      assert.equal(
        jsonWithoutTimings(warm.stdout),
        fullJson,
        `warm-cache JSON must be byte-identical (modulo timingsMs)`,
      );

      // --since HEAD (empty diff, clean status → scoped, nothing affected):
      // identical output, exit 0.
      const since = await runHexagen(fix, [
        "sync",
        "--check",
        "--since",
        "HEAD",
        "--json",
      ]);
      assert.equal(since.code, 0, describeResult(since));
      assert.equal(
        jsonWithoutTimings(since.stdout),
        fullJson,
        `--since JSON must be byte-identical (modulo timingsMs)`,
      );
    } finally {
      await cleanupFixture(fix.root);
    }
  });

  it("drifted tree: --since HEAD stays byte-identical to the full check and exits 1", async () => {
    const fix = await createConvergedFixture("hexagen-inc-drift-");
    try {
      const pkgRel = path.join("packages", "billing", "package.json");
      await fs.rm(path.join(fix.root, pkgRel));
      await gitCommitAll(fix.root, "drift: remove generated package.json");

      const full = await runHexagen(fix, ["sync", "--check", "--json"]);
      assert.equal(full.code, 1, describeResult(full));
      const fullJson = jsonWithoutTimings(full.stdout);
      assert.match(fullJson, /"status":"drift"/);
      assert.match(fullJson, /"total":1/);

      // The billing module's cached output is gone → cache miss → the
      // generators re-run and report the same drift.
      const since = await runHexagen(fix, [
        "sync",
        "--check",
        "--since",
        "HEAD",
        "--json",
      ]);
      assert.equal(since.code, 1, describeResult(since));
      assert.equal(
        jsonWithoutTimings(since.stdout),
        fullJson,
        `drift output must be identical under --since (modulo timingsMs)`,
      );
    } finally {
      await cleanupFixture(fix.root);
    }
  });

  it("bad ref: fails closed to a full check — converged tree still exits 0 with identical JSON", async () => {
    const fix = await createConvergedFixture("hexagen-inc-badref-");
    try {
      const full = await runHexagen(fix, ["sync", "--check", "--json"]);
      assert.equal(full.code, 0, describeResult(full));
      const fullJson = jsonWithoutTimings(full.stdout);

      const bad = await runHexagen(fix, [
        "sync",
        "--check",
        "--since",
        "no-such-ref",
        "--json",
      ]);
      assert.equal(bad.code, 0, describeResult(bad));
      assert.equal(
        jsonWithoutTimings(bad.stdout),
        fullJson,
        `a bad ref must fall back to a full check, not a skipped-work converged`,
      );
      assert.ok(
        bad.stderr.includes("falling back to a full check"),
        `expected the fail-closed fallback warning:\n${describeResult(bad)}`,
      );
    } finally {
      await cleanupFixture(fix.root);
    }
  });

  it("corrupt cache: fails closed, output identical to the full check, cache rebuilt on the next run", async () => {
    const fix = await createConvergedFixture("hexagen-inc-corrupt-");
    try {
      // Warm the cache first so there is something real to corrupt.
      const full = await runHexagen(fix, ["sync", "--check", "--json"]);
      assert.equal(full.code, 0, describeResult(full));
      const fullJson = jsonWithoutTimings(full.stdout);

      await fs.writeFile(
        path.join(fix.root, CACHE_REL),
        '{"schemaVersion": 1, "modules": {"billing": { TRUNC',
      );

      const corrupt = await runHexagen(fix, ["sync", "--check", "--json"]);
      assert.equal(corrupt.code, 0, describeResult(corrupt));
      assert.equal(
        jsonWithoutTimings(corrupt.stdout),
        fullJson,
        `a corrupt cache must not change the verdict (modulo timingsMs)`,
      );
      assert.ok(
        corrupt.stderr.includes("cache discarded"),
        `the corrupt-cache run must say so (fail closed):\n${describeResult(corrupt)}`,
      );

      // The next run rebuilds a valid cache.
      const rebuilt = await runHexagen(fix, ["sync", "--check", "--json"]);
      assert.equal(rebuilt.code, 0, describeResult(rebuilt));
      assert.equal(jsonWithoutTimings(rebuilt.stdout), fullJson);
      const raw = await fs.readFile(path.join(fix.root, CACHE_REL), "utf8");
      assert.doesNotThrow(() => JSON.parse(raw));
    } finally {
      await cleanupFixture(fix.root);
    }
  });

  it("global invalidation: an .architecture change widens --since to a full check (logged, identical output)", async () => {
    const fix = await createConvergedFixture("hexagen-inc-global-");
    try {
      const full = await runHexagen(fix, ["sync", "--check", "--json"]);
      assert.equal(full.code, 0, describeResult(full));
      const fullJson = jsonWithoutTimings(full.stdout);

      // A YAML comment changes the file but not the merged manifest — the
      // verdict stays converged either way; what this pins is the
      // fail-closed SCOPE widening and its logged reason. The ref is the
      // PRE-touch commit: `--since HEAD` after the commit would diff empty.
      const manifestPath = path.join(fix.root, ".architecture", "manifest.yaml");
      const base = (
        await runGitOrThrow(["rev-parse", "HEAD"], fix.root)
      ).trim();
      await fs.writeFile(
        manifestPath,
        `${await fs.readFile(manifestPath, "utf8")}\n# touched\n`,
      );
      await gitCommitAll(fix.root, "touch .architecture/manifest.yaml");

      const since = await runHexagen(fix, [
        "sync",
        "--check",
        "--since",
        base,
        "--json",
      ]);
      assert.equal(since.code, 0, describeResult(since));
      assert.equal(
        jsonWithoutTimings(since.stdout),
        fullJson,
        `the widened full check must produce the same verdict`,
      );
      assert.ok(
        since.stderr.includes("falling back to a full check") &&
          since.stderr.includes(".architecture"),
        `expected the .architecture fallback reason:\n${describeResult(since)}`,
      );
    } finally {
      await cleanupFixture(fix.root);
    }
  });
});
