import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

// validateCommand binds `promisify(execFile)` at module load, so a plain factory
// mock of node:child_process is needed (same pattern as linter.test.ts).
const { execState } = vi.hoisted(() => ({
  execState: {
    calls: [] as Array<{
      file: string;
      args: string[];
      opts: { timeout?: number };
    }>,
    shellCalls: 0,
    exe: { file: "/fake/node_modules/.bin/hexagen-lint", args: [] as string[] },
    impl: (cb: (err: unknown, res?: unknown) => void) =>
      cb(null, { stdout: "", stderr: "" }),
  },
}));

vi.mock("node:child_process", () => ({
  execFile: (
    file: string,
    args: string[],
    opts: { timeout?: number },
    cb: (err: unknown, res?: unknown) => void,
  ) => {
    execState.calls.push({ file, args, opts });
    return execState.impl(cb);
  },
  exec: () => {
    execState.shellCalls++;
    throw new Error("the shell-based exec must not be used");
  },
  execSync: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
  default: {},
}));

vi.mock("../../../src/arch-linter-bin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/arch-linter-bin.js")>()),
  resolveArchLinterExec: (_dir: string, extra: string[] = []) => ({
    file: execState.exe.file,
    args: [...execState.exe.args, ...extra],
  }),
}));

vi.mock("../../../src/commands/shared/project-root.js", () => ({
  findProjectRoot: () => "/fake",
}));

const { validateCommand } =
  await import("../../../src/commands/arch/validate.js");
const { DEFAULT_ARCH_LINTER_TIMEOUT_MS, resolveLinterTimeoutMs } =
  await import("../../../src/linter.js");

const LINE =
  '{"schemaVersion":1,"fresh":[],"baselined":[],"stale":[],"expired":[],"introduced":[],"baselineGrowth":[],"filesScanned":1}';

let errors: string[] = [];
const origErr = console.error;
const origLog = console.log;

beforeEach(() => {
  execState.calls = [];
  execState.shellCalls = 0;
  execState.exe = { file: "/fake/node_modules/.bin/hexagen-lint", args: [] };
  execState.impl = (cb) => cb(null, { stdout: LINE + "\n", stderr: "" });
  errors = [];
  console.error = (...a: unknown[]) =>
    void errors.push(a.map(String).join(" "));
  console.log = () => undefined;
  process.exitCode = undefined;
});

afterEach(() => {
  console.error = origErr;
  console.log = origLog;
  process.exitCode = undefined;
  vi.unstubAllEnvs();
});

describe("arch validate linter timeout", () => {
  it("arch validate passes the configured timeout to the linter", async () => {
    vi.stubEnv("ARCH_LINTER_TIMEOUT_MS", "123456");
    await validateCommand({ json: true });
    assert.equal(execState.calls.length, 1);
    assert.equal(execState.calls[0]!.opts.timeout, 123_456);
    assert.equal(process.exitCode, 0);
  });

  it("arch validate default timeout is 300000", async () => {
    vi.stubEnv("ARCH_LINTER_TIMEOUT_MS", undefined);
    await validateCommand({ json: true });
    assert.equal(execState.calls[0]!.opts.timeout, 300_000);
  });

  it("passes the base ref as one argv element, never split by a shell", async () => {
    execState.exe = {
      file: "/usr/bin/node",
      args: ['/my dir/$(x)/`y`/"z"/index.js'],
    };
    await validateCommand({ json: true, baseRef: "origin/main" });
    assert.equal(execState.calls.length, 1);
    assert.equal(execState.calls[0]!.file, "/usr/bin/node");
    assert.deepEqual(execState.calls[0]!.args, [
      '/my dir/$(x)/`y`/"z"/index.js',
      "--json",
      "--pr-diff",
      "--base-ref",
      "origin/main",
    ]);
    assert.equal(execState.shellCalls, 0);
  });

  it("a base ref with a space is refused and the linter is not started", async () => {
    await validateCommand({ json: true, baseRef: "a b" });
    assert.equal(execState.calls.length, 0);
    assert.equal(execState.shellCalls, 0);
  });

  it("without a base ref only --json is added", async () => {
    await validateCommand({ json: true });
    assert.deepEqual(execState.calls[0]!.args, ["--json"]);
  });

  it("sync's default timeout is still 60000", () => {
    assert.equal(DEFAULT_ARCH_LINTER_TIMEOUT_MS, 60_000);
    assert.equal(resolveLinterTimeoutMs({}), 60_000);
  });

  // Sync does not treat a malformed value as a usage error: it falls back to
  // the default. arch validate shares that resolver, so it behaves the same
  // and never reaches child_process with a 0/NaN ("no timeout") budget.
  it("an invalid ARCH_LINTER_TIMEOUT_MS falls back to the default for arch validate, as for sync", async () => {
    for (const raw of ["0", "-5", "abc", ""]) {
      execState.calls = [];
      vi.stubEnv("ARCH_LINTER_TIMEOUT_MS", raw);
      await validateCommand({ json: true });
      assert.equal(execState.calls[0]!.opts.timeout, 300_000, `raw=${raw}`);
    }
  });

  it("a timed-out linter still exits 2 with the could-not-run message", async () => {
    execState.impl = (cb) =>
      cb(
        Object.assign(new Error("timed out"), {
          killed: true,
          signal: "SIGTERM",
          code: null,
          stdout: "",
          stderr: "",
        }),
      );
    await validateCommand({});
    assert.equal(process.exitCode, 2);
    assert.ok(
      errors.some(
        (l) =>
          l.includes("Could not run the architecture linter") &&
          l.includes("did not exit on its own"),
      ),
    );
  });
});
