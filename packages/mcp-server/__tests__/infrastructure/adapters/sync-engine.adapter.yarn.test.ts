// How the linter report starts yarn, run against a stand-in `yarn` on PATH.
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

import { SyncEngineAdapter } from "../../../src/infrastructure/adapters/sync-engine.adapter.js";

const FAKE_YARN = `#!/bin/sh
{ printf '<%s>' "$@" "$PWD"; echo; } >> "$FAKE_YARN_LOG"
[ -n "$FAKE_YARN_BIG" ] && head -c 2000000 /dev/zero
if [ -n "$FAKE_YARN_LINES" ]; then yes "$FAKE_YARN_LINES" | head -n 200000 >&2; exit 1; fi
if [ -n "$FAKE_YARN_ONE_LINE" ]; then head -c 2000000 /dev/zero >&2; exit 1; fi
if [ -n "$FAKE_YARN_FAIL" ]; then echo " first " >&2; echo >&2; echo second >&2; exit 1; fi
exit 0
`;

describe.skipIf(process.platform === "win32")(
  "SyncEngineAdapter.getLinterReport: starting yarn",
  () => {
    let tmp: string;
    let root: string;
    let log: string;

    beforeEach(() => {
      tmp = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "mcp-yarn-")),
      );
      root = path.join(tmp, "a dir $(x)");
      log = path.join(tmp, "log");
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(tmp, "yarn"), FAKE_YARN, { mode: 0o755 });
      vi.stubEnv("PATH", `${tmp}${path.delimiter}${process.env.PATH}`);
      vi.stubEnv("FAKE_YARN_LOG", log);
      vi.stubEnv("FAKE_YARN_FAIL", "");
      vi.stubEnv("FAKE_YARN_BIG", "");
      vi.stubEnv("FAKE_YARN_LINES", "");
      vi.stubEnv("FAKE_YARN_ONE_LINE", "");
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

    it("runs the lint:arch script with an argument list", async () => {
      assert.deepEqual(await report(), { isCompliant: true, messages: [] });
      const limits = { maxBuffer: 16 * 1024 * 1024, shell: false };
      const call = { cwd: root, timeout: 30_000, signal: undefined };
      const options = { ...call, ...limits };
      assert.deepEqual(calls, [["execFile", "yarn", ["lint:arch"], options]]);
      assert.equal(fs.readFileSync(log, "utf8"), `<lint:arch><${root}>\n`);
    });

    it("reports each stderr line of a failed run", async () => {
      vi.stubEnv("FAKE_YARN_FAIL", "1");

      assert.deepEqual(await report(), {
        isCompliant: false,
        messages: ["first", "second"],
      });
    });

    it("is compliant when a passing run prints more than 1 MiB", async () => {
      vi.stubEnv("FAKE_YARN_BIG", "1");

      assert.deepEqual(await report(), { isCompliant: true, messages: [] });
    });

    const LEFT_OUT = "lint:arch output after 1 MiB was left out";

    it("reports only the whole lines in the first 1 MiB of stderr", async () => {
      vi.stubEnv("FAKE_YARN_LINES", "é lines");

      const { isCompliant, messages } = await report();

      assert.equal(isCompliant, false);
      // Each line is 9 bytes, so the limit falls inside one.
      assert.equal(messages.length, Math.floor((1024 * 1024) / 9) + 1);
      assert.equal(messages.pop(), LEFT_OUT);
      assert.deepEqual([...new Set(messages)], ["é lines"]);
    });

    it("reports no part of a line longer than 1 MiB", async () => {
      vi.stubEnv("FAKE_YARN_ONE_LINE", "1");

      assert.deepEqual(await report(), {
        isCompliant: false,
        messages: [LEFT_OUT],
      });
    });

    it("says so when yarn is not on PATH", async () => {
      vi.stubEnv("PATH", root);

      assert.deepEqual(await report(), {
        isCompliant: false,
        messages: ["yarn executable not found on PATH"],
      });
    });

    it("goes through a shell on Windows, with a fixed command", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        // Only the request is checked: this host has no cmd.exe to run it.
        await report();
      } finally {
        Object.defineProperty(process, "platform", platform);
      }

      const [name, file, args, options] = calls[0]!;
      assert.equal(calls.length, 1);
      assert.deepEqual(
        [name, file, args, (options as { shell: boolean }).shell],
        ["execFile", "yarn lint:arch", [], true],
      );
    });
  },
);
