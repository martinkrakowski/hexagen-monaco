/** What the compiler and the linter may read of a project. */
import { afterEach, beforeEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "ts-morph";
import {
  createCompilerFileSystem,
  createProjectFiles,
  readRegularFile,
} from "../src/project-files.js";

let base: string;
let root: string;

async function write(rel: string, contents: string): Promise<void> {
  const target = path.join(base, rel);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, contents, "utf8");
}

beforeEach(async () => {
  base = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-project-files-")),
  );
  root = path.join(base, "project");
  await write("neighbour/n.ts", "export const n = 1;\n");
  await write("project/src/b.ts", "export const b = 1;\n");
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

/** The files the compiler loads, relative to the folder above the project. */
async function loaded(
  tsconfig: object,
  source: string,
  contained: boolean,
): Promise<string[]> {
  await write("project/tsconfig.json", JSON.stringify(tsconfig));
  await write("project/src/a.ts", source);
  const project = new Project({
    tsConfigFilePath: path.join(root, "tsconfig.json"),
    fileSystem: createCompilerFileSystem(root, contained),
  });
  return project
    .getSourceFiles()
    .map((file) =>
      path.relative(base, file.getFilePath()).split(path.sep).join("/"),
    )
    .sort();
}

describe("createCompilerFileSystem", () => {
  const own = ["project/src/a.ts", "project/src/b.ts"];
  const paths = { "@near/*": ["../neighbour/*"] };

  it.each([
    ["include", { include: ["src", "../**/*.ts"] }, "export {};\n"],
    [
      "files",
      { files: ["src/a.ts", "src/b.ts", "../neighbour/n.ts"] },
      "export {};\n",
    ],
    [
      "a relative import",
      { include: ["src"] },
      'export * from "../../neighbour/n";\n',
    ],
    [
      "a path alias",
      { compilerOptions: { paths }, include: ["src"] },
      'export * from "@near/n";\n',
    ],
    [
      "a reference comment",
      { include: ["src"] },
      '/// <reference path="../../neighbour/n.ts" />\nexport {};\n',
    ],
  ])(
    "contained: %s loads the project's files only",
    async (_, config, source) => {
      assert.deepEqual(await loaded(config, source, true), own);
      assert.deepEqual(await loaded(config, source, false), [
        "neighbour/n.ts",
        ...own,
      ]);
    },
  );

  it.each([true, false])(
    "goes on after a reference to a missing file (contained: %s)",
    async (contained) => {
      const source = '/// <reference path="./missing.ts" />\nexport {};\n';
      assert.deepEqual(
        await loaded({ include: ["src"] }, source, contained),
        own,
      );
    },
  );

  it("contained: a linked folder is not entered", async () => {
    await fs.symlink(
      path.join(base, "neighbour"),
      path.join(root, "src/linked"),
      "junction",
    );
    const files = await loaded({ include: ["src"] }, "export {};\n", true);
    assert.deepEqual(files, own);
  });

  it("contained: resolves imports inside the project", async () => {
    const files = await loaded(
      { files: ["src/a.ts"] },
      'export * from "./b";\n',
      true,
    );
    assert.deepEqual(files, own);
  });
});

describe("createProjectFiles", () => {
  it("tells a missing file from one that may not be read", async () => {
    const files = createProjectFiles(root, true);
    const outside = path.join(base, "neighbour/n.ts");
    assert.equal(files.isFile(outside), false);
    assert.throws(() => files.readText(outside), /outside the project/);
    assert.equal(createProjectFiles(root, false).isFile(outside), true);
    assert.throws(() => files.readText(path.join(root, "missing")), {
      code: "ENOENT",
    });
    assert.equal(files.isFile(root), false);
  });
});

describe("readRegularFile", () => {
  it("accepts exactly the limit and refuses one byte more", () => {
    const file = path.join(root, "src/b.ts");
    const text = "export const b = 1;\n";
    assert.equal(readRegularFile(file, text.length), text);
    assert.throws(() => readRegularFile(file, text.length - 1), /larger than/);
  });

  it("refuses what is not a regular file", () => {
    assert.throws(() => readRegularFile(root), /not a regular file/);
    if (process.platform !== "win32") {
      assert.throws(() => readRegularFile("/dev/null"), /not a regular file/);
    }
  });
});
