// How the project checks start yarn, run against a stand-in `yarn` on PATH.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

// Every call to `exec` or `execFile`, then the real one.
const calls = vi.hoisted(() => [] as unknown[][]);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const spy = (name: "exec" | "execFile") =>
    Object.assign(() => {}, {
      [promisify.custom]: (...args: unknown[]) => {
        calls.push([name, ...args]);
        const real = promisify(actual[name]) as (...a: unknown[]) => unknown;
        return real(...args);
      },
    });
  return { ...actual, exec: spy("exec"), execFile: spy("execFile") };
});

import { validate } from "../../src/refactoring/validation-suite.js";

const ALL = {
  runBuild: true,
  runTypecheck: true,
  runArchLint: true,
  runTests: true,
  autoCommit: false,
};
const STEPS = [
  { script: "build", timeout: 120_000, flag: "buildPassed", label: "Build" },
  {
    script: "typecheck",
    timeout: 120_000,
    flag: "typecheckPassed",
    label: "Typecheck",
  },
  {
    script: "lint:arch",
    timeout: 60_000,
    flag: "archLintPassed",
    label: "Arch lint",
  },
  { script: "test", timeout: 300_000, flag: "testsPassed", label: "Tests" },
] as const;

const FAKE_YARN = `#!/bin/sh
{ printf '<%s>' "$@" "$PWD"; echo; } >> "$FAKE_YARN_LOG"
[ -n "$FAKE_YARN_BIG" ] && head -c 2000000 /dev/zero
if [ "$1" = "$FAKE_YARN_FAIL" ]; then echo "boom $1" >&2; exit 1; fi
exit 0
`;

describe.skipIf(process.platform === "win32")("validate", () => {
  let tmp: string;
  let root: string;
  let log: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "validate-")));
    root = path.join(tmp, "a dir $(x)");
    log = path.join(tmp, "log");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(tmp, "yarn"), FAKE_YARN, { mode: 0o755 });
    vi.stubEnv("PATH", `${tmp}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv("FAKE_YARN_LOG", log);
    vi.stubEnv("FAKE_YARN_FAIL", "");
    vi.stubEnv("FAKE_YARN_BIG", "");
    calls.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("starts each script with an argument list in the workspace", async () => {
    const result = await validate(root, ALL);

    assert.deepEqual(result.errors, []);
    assert.equal(result.valid, true);
    const limits = { maxBuffer: 16 * 1024 * 1024, shell: false };
    assert.deepEqual(
      calls,
      STEPS.map(({ script, timeout }) => [
        "execFile",
        "yarn",
        [script],
        { cwd: root, timeout, ...limits },
      ]),
    );
    assert.deepEqual(
      fs.readFileSync(log, "utf8").trim().split("\n"),
      STEPS.map(({ script }) => `<${script}><${root}>`),
    );
  });

  it.each(STEPS)(
    "reports a failing $script and still runs the other steps",
    async ({ script, flag, label }) => {
      vi.stubEnv("FAKE_YARN_FAIL", script);

      const result = await validate(root, ALL);

      assert.equal(result.valid, false);
      for (const step of STEPS) {
        assert.equal(result[step.flag], step.flag !== flag, step.flag);
      }
      assert.deepEqual(result.errors, [
        `${label} failed: Command failed: yarn ${script}\nboom ${script}\n`,
      ]);
      assert.equal(calls.length, STEPS.length);
    },
  );

  it("passes a check that prints more than 1 MiB", async () => {
    vi.stubEnv("FAKE_YARN_BIG", "1");

    const result = await validate(root, ALL);

    assert.deepEqual(result.errors, []);
    assert.equal(result.valid, true);
  });

  it("reports each step as failed when yarn is not on PATH", async () => {
    vi.stubEnv("PATH", root);

    const result = await validate(root, ALL);

    assert.deepEqual(
      result.errors,
      STEPS.map(({ label }) => `${label} failed: spawn yarn ENOENT`),
    );
  });

  it("goes through a shell on Windows, with a fixed command", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      // Only the request is checked: this host has no cmd.exe to run it.
      await validate(root, ALL);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }

    assert.deepEqual(
      calls.map(([name, file, args, options]) => {
        return [name, file, args, (options as { shell: boolean }).shell];
      }),
      STEPS.map(({ script }) => ["execFile", `yarn ${script}`, [], true]),
    );
  });
});
