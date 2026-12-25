// How the linter report starts the linter, run against a stand-in package.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

// Every call to `exec` or `execFile`, then the real one; the lookup starts at
// `tool.dir`, and `tool.askedFrom` keeps where the adapter asked it to start.
const { calls, tool } = vi.hoisted(() => ({
  calls: [] as unknown[][],
  tool: { dir: "", askedFrom: undefined as string | undefined },
}));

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

vi.mock("@hexagen/sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hexagen/sync")>();
  return {
    ...actual,
    toolLinterCommand: (
      root: string,
      extra: readonly string[] = [],
      fromDir?: string,
    ) => {
      tool.askedFrom = fromDir;
      return actual.toolLinterCommand(root, extra, tool.dir);
    },
  };
});

import { SyncEngineAdapter } from "../../../src/infrastructure/adapters/sync-engine.adapter.js";

const FAKE_LINTER = `
const big = () => "\\0".repeat(2000000);
const { FAKE_BIG, FAKE_LINES, FAKE_ONE_LINE, FAKE_EXIT } = process.env;
if (FAKE_BIG) process.stdout.write(big());
if (FAKE_LINES) process.stderr.write((FAKE_LINES + "\\n").repeat(200000));
if (FAKE_ONE_LINE) process.stderr.write(big());
if (FAKE_EXIT) process.stderr.write(" first \\n\\nsecond\\n");
process.exitCode = Number(FAKE_EXIT || (FAKE_LINES || FAKE_ONE_LINE ? 1 : 0));
`;

describe("SyncEngineAdapter.getLinterReport: starting the linter", () => {
  let tmp: string;
  let root: string;
  let entry: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-lint-")));
    root = path.join(tmp, "a dir $(x)");
    fs.mkdirSync(root);
    // A project script the report has no use for.
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { "lint:arch": "node -e 'process.exit(1)'" } }),
    );
    tool.dir = path.join(tmp, "tool");
    const pkg = path.join(tool.dir, "node_modules", "@hexagen", "arch-linter");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ bin: { "hexagen-lint": "bin.js" } }),
    );
    entry = path.join(pkg, "bin.js");
    fs.writeFileSync(entry, FAKE_LINTER);
    for (const name of ["BIG", "LINES", "ONE_LINE", "EXIT"]) {
      vi.stubEnv(`FAKE_${name}`, "");
    }
    calls.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function report() {
    const result = await new SyncEngineAdapter(root).getLinterReport();
    assert.ok(result.success);
    return {
      isCompliant: result.value.isCompliant,
      messages: result.value.violations.map((v) => v.message),
    };
  }

  it("the MCP linter report runs the linter installed with this tool and does not start yarn", async () => {
    assert.deepEqual(await report(), { isCompliant: true, messages: [] });

    const options = {
      cwd: root,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      shell: false,
      signal: undefined,
    };
    assert.deepEqual(calls, [
      ["execFile", process.execPath, [entry, "--root", root], options],
    ]);
  });

  it("looks for the linter from the MCP server's own files", async () => {
    await report();

    assert.equal(
      tool.askedFrom,
      fileURLToPath(
        new URL("../../../src/infrastructure/adapters", import.meta.url),
      ),
    );
  });

  it("reports each stderr line of a run that exits 1", async () => {
    vi.stubEnv("FAKE_EXIT", "1");

    assert.deepEqual(await report(), {
      isCompliant: false,
      messages: ["first", "second"],
    });
  });

  it("an MCP linter exit of 2 is not a list of violations", async () => {
    vi.stubEnv("FAKE_EXIT", "2");

    const result = await new SyncEngineAdapter(root).getLinterReport();

    assert.equal(result.success, false);
  });

  it("produces no report when no linter is installed with the tool", async () => {
    fs.rmSync(tool.dir, { recursive: true, force: true });

    const result = await new SyncEngineAdapter(root).getLinterReport();

    assert.equal(result.success, false);
    assert.deepEqual(calls, []);
  });

  it("is compliant when a passing run prints more than 1 MiB", async () => {
    vi.stubEnv("FAKE_BIG", "1");

    assert.deepEqual(await report(), { isCompliant: true, messages: [] });
  });

  const LEFT_OUT = "lint:arch output after 1 MiB was left out";

  it("reports only the whole lines in the first 1 MiB of stderr", async () => {
    vi.stubEnv("FAKE_LINES", "é lines");

    const { isCompliant, messages } = await report();

    assert.equal(isCompliant, false);
    // Each line is 9 bytes, so the limit falls inside one.
    assert.equal(messages.length, Math.floor((1024 * 1024) / 9) + 1);
    assert.equal(messages.pop(), LEFT_OUT);
    assert.deepEqual([...new Set(messages)], ["é lines"]);
  });

  it("reports no part of a line longer than 1 MiB", async () => {
    vi.stubEnv("FAKE_ONE_LINE", "1");

    assert.deepEqual(await report(), {
      isCompliant: false,
      messages: [LEFT_OUT],
    });
  });
});
