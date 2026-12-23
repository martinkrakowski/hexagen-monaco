import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(
  new URL("../../../scripts/prepare-publish-package.js", import.meta.url),
);

/** Stages a fixture package whose dist/ holds `files` (path → content). */
async function stage(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "prepublish-contents-"));
  const all = {
    "package.json": JSON.stringify({
      name: "@hexagen/contents-fixture",
      version: "1.2.3",
    }),
    LICENSE: "LICENSE TEXT\n",
    "dist/index.js": "export {};\n",
    ...Object.fromEntries(
      Object.entries(files).map(([rel, text]) => [`dist/${rel}`, text]),
    ),
  };
  for (const [rel, text] of Object.entries(all)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  const run = spawnSync("node", [SCRIPT, dir], { encoding: "utf8" });
  const staged = existsSync(path.join(dir, "publish"));
  await fs.rm(dir, { recursive: true, force: true });
  return { status: run.status, stderr: run.stderr, staged };
}

const map = (extra: Record<string, unknown>) =>
  JSON.stringify({
    version: 3,
    sources: ["../src/index.ts"],
    mappings: "",
    ...extra,
  });

describe("prepare-publish-package staged contents", () => {
  it.each([
    [
      "a map with source text",
      "index.js.map",
      map({ sourcesContent: ["export {};"] }),
      /contains source text/,
    ],
    [
      "a map with an absolute source",
      "index.js.map",
      map({ sources: ["/home/user/src/index.ts"] }),
      /absolute path/,
    ],
    [
      "a map with a Windows drive source",
      "index.js.map",
      map({ sources: ["C:\\src\\index.ts"] }),
      /absolute path/,
    ],
    [
      "a map with a file URL root",
      "index.js.map",
      map({ sourceRoot: "file:///src" }),
      /absolute path/,
    ],
    ["an unreadable map", "index.js.map", "{", /not valid JSON/],
    ["a test file", "index.test.js", "", /test file/],
    ["a tests folder", "__tests__/helper.js", "", /test file/],
    ["a snapshots folder", "__snapshots__/a.snap", "", /test file/],
    ["build info", "tsconfig.tsbuildinfo", "{}", /build info/],
    ["an environment file", ".env", "", /environment file/],
    [
      "a template environment file",
      "templates/a/files/.env.local",
      "",
      /environment file/,
    ],
  ])("refuses %s", async (_label, file, content, message) => {
    const result = await stage({ [file]: content });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.ok(result.stderr.includes(`dist/${file}`));
    assert.equal(result.staged, false);
  });

  it("stages maps without source text and template payload files", async () => {
    const result = await stage({
      "index.js.map": map({}),
      "templates/a/files/src/guard.test.ts": "",
      "templates/a/files/.env.a.example": "",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.staged, true);
  });
});
