/**
 * Pins what a caller of the BUILT `hexagen arch holes` sees: the exit code of
 * each outcome (ADR-0072) and one JSON line on stdout. The rules behind the
 * verdict are covered in __tests__/commands/arch/holes.
 */
import assert from "node:assert/strict";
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

describe("hexagen arch holes — built dist in published layout", () => {
  beforeAll(assertBuiltArtifactsPresent);

  it("exits 0 listing, 1 refusing, 2 on a usage error or a missing project", async () => {
    const fix = await createPublishedLayoutFixture(
      VALID_MANIFEST,
      "hexagen-holes-contract-",
    );
    try {
      const dir = path.join(
        fix.root,
        "packages/shared/src/application/ports/in",
      );
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "Pay.in-port.ts"),
        "// @generated in-port stub\nexport interface PayPort {}\n",
        "utf8",
      );

      const listed = await runHexagen(fix, ["arch", "holes", "--json"]);
      assert.equal(listed.code, 0, describeResult(listed));
      const lines = listed.stdout.trimEnd().split("\n");
      assert.equal(lines.length, 1, describeResult(listed));
      const value = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
      assert.equal(value.status, "holes");
      assert.equal(value.total, 1);

      const strict = await runHexagen(fix, ["arch", "holes", "--strict"]);
      assert.equal(strict.code, 1, describeResult(strict));

      for (const args of [
        ["--no-such-flag"],
        ["--update-ceiling", "--strict"],
      ]) {
        const usage = await runHexagen(fix, ["arch", "holes", ...args]);
        assert.equal(usage.code, 2, describeResult(usage));
        assert.equal(usage.stdout, "", describeResult(usage));
      }

      await fs.rm(path.join(fix.root, ".architecture"), { recursive: true });
      const none = await runHexagen(fix, ["arch", "holes", "--json"]);
      assert.equal(none.code, 2, describeResult(none));
      assert.match(none.stdout, /"status":"could-not-run"/);
    } finally {
      await cleanupFixture(fix.root);
    }
  });
});
