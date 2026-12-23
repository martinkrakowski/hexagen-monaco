/**
 * The built CLI with the real linter: what `hexagen-lint` finds in a project
 * is what the engagement report lists. The unit suites start a fake linter;
 * this one keeps the two shipped artifacts in agreement.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { beforeAll, describe, it } from "vitest";
import {
  assertBuiltArtifactsPresent,
  cleanupFixture,
  createPublishedLayoutFixture,
  describeResult,
  runHexagen,
} from "../helpers/published-layout.js";

const MANIFEST = `system: acme-app
scope: acme
architecture: modular-monolith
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
      domain: {}
      application: {}
`;

describe("hexagen report with the real linter", () => {
  beforeAll(assertBuiltArtifactsPresent);

  it("lists the project's one violation and exits 0", async () => {
    const fix = await createPublishedLayoutFixture(
      MANIFEST,
      "hexagen-report-contract-",
    );
    try {
      await fs.writeFile(
        path.join(fix.root, "tsconfig.base.json"),
        JSON.stringify({
          compilerOptions: { target: "es2022", moduleResolution: "bundler" },
          include: ["packages/*/src/**/*.ts"],
        }),
        "utf8",
      );
      const domain = path.join(fix.root, "packages/billing/src/domain");
      await fs.mkdir(domain, { recursive: true });
      await fs.writeFile(
        path.join(domain, "violator.ts"),
        `import { whatever } from "@acme/orders";\nexport const x = whatever;\n`,
        "utf8",
      );

      const run = await runHexagen(fix, ["report"]);

      assert.equal(run.code, 0, describeResult(run));
      const markdown = await fs.readFile(
        path.join(fix.root, "hexagen-report.md"),
        "utf8",
      );
      assert.match(markdown, /\| 1 \| 0 \| 0 \| 0 \|/, markdown);
      assert.match(
        markdown,
        /^- `[a-z-]+` `packages\/billing\/src\/domain\/violator\.ts` \(`@acme\/orders`\)$/m,
        markdown,
      );
    } finally {
      await cleanupFixture(fix.root);
    }
  });
});
