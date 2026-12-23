/** What the linter reads belongs to the project; run against dist/cli.js. */
import { afterEach, beforeEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let base: string;

async function write(rel: string, contents: string): Promise<void> {
  const target = path.join(base, rel);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, contents, "utf8");
}

const manifest = (name: string) => `system: demo
scope: demo
architecture: modular-monolith
bounded_contexts:
  - name: ${name}
    type: core
    description: Demo
`;

function lint(...flags: string[]) {
  const run = spawnSync(
    process.execPath,
    // A small heap and a short limit, so a wrong read ends the run early.
    [
      "--max-old-space-size=512",
      CLI,
      "--root",
      path.join(base, "project"),
      "--json",
      ...flags,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  return { code: run.status, output: `${run.stdout}\n${run.stderr}` };
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-lint-location-"));
  await write("project/tsconfig.json", `{ "include": ["../**/*.ts"] }\n`);
  await write("project/packages/billing/src/a.ts", "export const a = 1;\n");
  // A finding here would name this file in the output.
  await write(
    "neighbour/src/domain/quiet.ts",
    'import fs from "node:fs";\nexport const b = fs;\n',
  );
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe("hexagen-lint — module location", () => {
  it("exits 2 when layout.yaml maps a module outside the project", async () => {
    await write("project/.architecture/manifest.yaml", manifest("billing"));
    await write(
      "project/.architecture/layout.yaml",
      "contexts:\n  billing:\n    root: ..\n    layers:\n      domain: [neighbour/src/domain]\n",
    );
    const { code, output } = lint();
    assert.equal(code, 2, output);
    assert.match(output, /module directory is outside the project root/);
    assert.doesNotMatch(output, /quiet|neighbour/);
  });

  it("exits 2 when a context name leads outside the project", async () => {
    await write("project/.architecture/manifest.yaml", manifest("../.."));
    const { code, output } = lint();
    assert.equal(code, 2, output);
    assert.doesNotMatch(output, /quiet|neighbour/);
  });

  it("checks a module whose directory is the project itself", async () => {
    await write("project/.architecture/manifest.yaml", manifest("billing"));
    await write(
      "project/.architecture/layout.yaml",
      "contexts:\n  billing:\n    root: .\n",
    );
    const { code, output } = lint();
    assert.equal(code, 0, output);
    assert.doesNotMatch(output, /quiet|neighbour/);
  });
});

describe("hexagen-lint — files named by the project", () => {
  const LAYOUT = "project/.architecture/layout.yaml";

  beforeEach(async () => {
    await write("project/.architecture/manifest.yaml", manifest("billing"));
  });

  it.each(["../neighbour/tsconfig.json", "../missing.json", "/dev/null"])(
    "exits 2 when layout.yaml names the tsconfig %s",
    async (tsconfig) => {
      await write("neighbour/tsconfig.json", "{}\n");
      await write(LAYOUT, `tsconfig: ${tsconfig}\n`);
      const { code, output } = lint();
      assert.equal(code, 2, output);
      assert.match(output, /`tsconfig` in layout.yaml is outside/);
    },
  );

  it("exits 2 when the tsconfig is not a regular file or is too large", async () => {
    await fs.mkdir(path.join(base, "project/folder.json"));
    await write("project/large.json", "");
    await fs.truncate(
      path.join(base, "project/large.json"),
      32 * 1024 * 1024 + 1,
    );
    for (const name of ["folder.json", "large.json"]) {
      await write(LAYOUT, `tsconfig: ${name}\n`);
      const { code, output } = lint();
      assert.equal(code, 2, output);
      assert.match(output, /Could not load TypeScript project/);
    }
  });

  it.each(["present", "missing"])(
    "gives the same answer for a server export outside the package (%s)",
    async (name) => {
      await write("neighbour/present.ts", "export {};\n");
      await write(
        "project/.architecture/invariants/linter-config.yaml",
        "subpath_conventions:\n  server:\n    enforcement: error\n    require_marker: true\n",
      );
      await write(
        "project/packages/billing/package.json",
        JSON.stringify({
          name: "@demo/billing",
          exports: { "./server": `../../../neighbour/${name}.ts` },
        }),
      );
      const { code, output } = lint();
      assert.equal(code, 1, output);
      assert.match(output, /source file cannot be resolved/);
      assert.doesNotMatch(output, /neighbour/);
    },
  );

  describe("with --contained", () => {
    // Reported only when the alias resolves to no file of the project.
    const usesAlias = () =>
      write(
        "project/packages/billing/src/domain/uses-alias.ts",
        'import { shared } from "@near/shared";\nexport const c = shared;\n',
      );

    async function lintBoth() {
      return { open: lint(), contained: lint("--contained") };
    }

    it.each([
      [
        "extends",
        { extends: "../neighbour/base.json", include: ["packages/**/*.ts"] },
      ],
      [
        "paths",
        {
          compilerOptions: {
            paths: { "@near/*": ["../neighbour/src/*"] },
          },
          include: ["packages/**/*.ts"],
        },
      ],
      [
        "include",
        {
          compilerOptions: {
            paths: { "@near/*": ["../neighbour/src/*"] },
          },
          include: ["../**/*.ts"],
        },
      ],
    ])("does not follow `%s` out of the project", async (_key, tsconfig) => {
      await usesAlias();
      await write("neighbour/src/shared.ts", "export const shared = 1;\n");
      await write(
        "neighbour/base.json",
        JSON.stringify({
          compilerOptions: { paths: { "@near/*": ["./src/*"] } },
        }),
      );
      await write("project/tsconfig.json", JSON.stringify(tsconfig));
      const { open, contained } = await lintBoth();
      assert.equal(open.code, 0, open.output);
      assert.equal(contained.code, 1, contained.output);
      assert.match(contained.output, /npm-package-in-domain/);
    });

    it("does not follow a link out of the project", async () => {
      await write("neighbour/tsconfig.json", "{}\n");
      await fs.rm(path.join(base, "project/tsconfig.json"));
      await fs.symlink(
        path.join(base, "neighbour/tsconfig.json"),
        path.join(base, "project/tsconfig.json"),
      );
      assert.equal(lint("--contained").code, 2);
    });

    it("checks a project that stays inside its folder", async () => {
      await write("project/tsconfig.base.json", '{ "compilerOptions": {} }\n');
      await write(
        "project/tsconfig.json",
        '{ "extends": "./tsconfig.base.json", "include": ["packages"] }\n',
      );
      const { open, contained } = await lintBoth();
      assert.equal(contained.code, 0, contained.output);
      assert.equal(contained.output, open.output);
    });
  });
});
