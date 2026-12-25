// How the checks start: the project scripts through a stand-in `yarn` on PATH,
// the architecture check through a stand-in linter in a fixture directory.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

// Every call to `exec` or `execFile`, then the real one.
const calls = vi.hoisted(() => [] as unknown[][]);
// Where the linter installed with the tool is looked up.
const tool = vi.hoisted(() => ({ dir: "" }));

vi.mock("../../src/arch-linter-bin.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/arch-linter-bin.js")>();
  return {
    ...actual,
    toolLinterCommand: (root: string, extraArgs?: readonly string[]) =>
      actual.toolLinterCommand(root, extraArgs, tool.dir),
  };
});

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
  trust: true,
};
const STEPS = [
  { script: "build", timeout: 120_000, flag: "buildPassed", label: "Build" },
  {
    script: "typecheck",
    timeout: 120_000,
    flag: "typecheckPassed",
    label: "Typecheck",
  },
  { script: "test", timeout: 300_000, flag: "testsPassed", label: "Tests" },
] as const;

const FAKE_YARN = `#!/bin/sh
{ printf '<%s>' "$@" "$PWD"; echo; } >> "$FAKE_YARN_LOG"
[ -n "$FAKE_YARN_BIG" ] && head -c 2000000 /dev/zero
if [ "$1" = "$FAKE_YARN_FAIL" ]; then echo "boom $1" >&2; exit 1; fi
exit 0
`;

/** A stand-in arch-linter package under `dir`; returns its entry. */
function installLinter(dir: string): string {
  const pkg = path.join(dir, "node_modules", "@hexagen", "arch-linter");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ bin: { "hexagen-lint": "lint.js" } }),
  );
  fs.writeFileSync(path.join(pkg, "lint.js"), "");
  return path.join(pkg, "lint.js");
}

const linterCall = (root: string, entry: string) => [
  "execFile",
  process.execPath,
  [entry, "--root", root],
  { cwd: root, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, shell: false },
];

describe.skipIf(process.platform === "win32")("validate", () => {
  let tmp: string;
  let root: string;
  let log: string;
  let entry: string;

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
    tool.dir = path.join(tmp, "tool");
    entry = installLinter(tool.dir);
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
    const [build, typecheck, test] = STEPS.map(({ script, timeout }) => [
      "execFile",
      "yarn",
      [script],
      { cwd: root, timeout, ...limits },
    ]);
    assert.deepEqual(calls, [build, typecheck, linterCall(root, entry), test]);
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
      assert.equal(calls.length, STEPS.length + 1);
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
    tool.dir = root;

    const result = await validate(root, ALL);

    const [build, typecheck, test] = STEPS.map(
      ({ label }) => `${label} failed: spawn yarn ENOENT`,
    );
    assert.equal(result.archLintPassed, false);
    assert.equal(result.valid, false);
    assert.deepEqual(result.errors, [
      build,
      typecheck,
      "Arch lint not started: the linter installed with this tool was not found",
      test,
    ]);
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

    const [build, typecheck, test] = STEPS.map(({ script }) => [
      "execFile",
      `yarn ${script}`,
      [],
      true,
    ]);
    assert.deepEqual(
      calls.map(([name, file, args, options]) => {
        return [name, file, args, (options as { shell: boolean }).shell];
      }),
      [
        build,
        typecheck,
        ["execFile", process.execPath, [entry, "--root", root], false],
        test,
      ],
    );
  });

  /** Project scripts that leave `marker` behind when they run. */
  function markingProject(marker: string) {
    const write = `node -e "require('fs').writeFileSync('${marker}','')"`;
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        scripts: {
          build: write,
          typecheck: write,
          test: write,
          "lint:arch": write,
        },
      }),
    );
  }

  const yarnCalls = () =>
    calls.filter(([, file]) => String(file).startsWith("yarn"));

  it("does not start the project's build, typecheck, or test unless trust is set", async () => {
    markingProject("marker");

    const result = await validate(root, { ...ALL, trust: false });

    assert.deepEqual(yarnCalls(), []);
    assert.equal(fs.existsSync(log), false);
    assert.equal(fs.existsSync(path.join(root, "marker")), false);
    assert.equal(result.valid, false);
    for (const step of STEPS) assert.equal(result[step.flag], false);
    assert.equal(result.errors.length, STEPS.length);
    for (const error of result.errors) assert.match(error, /--trust/);
  });

  it("an environment variable does not stand in for --trust", async () => {
    markingProject("marker");
    vi.stubEnv("HEXAGEN_TRUST", "1");

    const result = await validate(root, { ...ALL, trust: false });

    assert.equal(result.valid, false);
    assert.deepEqual(yarnCalls(), []);
    assert.equal(fs.existsSync(log), false);
    assert.equal(fs.existsSync(path.join(root, "marker")), false);
  });

  it("the architecture check starts the linter installed with this tool", async () => {
    markingProject("marker");
    const own = installLinter(root);
    fs.writeFileSync(own, "require('fs').writeFileSync('marker','')");
    fs.mkdirSync(path.join(root, "node_modules", ".bin"));
    fs.writeFileSync(
      path.join(root, "node_modules", ".bin", "hexagen-lint"),
      "#!/bin/sh\ntouch marker\n",
      { mode: 0o755 },
    );

    const result = await validate(root, {
      ...ALL,
      runBuild: false,
      runTypecheck: false,
      runTests: false,
      trust: false,
    });

    assert.deepEqual(result.errors, []);
    assert.equal(result.valid, true);
    assert.deepEqual(calls, [linterCall(root, entry)]);
    assert.equal(fs.existsSync(path.join(root, "marker")), false);
  });
});
