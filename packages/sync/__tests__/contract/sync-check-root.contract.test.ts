/**
 * `sync --check --check-root` contract: a protected root file that differs from
 * the generated output fails the check only under the opt-in flag, and neither
 * form writes anything.
 *
 * The default stays exit 0 on purpose (check-drift.contract.test.ts pins it):
 * `sync` never overwrites these files, projects legitimately edit them, and
 * `--check` mirrors what a plain `sync` would do.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, it } from "vitest";
import {
  type ContractFixture,
  assertBuiltArtifactsPresent,
  cleanupFixture,
  createPublishedLayoutFixture,
  describeResult,
  EXIT_ZERO_STUB,
  runHexagen,
  VALID_MANIFEST,
  writeBinStub,
} from "../helpers/published-layout.js";

const LAYER_RULES = ".architecture/invariants/layer-rules.yaml";

describe("sync --check --check-root — built dist in published layout", () => {
  let fix: ContractFixture;

  function git(...args: string[]): string {
    return execFileSync(
      "git",
      ["-c", "user.email=t@test.invalid", "-c", "user.name=t", ...args],
      { cwd: fix.root, encoding: "utf8" },
    );
  }

  function commitAll(message: string): void {
    git("add", "-A");
    git("commit", "-q", "-m", message);
  }

  async function append(rel: string, text: string): Promise<void> {
    await fs.appendFile(path.join(fix.root, rel), text);
  }

  beforeAll(assertBuiltArtifactsPresent);

  // The tree starts fully generated, protected root files included.
  beforeEach(async () => {
    fix = await createPublishedLayoutFixture(
      VALID_MANIFEST,
      "hexagen-check-root-",
    );
    await writeBinStub(
      path.join(fix.root, "node_modules", ".bin"),
      "turbo",
      EXIT_ZERO_STUB,
    );
    git("init", "-q");
    await append(".git/info/exclude", "node_modules/\n");
    commitAll("baseline");
    const sync = await runHexagen(fix, ["sync", "--force-root", "--trust"]);
    assert.equal(sync.code, 0, describeResult(sync));
    commitAll("generated");
  });

  afterEach(async () => {
    await cleanupFixture(fix.root);
  });

  it("untouched root files: exit 0 and no note", async () => {
    const r = await runHexagen(fix, ["sync", "--check", "--check-root"]);
    assert.equal(r.code, 0, describeResult(r));
    assert.ok(!/protected root/i.test(r.stderr), describeResult(r));
  });

  it("edited and missing root files: the flag exits 1 and names them, the default exits 0 with a note, nothing is written", async () => {
    await append(".gitignore", "extra/\n");
    await append(LAYER_RULES, "# local change\n");
    await fs.rm(path.join(fix.root, "turbo.json"));
    commitAll("edit protected root files");

    const strict = await runHexagen(fix, ["sync", "--check", "--check-root"]);
    assert.equal(strict.code, 1, describeResult(strict));
    assert.ok(
      strict.stderr.includes(
        `Protected root drift: 3 file(s) differ from the generated content: ${LAYER_RULES}, .gitignore, turbo.json (missing).`,
      ),
      describeResult(strict),
    );
    assert.ok(
      !strict.stderr.includes("Drift detected"),
      describeResult(strict),
    );

    const plain = await runHexagen(fix, ["sync", "--check"]);
    assert.equal(plain.code, 0, describeResult(plain));
    assert.ok(
      plain.stderr.includes("Note: 3 protected root file(s) differ"),
      describeResult(plain),
    );

    assert.equal(git("status", "--porcelain"), "");
  });

  it("--json lists the files in both forms; only the flag makes it drift", async () => {
    await append("tsconfig.base.json", "\n");
    commitAll("edit tsconfig.base.json");
    const expected = [{ path: "tsconfig.base.json", action: "update" }];

    const strict = await runHexagen(fix, [
      "sync",
      "--check",
      "--check-root",
      "--json",
    ]);
    const strictLine = JSON.parse(strict.stdout) as Record<string, unknown>;
    assert.equal(strict.code, 1, describeResult(strict));
    assert.equal(strictLine.status, "drift");
    assert.equal(strictLine.exitCode, 1);
    assert.deepEqual(strictLine.protectedRoot, expected);

    const plain = await runHexagen(fix, ["sync", "--check", "--json"]);
    const plainLine = JSON.parse(plain.stdout) as Record<string, unknown>;
    assert.equal(plain.code, 0, describeResult(plain));
    assert.equal(plainLine.status, "converged");
    assert.deepEqual(plainLine.protectedRoot, expected);
  });

  it("a deleted SETUP.md is not reported", async () => {
    await fs.rm(path.join(fix.root, "SETUP.md"));
    commitAll("setup done");
    const r = await runHexagen(fix, ["sync", "--check", "--check-root"]);
    assert.equal(r.code, 0, describeResult(r));
  });

  it("the documented restore command converges one file", async () => {
    await append(".gitignore", "extra/\n");
    commitAll("edit .gitignore");
    const restore = await runHexagen(fix, [
      "sync",
      "--force-root",
      "--only",
      ".gitignore",
      "--trust",
    ]);
    assert.equal(restore.code, 0, describeResult(restore));
    commitAll("restore .gitignore");
    const r = await runHexagen(fix, ["sync", "--check", "--check-root"]);
    assert.equal(r.code, 0, describeResult(r));
  });

  it("--check-root without --check is a usage error: exit 2, nothing written", async () => {
    const r = await runHexagen(fix, ["sync", "--check-root"]);
    assert.equal(r.code, 2, describeResult(r));
    assert.ok(
      r.stderr.includes("only supported together with --check"),
      describeResult(r),
    );
    assert.equal(git("status", "--porcelain"), "");
  });
});
