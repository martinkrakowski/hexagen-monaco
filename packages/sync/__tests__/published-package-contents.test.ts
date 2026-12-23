import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const PUBLISHED = [
  { dir: "packages/sync", name: "@hexagen-monaco/sync" },
  { dir: "tools/arch-linter", name: "@hexagen-monaco/arch-linter" },
];

const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

/**
 * The other workspace packages whose code is in a published root's build, read
 * from the source maps. A type-only dependency leaves no code and is not listed.
 */
function bundledPackages(rootDir: string) {
  const dirs = new Set<string>();
  for (const entry of ["cli", "index"]) {
    const map = `${rootDir}/dist/${entry}.js.map`;
    const { sources } = JSON.parse(read(map)) as { sources: string[] };
    for (const source of sources) {
      const file = path.posix.join(path.posix.dirname(map), source);
      const dir = /^(?:packages|tools)\/[^/]+/.exec(file)?.[0];
      if (dir && dir !== rootDir) dirs.add(dir);
    }
  }
  assert.ok(dirs.size > 0, `no bundled package found in ${rootDir}/dist`);
  return [...dirs]
    .map((dir) => JSON.parse(read(`${dir}/package.json`)))
    .map(({ name, license }) => ({
      name: name as string,
      license: license as string,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

describe("what the published packages contain", () => {
  for (const { dir, name } of PUBLISHED) {
    const bundled = bundledPackages(dir);

    it(`LICENSING.md lists what ${name} contains`, () => {
      const section = read("LICENSING.md")
        .split("## What the npm packages contain")[1]
        ?.split("\n## ")[0];
      assert.ok(section, "LICENSING.md has no such section");

      const listed = section
        .split("\n")
        .map((line) => line.split("|").map((cell) => cell.trim()))
        .filter((cells) => cells[1] === `\`${name}\``)
        .map((cells) => ({
          name: cells[2]!.replaceAll("`", ""),
          license: cells[3]!.replaceAll("`", ""),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

      assert.deepEqual(listed, bundled);
    });

    it(`the ${name} README lists what it contains`, () => {
      const sentence = read(`${dir}/README.md`)
        .split("\n")
        .find((line) => line.startsWith("This package also contains"));
      assert.ok(sentence, "README has no such sentence");

      const listed = [...sentence.matchAll(/`(@hexagen\/[a-z-]+)`/g)]
        .map((match) => match[1]!)
        .sort((a, b) => a.localeCompare(b));

      assert.deepEqual(
        listed,
        bundled.map((entry) => entry.name),
      );
    });
  }
});
