/**
 * What the event-bus emitter writes has to pass the linter the generated
 * project ships with. An edge may leave out `events`, name none, or name only
 * ones that are no valid identifier; the ports must be typed in each case.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { beforeAll, describe, it } from "vitest";
import { generateCrossContext } from "../../src/generators/cross-context.js";
import type { Manifest } from "../../src/types/manifest.js";
import {
  assertBuiltArtifactsPresent,
  cleanupFixture,
  createPublishedLayoutFixture,
  describeResult,
  runLint,
} from "../helpers/published-layout.js";
import { createSpyLogger } from "../helpers/spy-logger.js";
import { makeConfig } from "../helpers/test-config.js";

const manifestWith = (edge: { events?: string[] }): Manifest =>
  ({
    system: "acme-app",
    scope: "acme",
    architecture: "modular-monolith",
    bounded_contexts: ["shared", "orders", "billing"].map((name) => ({
      name,
      type: name === "shared" ? "shared-kernel" : "core",
      description: name,
      layers: { domain: {}, application: {}, infrastructure: {} },
    })),
    cross_context: [
      {
        consumer: "orders",
        provider: "billing",
        transport: "event-bus",
        integrationPattern: "open-host",
        ...edge,
      },
    ],
  }) as unknown as Manifest;

describe("event-bus ports in the generated project's own lint", () => {
  beforeAll(assertBuiltArtifactsPresent);

  it.each([
    ["no `events` key", {}],
    ["an empty list", { events: [] }],
    ["only names that are no identifier", { events: ["3pl"] }],
    ["a named event", { events: ["InvoiceIssued"] }],
  ])("%s: the generated files are clean", async (_name, edge) => {
    const manifest = manifestWith(edge);
    const fix = await createPublishedLayoutFixture(
      yaml.dump(manifest),
      "hexagen-event-bus-contract-",
    );
    try {
      await fs.writeFile(
        path.join(fix.root, "tsconfig.base.json"),
        JSON.stringify({
          compilerOptions: {
            target: "es2022",
            moduleResolution: "bundler",
            paths: { "@acme/shared": ["./packages/shared/src/index.ts"] },
          },
          include: ["packages/*/src/**/*.ts"],
        }),
        "utf8",
      );
      const generated = await generateCrossContext(
        makeConfig(fix.root, manifest, { logger: createSpyLogger() }),
      );
      assert.equal(generated.error, undefined);
      const listener = path.join(
        fix.root,
        "packages/orders/src/application/ports/in/event-listener.in-port.ts",
      );
      assert.match(await fs.readFile(listener, "utf8"), /handle\(event: /);

      const lint = await runLint(fix, ["--json"]);
      assert.equal(lint.code, 0, describeResult(lint));
      // The linter read the four files, so "clean" is about them.
      const { filesScanned } = JSON.parse(lint.stdout) as {
        filesScanned: number;
      };
      assert.ok(filesScanned >= 4, describeResult(lint));
    } finally {
      await cleanupFixture(fix.root);
    }
  });
});
