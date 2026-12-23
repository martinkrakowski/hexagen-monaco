import { describe, it, afterEach } from "vitest";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkTypecheckTestCoverage } from "../../../scripts/lib/typecheck-test-coverage.mjs";

const SCRIPT = "tsc -p tsconfig.test.json --noEmit";
const roots: string[] = [];

interface Fixture {
  script?: string;
  include?: string[];
  testFile?: string;
}

async function repo(fixture: Fixture = {}): Promise<string> {
  const {
    script,
    include = ["src/**/*.ts", "__tests__/**/*.ts"],
    testFile = "__tests__/a.test.ts",
  } = fixture;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tc-coverage-"));
  roots.push(root);
  const write = async (file: string, content: unknown) => {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(
      target,
      typeof content === "string" ? content : JSON.stringify(content),
    );
  };
  await write("package.json", { workspaces: ["packages/*"] });
  await write("packages/a/package.json", {
    name: "a",
    scripts: script === undefined ? {} : { "typecheck:test": script },
  });
  await write("packages/a/tsconfig.test.json", { include });
  await write("packages/a/src/index.ts", "export {};\n");
  await write(`packages/a/${testFile}`, "export {};\n");
  return root;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })),
  );
});

describe("check-typecheck-test-coverage", () => {
  it("passes when tsc's config reaches the tests", async () => {
    for (const script of [SCRIPT, `yarn run -T ${SCRIPT}`]) {
      const result = checkTypecheckTestCoverage(await repo({ script }));
      assert.equal(result.code, 0, result.lines.join("\n"));
    }
  });

  it("fails a workspace with tests and no script", async () => {
    const result = checkTypecheckTestCoverage(await repo());
    assert.equal(result.code, 1);
    assert.match(result.lines.join("\n"), /a: no `typecheck:test`/);
  });

  it("fails a script that does not run tsc or swallows its failure", async () => {
    for (const script of [
      "echo ok",
      "echo tsc",
      "tsc --version",
      "tsc --showConfig -p tsconfig.test.json",
      `${SCRIPT} || true`,
      `${SCRIPT}; exit 0`,
      `exit 0 && ${SCRIPT}`,
      `true && ${SCRIPT}`,
      `tsc --version && ${SCRIPT}`,
    ]) {
      const result = checkTypecheckTestCoverage(await repo({ script }));
      assert.equal(result.code, 1, script);
    }
  });

  it("reads the project flag as tsc does, and rejects other arguments", async () => {
    const upper = await repo({
      script: "tsc --Project tsconfig.test.json --noEmit",
    });
    assert.equal(checkTypecheckTestCoverage(upper).code, 0);

    for (const script of [
      "tsc --project=tsconfig.test.json --noEmit",
      `${SCRIPT} --noCheck`,
      "tsc -b tsconfig.test.json",
      "tsc --noEmit src/index.ts",
      "tsc -p",
    ]) {
      const result = checkTypecheckTestCoverage(await repo({ script }));
      assert.equal(result.code, 1, script);
    }
  });

  it("fails a config that leaves the tests out", async () => {
    for (const testFile of ["__tests__/a.test.ts", "src/b.test.ts"]) {
      const root = await repo({
        script: SCRIPT,
        include: ["src/index.ts"],
        testFile,
      });
      const result = checkTypecheckTestCoverage(root);
      assert.equal(result.code, 1, testFile);
      assert.match(result.lines.join("\n"), /leaves out 1 of 1/);
    }
  });

  it("fails a config that turns checking off, itself or through extends", async () => {
    const include = ["__tests__/**/*.ts"];
    const off = { compilerOptions: { noCheck: true } };
    for (const [config, base] of [
      [{ ...off, include }, {}],
      [{ extends: "./base.json", include }, off],
    ]) {
      const root = await repo({ script: SCRIPT });
      const dir = path.join(root, "packages/a");
      await fs.writeFile(
        path.join(dir, "tsconfig.test.json"),
        JSON.stringify(config),
      );
      await fs.writeFile(path.join(dir, "base.json"), JSON.stringify(base));
      const result = checkTypecheckTestCoverage(root);
      assert.equal(result.code, 1);
      assert.match(result.lines.join("\n"), /sets `noCheck`/);
    }
  });

  it("cannot run on an extended config that is oversized or malformed", async () => {
    const cases: [content: string, message: RegExp][] = [
      [JSON.stringify({ pad: "x".repeat(1024 * 1024) }), /limit is 1048576/],
      ["{ compilerOptions: [ }", /base\.json|tsconfig\.test\.json/],
    ];
    for (const [content, message] of cases) {
      const root = await repo({ script: SCRIPT });
      const dir = path.join(root, "packages/a");
      await fs.writeFile(
        path.join(dir, "tsconfig.test.json"),
        JSON.stringify({ extends: "./base.json", include: ["**/*.ts"] }),
      );
      await fs.writeFile(path.join(dir, "base.json"), content);
      const result = checkTypecheckTestCoverage(root);
      assert.equal(result.code, 2, content.slice(0, 40));
      assert.match(result.lines.join("\n"), message);
    }
  });

  it("accepts a current exception and fails a stale one", async () => {
    const missing = await repo();
    assert.equal(checkTypecheckTestCoverage(missing, ["a"]).code, 0);

    const covered = await repo({ script: SCRIPT });
    const result = checkTypecheckTestCoverage(covered, ["a"]);
    assert.equal(result.code, 1);
    assert.match(result.lines.join("\n"), /needs no exception/);
  });

  it("cannot run on a config that is oversized, malformed or missing", async () => {
    const tooLarge = JSON.stringify({
      name: "a",
      pad: "x".repeat(1024 * 1024),
    });
    const cases: [file: string, content: string, message: RegExp][] = [
      ["package.json", tooLarge, /limit is 1048576/],
      ["package.json", "{", /is not JSON/],
      ["package.json", "[]", /is not a JSON object/],
      ["package.json", '{"workspaces":[1]}', /`workspaces` holds/],
      ["packages/a/package.json", tooLarge, /limit is 1048576/],
      ["packages/a/package.json", "{", /is not JSON/],
      ["packages/a/package.json", "null", /is not a JSON object/],
      ["packages/a/package.json", '{"name":1}', /`name` is not a string/],
      ["packages/a/package.json", '{"name":"a","scripts":[]}', /`scripts`/],
      [
        "packages/a/package.json",
        '{"name":"a","scripts":{"typecheck:test":1}}',
        /`scripts`/,
      ],
      ["packages/a/tsconfig.test.json", tooLarge, /limit is 1048576/],
      [
        "packages/a/tsconfig.test.json",
        "{ include: [ }",
        /tsconfig\.test\.json/,
      ],
      ["packages/a/tsconfig.test.json", '{"include":1}', /include/],
      [
        "packages/a/tsconfig.test.json",
        '{"extends":"./missing.json"}',
        /missing\.json/,
      ],
    ];
    for (const [file, content, message] of cases) {
      const root = await repo({ script: SCRIPT });
      await fs.writeFile(path.join(root, file), content);
      const result = checkTypecheckTestCoverage(root);
      const label = `${file}: ${content.slice(0, 40)}`;
      assert.equal(result.code, 2, label);
      assert.match(result.lines.join("\n"), message, label);
    }

    const noConfig = await repo({ script: "tsc -p other.json --noEmit" });
    assert.equal(checkTypecheckTestCoverage(noConfig).code, 2);
  });

  it("refuses to report on zero workspaces", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tc-coverage-"));
    roots.push(root);
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ workspaces: ["packages/*"] }),
    );
    assert.equal(checkTypecheckTestCoverage(root).code, 2);
  });
});
