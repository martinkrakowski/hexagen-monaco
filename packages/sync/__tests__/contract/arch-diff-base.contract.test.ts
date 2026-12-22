/**
 * Pins what a caller of the BUILT `hexagen arch diff --base` sees: the exit
 * code of each outcome (ADR-0072) and one JSON line on stdout. The
 * classification is covered in __tests__/commands/arch/contract-diff.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { beforeAll, describe, it } from "vitest";
import {
  VALID_MANIFEST,
  assertBuiltArtifactsPresent,
  cleanupFixture,
  createPublishedLayoutFixture,
  describeResult,
  runHexagen,
} from "../helpers/published-layout.js";

describe("hexagen arch diff --base — built dist in published layout", () => {
  beforeAll(assertBuiltArtifactsPresent);

  it("exits 0, 1 and 2, and leaves `arch diff` without --base as it was", async () => {
    const fix = await createPublishedLayoutFixture(
      VALID_MANIFEST,
      "hexagen-arch-diff-contract-",
    );
    const git = (...args: string[]): void => {
      execFileSync(
        "git",
        ["-c", "user.email=t@example.test", "-c", "user.name=t", ...args],
        { cwd: fix.root, stdio: "pipe" },
      );
    };
    try {
      await fs.writeFile(path.join(fix.root, ".gitignore"), "node_modules\n");
      git("init", "-q", "-b", "main");
      git("add", "-A");
      git("commit", "-q", "-m", "fixture");

      const same = await runHexagen(fix, ["arch", "diff", "--base", "main"]);
      assert.equal(same.code, 0, describeResult(same));
      assert.match(same.stdout, /^Implementation only/);

      await fs.appendFile(
        path.join(fix.root, ".architecture", "manifest.yaml"),
        "# a comment\n",
      );
      const changed = await runHexagen(fix, [
        "arch",
        "diff",
        "--base",
        "main",
        "--json",
      ]);
      assert.equal(changed.code, 1, describeResult(changed));
      assert.equal(changed.stdout.trimEnd().split("\n").length, 1);
      const value = JSON.parse(changed.stdout) as Record<string, unknown>;
      assert.equal(value.status, "changes-a-contract");

      for (const args of [
        ["--base", "nowhere"],
        ["--json"],
        ["--base", "main", "--stdin"],
      ]) {
        const refused = await runHexagen(fix, ["arch", "diff", ...args]);
        assert.equal(refused.code, 2, describeResult(refused));
      }

      const plain = await runHexagen(fix, ["arch", "diff"]);
      assert.equal(plain.code, 0, describeResult(plain));
      assert.match(plain.stdout, /No changes detected/);
    } finally {
      await cleanupFixture(fix.root);
    }
  });
});
