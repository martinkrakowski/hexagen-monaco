/** Every module directory must be inside the project; run against dist/cli.js. */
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

function lint() {
  const run = spawnSync(
    process.execPath,
    [CLI, "--root", path.join(base, "project"), "--json"],
    { encoding: "utf8", timeout: 120_000 },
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
