import { afterEach, beforeEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExternalSyncEngineAdapter } from "../../src/infrastructure/adapters/external-sync-engine.adapter.js";
import type { GenerationManifest } from "../../src/application/generation-manifest.js";

/** Drives the real sync engine; `outer` is the parent of the target directory. */
let outer: string;
let target: string;

beforeEach(async () => {
  outer = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-adapter-"));
  target = path.join(outer, "run");
});

afterEach(async () => {
  await fs.rm(outer, { recursive: true, force: true });
});

function manifestWith(
  overrides: {
    naming?: Record<string, unknown>;
    contextNaming?: Record<string, unknown>;
    contextName?: string;
    apps?: unknown[];
    crossContext?: unknown[];
  } = {},
): GenerationManifest {
  return {
    system: "sample",
    bounded_contexts: [
      {
        name: overrides.contextName ?? "orders",
        type: "core",
        ...(overrides.contextNaming && {
          generator: { stubs: { naming: overrides.contextNaming } },
        }),
        layers: {
          domain: { entities: ["Order"] },
          application: { ports: { out: ["OrderRepository"] } },
        },
      },
    ],
    apps: overrides.apps,
    cross_context: overrides.crossContext,
    generator: {
      sync: {
        apps: { enabled: true },
        stubs: { enabled: true, naming: overrides.naming },
      },
    },
  } as unknown as GenerationManifest;
}

const PARENT = "../".repeat(6);

describe("ExternalSyncEngineAdapter – file locations", () => {
  it("generates a project whose names follow the convention", async () => {
    const result = await new ExternalSyncEngineAdapter().generateAt(
      target,
      manifestWith({ naming: { entity: "{name}.entity.ts" } }),
    );
    assert.ok(result.success, JSON.stringify(result));
    assert.ok(
      result.value.files.has(
        "packages/orders/src/domain/entities/Order.entity.ts",
      ),
    );
  });

  const invalid: Array<[string, GenerationManifest]> = [
    [
      "workspace naming template",
      manifestWith({ naming: { entity: `${PARENT}{name}.ts` } }),
    ],
    [
      "context naming template",
      manifestWith({ contextNaming: { outPort: `${PARENT}{name}.ts` } }),
    ],
    [
      "naming template with a folder",
      manifestWith({ naming: { entity: "models/{name}.ts" } }),
    ],
    [
      "naming template that is not text",
      manifestWith({ naming: { entity: ["{name}.ts"] } }),
    ],
    ["context name", manifestWith({ contextName: "../../orders" })],
    [
      "app name",
      manifestWith({ apps: [{ name: "../../web", framework: "nextjs" }] }),
    ],
    [
      "cross-context name",
      manifestWith({
        crossContext: [{ provider: "../../orders", consumer: "orders" }],
      }),
    ],
  ];

  for (const [label, manifest] of invalid) {
    it(`reports MANIFEST_INVALID and writes nothing: ${label}`, async () => {
      const result = await new ExternalSyncEngineAdapter().generateAt(
        target,
        manifest,
      );
      assert.deepEqual(await fs.readdir(outer), []);
      assert.equal(!result.success && result.error.code, "MANIFEST_INVALID");
    });
  }
});
