// packages/ontology/__tests__/readRegularFile.test.ts
//
// The bounded file reader of the Node adapters, and the two SQL readers on a
// named pipe. Windows has no `mkfifo`, so the pipe tests are skipped there, as is the link
// test.

import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  readRegularFile,
  readRegularFileSync,
} from "../src/adapters/node/readRegularFile.js";
import { readSqlDdlSnapshotFromNode } from "../src/adapters/node/sqlDdl.js";
import { readStoredProcedureProposalsFromNode } from "../src/adapters/node/storedProcedures.js";

const LIMIT = 100 * 1024;
const NO_PIPES = process.platform === "win32";

let dir: string;
let pipe: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "read-regular-file-"));
  pipe = join(dir, "pipe.sql");
  if (!NO_PIPES) execFileSync("mkfifo", [pipe]);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, size: number): string {
  const path = join(dir, name);
  writeFileSync(path, Buffer.alloc(size, "a"));
  return path;
}

const readers = [
  ["readRegularFile", readRegularFile],
  [
    "readRegularFileSync",
    async (path: string, limit: number) => readRegularFileSync(path, limit),
  ],
] as const;

describe.each(readers)("%s", (name, read) => {
  it.skipIf(NO_PIPES)(
    "a named pipe is refused within one second",
    async () => {
      expect(await read(pipe, LIMIT)).toEqual({
        success: false,
        failure: { kind: "not-regular" },
      });
    },
    1000,
  );

  // Making a symlink needs extra privileges on Windows, and it has no
  // O_NOFOLLOW to refuse one with.
  it.skipIf(process.platform === "win32")("a link is refused", async () => {
    const link = join(dir, `${name}-link`);
    symlinkSync(write(`${name}-target`, 3), link);
    expect(await read(link, LIMIT)).toMatchObject({
      success: false,
      failure: { kind: "open" },
    });
  });

  it("a file one byte over the limit is refused, one at the limit is read", async () => {
    const at = await read(write(`${name}-at`, LIMIT), LIMIT);
    expect(at.success && at.bytes.length).toBe(LIMIT);
    expect(await read(write(`${name}-over`, LIMIT + 1), LIMIT)).toEqual({
      success: false,
      failure: { kind: "too-large", size: LIMIT + 1 },
    });
  });
});

describe("readRegularFileSync", () => {
  it("a file that grows while it is read is refused", () => {
    const path = write("growing", LIMIT);
    // The inspection runs after the size check and before the first read.
    const result = readRegularFileSync(path, LIMIT, () => {
      appendFileSync(path, "b");
      return null;
    });
    expect(result).toEqual({ success: false, failure: { kind: "grew" } });
  });
});

describe.skipIf(NO_PIPES)("SQL readers on a named pipe", () => {
  it.each([
    ["readSqlDdlSnapshotFromNode", readSqlDdlSnapshotFromNode],
    [
      "readStoredProcedureProposalsFromNode",
      readStoredProcedureProposalsFromNode,
    ],
  ] as const)(
    "%s: a named pipe is refused within one second",
    async (_name, read) => {
      const result = await read({ files: [pipe] });
      expect(result).toMatchObject({
        success: false,
        error: { code: "HOSTILE_INPUT", path: pipe },
      });
    },
    1000,
  );
});
