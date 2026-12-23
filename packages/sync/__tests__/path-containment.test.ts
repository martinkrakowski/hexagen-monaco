import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import type { LoggerPort, SyncConfig, SyncFlags } from "../src/config.js";
import { safeWriteFileAtomic } from "../src/fs-utils.js";
import { mkdirInside } from "../src/path-containment.js";
import { SyncEngine } from "../src/sync-engine.js";
import { generateRecursiveBarrels } from "../src/generators/barrels/index.js";
import { manifestSplitCommander } from "../src/commands/manifest/split.js";
import { findInvalidManifestNames } from "../src/domain/services/manifest-paths.js";
import type { Manifest } from "../src/types/manifest.js";

const logger: LoggerPort = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  errorWithException: () => {},
};

/** `root` is the workspace; `sibling` is a folder next to it that must stay empty. */
let outer: string;
let root: string;
let sibling: string;

beforeEach(async () => {
  outer = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-paths-"));
  root = path.join(outer, "workspace");
  sibling = path.join(outer, "sibling");
  await fs.mkdir(root);
  await fs.mkdir(sibling);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(outer, { recursive: true, force: true });
});

async function assertOnlyWorkspaceChanged(): Promise<void> {
  assert.deepEqual((await fs.readdir(outer)).sort(), ["sibling", "workspace"]);
  assert.deepEqual(await fs.readdir(sibling), []);
}

const flags: SyncFlags = {
  dryRun: false,
  force: true,
  forceRoot: true,
  allowDirty: true,
  strict: false,
  mode: "external",
  logger,
};

function config(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return { ...flags, manifest: {}, workspaceRoot: root, ...overrides };
}

function manifestWith(naming: Record<string, string>): Manifest {
  return {
    system: "sample",
    bounded_contexts: [
      {
        name: "orders",
        type: "core",
        layers: {
          domain: { entities: ["Order"] },
          application: {
            use_cases: ["PlaceOrder"],
            ports: { in: ["PlaceOrder"], out: ["OrderRepository"] },
          },
        },
      },
    ],
    generator: { sync: { stubs: { enabled: true, naming } } },
  } as Manifest;
}

describe("safeWriteFileAtomic – workspace", () => {
  for (const dryRun of [false, true]) {
    it(`rejects a target that is not in the workspace (dryRun: ${dryRun})`, async () => {
      await assert.rejects(
        safeWriteFileAtomic(
          path.join(root, "..", "sibling", "a.ts"),
          "a",
          config({ dryRun }),
        ),
        /not inside/,
      );
      await assertOnlyWorkspaceChanged();
    });
  }

  it("rejects a target behind a link to another folder", async () => {
    await fs.symlink(sibling, path.join(root, "packages"));
    await assert.rejects(
      safeWriteFileAtomic(
        path.join(root, "packages", "a", "b.ts"),
        "a",
        config(),
      ),
      /not inside/,
    );
    await assertOnlyWorkspaceChanged();
  });

  it("rejects a target that is a link without a file", async () => {
    await fs.symlink(path.join(sibling, "a.ts"), path.join(root, "a.ts"));
    await assert.rejects(
      safeWriteFileAtomic(path.join(root, "a.ts"), "a", config()),
      /no target/,
    );
    await assertOnlyWorkspaceChanged();
  });

  it("writes through a link that stays in the workspace", async () => {
    await fs.mkdir(path.join(root, "real"));
    await fs.symlink(path.join(root, "real"), path.join(root, "link"));
    const target = path.join(root, "link", "sub", "a.ts");
    assert.equal(await safeWriteFileAtomic(target, "a", config()), "created");
    assert.equal(
      await fs.readFile(path.join(root, "real", "sub", "a.ts"), "utf8"),
      "a",
    );
  });

  it("writes when the workspace itself is reached through a link", async () => {
    const alias = path.join(outer, "alias");
    await fs.symlink(root, alias);
    assert.equal(
      await safeWriteFileAtomic(
        path.join(alias, "..a", "b.ts"),
        "a",
        config({ workspaceRoot: alias }),
      ),
      "created",
    );
  });
});

describe("mkdirInside", () => {
  it("rejects a folder behind a link to another folder", async () => {
    await fs.symlink(sibling, path.join(root, "packages"));
    await assert.rejects(
      mkdirInside(root, path.join(root, "packages", "a")),
      /not inside .*packages[\\/]a \(links to .*sibling\)/,
    );
    await assertOnlyWorkspaceChanged();
  });
});

describe("SyncEngine – file locations", () => {
  const run = (manifest: Manifest): Promise<unknown> =>
    new SyncEngine(flags, { targetRoot: root, manifest }).run();

  for (const kind of ["entity", "useCase", "inPort", "outPort"]) {
    it(`stops on a naming template that leaves its folder: ${kind}`, async () => {
      await assert.rejects(
        run(manifestWith({ [kind]: `${"../".repeat(7)}sibling/{name}.ts` })),
        new RegExp(`stubs\\.naming\\.${kind}`),
      );
      await assertOnlyWorkspaceChanged();
    });
  }

  it("keeps a naming template with a subfolder", async () => {
    await run(manifestWith({ entity: "models/{name}.entity.ts" }));
    await fs.access(
      path.join(
        root,
        "packages/orders/src/domain/entities/models/Order.entity.ts",
      ),
    );
  });

  for (const folder of [".architecture", "packages"]) {
    it(`stops when ${folder} is a link to another folder`, async () => {
      await fs.symlink(sibling, path.join(root, folder));
      await assert.rejects(run(manifestWith({})), /not inside/);
      await assertOnlyWorkspaceChanged();
    });
  }
});

describe("findInvalidManifestNames", () => {
  it("accepts ordinary names and ignores absent ones", () => {
    assert.deepEqual(
      findInvalidManifestNames({
        ...manifestWith({ entity: "{name}.entity.ts" }),
        apps: [{ name: "web" }, {}],
      } as Manifest),
      [],
    );
    assert.deepEqual(findInvalidManifestNames({}), []);
  });

  it("names every value that is not a single file name", () => {
    assert.deepEqual(
      findInvalidManifestNames({
        bounded_contexts: [
          { name: "a/b", generator: { stubs: { naming: { entity: "../x" } } } },
        ],
        apps: [{ name: ".web" }],
        cross_context: [{ provider: "a\\b", consumer: 1 }],
        generator: { sync: { stubs: { naming: { outPort: "x/{name}" } } } },
      } as unknown as Manifest),
      [
        "generator.sync.stubs.naming.outPort",
        "bounded_contexts[0].name",
        "bounded_contexts[0].generator.stubs.naming.entity",
        "apps[0].name",
        "cross_context[0].provider",
        "cross_context[0].consumer",
      ],
    );
  });
});

describe("hexagen manifest split – file locations", () => {
  async function split(manifest: Record<string, unknown>): Promise<void> {
    await fs.mkdir(path.join(root, ".architecture"), { recursive: true });
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ workspaces: ["packages/*"] }),
    );
    await fs.writeFile(
      path.join(root, ".architecture", "manifest.yaml"),
      yaml.dump({ description: "sample", ...manifest }),
    );
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    await manifestSplitCommander.parseAsync([], { from: "user" });
  }
  const context = (name: string) => ({ name, type: "core" });

  it("writes one file per context", async () => {
    await split({ bounded_contexts: [context("orders")] });
    await fs.access(
      path.join(root, ".architecture/contexts/core/orders/context.yaml"),
    );
  });

  const up = "../../../../sibling/x";
  const cases: Array<[string, Record<string, unknown>]> = [
    ["context", { bounded_contexts: [context(up)] }],
    [
      "plane",
      { bounded_contexts: [context("orders")], planes: { [up]: ["orders"] } },
    ],
    [
      "app",
      {
        bounded_contexts: [context("orders")],
        apps: [{ name: "../../../sibling/x", framework: "nextjs" }],
      },
    ],
  ];
  for (const [label, manifest] of cases) {
    it(`stops before writing when the ${label} name is not a file name`, async () => {
      await assert.rejects(split(manifest), /exit 1/);
      await assertOnlyWorkspaceChanged();
      assert.deepEqual(await fs.readdir(path.join(root, ".architecture")), [
        "manifest.yaml",
      ]);
    });
  }

  for (const linked of [".architecture", ".architecture/contexts"]) {
    it(`stops when ${linked} is a link to another folder`, async () => {
      // The manifest has to be readable, so it sits in the real folder first.
      await fs.mkdir(path.join(root, ".architecture"), { recursive: true });
      await fs.writeFile(
        path.join(root, "package.json"),
        JSON.stringify({ workspaces: ["packages/*"] }),
      );
      await fs.writeFile(
        path.join(root, ".architecture", "manifest.yaml"),
        yaml.dump({
          description: "sample",
          bounded_contexts: [context("orders")],
        }),
      );
      if (linked === ".architecture") {
        await fs.rename(
          path.join(root, ".architecture", "manifest.yaml"),
          path.join(sibling, "manifest.yaml"),
        );
        await fs.rm(path.join(root, ".architecture"), { recursive: true });
      }
      await fs.symlink(sibling, path.join(root, linked));
      vi.spyOn(process, "cwd").mockReturnValue(root);
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(process, "exit").mockImplementation((code) => {
        throw new Error(`exit ${code}`);
      });
      await assert.rejects(
        manifestSplitCommander.parseAsync([], { from: "user" }),
        /exit 1/,
      );
      const left = await fs.readdir(sibling);
      assert.deepEqual(
        left.filter((name) => name !== "manifest.yaml"),
        [],
      );
    });
  }
});

describe("generateRecursiveBarrels – file locations", () => {
  async function linkDomain(files: Record<string, string>): Promise<void> {
    const src = path.join(root, "packages/orders/src");
    await fs.mkdir(src, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(sibling, name), content);
    }
    await fs.symlink(sibling, path.join(src, "domain"));
  }
  const moduleDir = (): string => path.join(root, "packages/orders");

  it("stops before writing a barrel into a linked folder", async () => {
    await linkDomain({ "a.ts": "export const a = 1;\n" });
    await assert.rejects(
      generateRecursiveBarrels(moduleDir(), config()),
      /not inside/,
    );
    assert.deepEqual(await fs.readdir(sibling), ["a.ts"]);
  });

  it("stops before deleting an empty barrel in a linked folder", async () => {
    const stale = "// @generated by @hexagen/sync\n";
    await linkDomain({ "index.ts": stale });
    await assert.rejects(
      generateRecursiveBarrels(moduleDir(), config()),
      /not inside/,
    );
    assert.equal(
      await fs.readFile(path.join(sibling, "index.ts"), "utf8"),
      stale,
    );
  });
});
