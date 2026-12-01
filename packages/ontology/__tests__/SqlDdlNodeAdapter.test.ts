// packages/ontology/__tests__/SqlDdlNodeAdapter.test.ts
//
// Node adapter tests for readSqlDdlSnapshotFromNode: options/files
// validation, O_NOFOLLOW, bounded reads, and deterministic merging.

import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileHandle } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OntologyCodecError } from "../src/core/OntologyAst.js";
import { serializeBriefJson } from "../src/core/WorkOrderTarget.js";
import { readSqlDdlSnapshotFromNode } from "../src/adapters/node/sqlDdl.js";
import {
  MAX_DISCOVERY_FILES,
  MAX_DISCOVERY_SOURCE_BYTES,
} from "../src/core/SqlDdlReader.js";

const GOOD_DDL = "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sql-ddl-adapter-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content, "utf8");
  return path;
}

describe("readSqlDdlSnapshotFromNode", () => {
  it("refuses null, undefined, non-object, array, and throwing getter options in readSqlDdlSnapshotFromNode", async () => {
    const file = write("good.sql", GOOD_DDL);
    for (const bad of [null, undefined, 42, "nope", true, [file]]) {
      const result = await readSqlDdlSnapshotFromNode(bad as never);
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("HOSTILE_INPUT");
      expect(result.error.path).toBe("readSqlDdlSnapshotFromNode.options");
    }
    const throwingGetter = {
      get files(): string[] {
        throw new Error("boom");
      },
    };
    const accessor = await readSqlDdlSnapshotFromNode(throwingGetter as never);
    expect(accessor.success).toBe(false);
    if (!accessor.success) {
      expect(accessor.error.code).toBe("HOSTILE_INPUT");
    }
    const accessorNow = await readSqlDdlSnapshotFromNode({
      files: [file],
      get now(): number {
        throw new Error("boom");
      },
    } as never);
    expect(accessorNow.success).toBe(false);
    if (!accessorNow.success) {
      expect(accessorNow.error.code).toBe("HOSTILE_INPUT");
    }
  });

  it("refuses non-array or sparse array in files option", async () => {
    for (const bad of [42, "a.sql", null, undefined, {}]) {
      const result = await readSqlDdlSnapshotFromNode({
        files: bad as never,
      } as never);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe("MALFORMED_ONTOLOGY");
        expect(result.error.path).toBe("files");
      }
    }
    const sparse = new Array<string>(3);
    sparse[0] = "x";
    const sparseResult = await readSqlDdlSnapshotFromNode({
      files: sparse,
    });
    expect(sparseResult.success).toBe(false);
    if (!sparseResult.success) {
      expect(sparseResult.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(sparseResult.error.path).toBe("files");
    }
  });

  it("refuses null or undefined source or file entry", async () => {
    const nullEntry = await readSqlDdlSnapshotFromNode({
      files: [null as unknown as string],
    });
    expect(nullEntry.success).toBe(false);
    if (!nullEntry.success) {
      expect(nullEntry.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(nullEntry.error.path).toBe("files[0]");
    }
    const undefinedEntry = await readSqlDdlSnapshotFromNode({
      files: [undefined as unknown as string],
    });
    expect(undefinedEntry.success).toBe(false);
    if (!undefinedEntry.success) {
      expect(undefinedEntry.error.code).toBe("MALFORMED_ONTOLOGY");
    }
    const nullSource = await readSqlDdlSnapshotFromNode({
      files: [write("nullsrc.sql", GOOD_DDL)],
      source: null as unknown as string,
    });
    expect(nullSource.success).toBe(false);
    if (!nullSource.success) {
      expect(nullSource.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(nullSource.error.path).toBe("source");
    }
  });

  it("refuses accessor and throwing-reflection file entries", async () => {
    const accessorFiles: string[] = ["", "", ""];
    Object.defineProperty(accessorFiles, 0, {
      get() {
        return "/etc/passwd";
      },
      enumerable: true,
      configurable: true,
    });
    const accessor = await readSqlDdlSnapshotFromNode({
      files: accessorFiles,
    });
    expect(accessor.success).toBe(false);
    if (!accessor.success) {
      expect(accessor.error).toBeInstanceOf(OntologyCodecError);
      expect(accessor.error.code).toBe("HOSTILE_INPUT");
      expect(accessor.error.path).toBe("files[0]");
    }
    const throwingFiles: string[] = ["", ""];
    Object.defineProperty(throwingFiles, 0, {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
      configurable: true,
    });
    const throwing = await readSqlDdlSnapshotFromNode({ files: throwingFiles });
    expect(throwing.success).toBe(false);
    if (!throwing.success) {
      expect(throwing.error.code).toBe("HOSTILE_INPUT");
      expect(throwing.error.path).toBe("files[0]");
    }
  });

  it("fails closed when O_NOFOLLOW is unavailable on the platform", async () => {
    const file = write("nofollow.sql", GOOD_DDL);
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return {
        ...actual,
        constants: { ...actual.constants, O_NOFOLLOW: undefined },
      };
    });
    try {
      vi.resetModules();
      const { readSqlDdlSnapshotFromNode: readWithoutNofollow } =
        await import("../src/adapters/node/sqlDdl.js");
      const result = await readWithoutNofollow({ files: [file] });
      expect(result.success).toBe(false);
      if (!result.success) {
        // instanceof is meaningless here: resetModules re-evaluates the
        // OntologyAst module, so the error's class is a fresh binding.
        expect(result.error.code).toBe("HOSTILE_INPUT");
        expect(result.error.path).toBe(file);
      }
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });

  it("refuses unreadable or symlinked DDL file instead of treating as missing", async () => {
    const missing = join(dir, "does-not-exist.sql");
    const enoent = await readSqlDdlSnapshotFromNode({ files: [missing] });
    expect(enoent.success).toBe(false);
    if (!enoent.success) {
      expect(enoent.error).toBeInstanceOf(OntologyCodecError);
      expect(enoent.error.code).toBe("HOSTILE_INPUT");
      expect(enoent.error.path).toBe(missing);
    }

    const target = write("target.sql", GOOD_DDL);
    const link = join(dir, "link.sql");
    symlinkSync(target, link);
    const symlinked = await readSqlDdlSnapshotFromNode({ files: [link] });
    expect(symlinked.success).toBe(false);
    if (!symlinked.success) {
      expect(symlinked.error.code).toBe("HOSTILE_INPUT");
      expect(symlinked.error.path).toBe(link);
    }

    const locked = write("locked.sql", GOOD_DDL);
    chmodSync(locked, 0o000);
    try {
      const lockedResult = await readSqlDdlSnapshotFromNode({
        files: [locked],
      });
      if (!lockedResult.success) {
        // On non-root hosts the open fails with EACCES; refuse as hostile.
        expect(lockedResult.error.code).toBe("HOSTILE_INPUT");
      }
    } finally {
      chmodSync(locked, 0o644);
    }
  });

  it("refuses files over MAX_DISCOVERY_FILES", async () => {
    const files = Array.from({ length: MAX_DISCOVERY_FILES + 1 }, () =>
      write(`pad-${Math.random()}.sql`, GOOD_DDL).toString(),
    );
    const result = await readSqlDdlSnapshotFromNode({ files });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
      expect(result.error.path).toBe("MAX_DISCOVERY_FILES");
    }
  });

  it("refuses DDL input when the byte budget is exhausted before allocation and across files", async () => {
    // A single file whose st.size alone exceeds the budget.
    const big = write(
      "big.sql",
      `${"-- pad\n".repeat(Math.ceil(MAX_DISCOVERY_SOURCE_BYTES / 7))}`,
    );
    const bigResult = await readSqlDdlSnapshotFromNode({ files: [big] });
    expect(bigResult.success).toBe(false);
    if (!bigResult.success) {
      expect(bigResult.error.code).toBe("BOUNDS_EXCEEDED");
      expect(bigResult.error.path).toBe("MAX_DISCOVERY_SOURCE_BYTES");
    }

    // Cumulative budget: each file is fine alone, the pair is refused.
    const half = "-- pad\n".repeat(
      Math.ceil((MAX_DISCOVERY_SOURCE_BYTES * 0.6) / 7),
    );
    const f1 = write("half1.sql", half);
    const f2 = write("half2.sql", half);
    const cumulative = await readSqlDdlSnapshotFromNode({ files: [f1, f2] });
    expect(cumulative.success).toBe(false);
    if (!cumulative.success) {
      expect(cumulative.error.code).toBe("BOUNDS_EXCEEDED");
      expect(cumulative.error.path).toBe("MAX_DISCOVERY_SOURCE_BYTES");
    }
  });

  it("refuses a hostile clock", async () => {
    const file = write("clock.sql", GOOD_DDL);
    const throwing = await readSqlDdlSnapshotFromNode({
      files: [file],
      now: () => {
        throw new Error("clock boom");
      },
    });
    expect(throwing.success).toBe(false);
    if (!throwing.success) {
      expect(throwing.error.code).toBe("HOSTILE_INPUT");
      expect(throwing.error.path).toBe("timeout");
    }
    const missingPort = await readSqlDdlSnapshotFromNode({
      files: [file],
      useCustomClock: true,
    });
    expect(missingPort.success).toBe(false);
    if (!missingPort.success) {
      expect(missingPort.error.code).toBe("UNSUPPORTED_TYPE");
      expect(missingPort.error.path).toBe("now");
    }
  });

  it("merges multiple files into a deterministic snapshot with the default source", async () => {
    const b = write("b.sql", "CREATE TABLE zebra (id INTEGER);");
    const a = write("a.sql", "CREATE TABLE apple (id INTEGER);");
    const result = await readSqlDdlSnapshotFromNode({ files: [b, a] });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.source).toBe("sql-ddl");
    expect(result.value.tables.map((t) => t.name)).toEqual(["apple", "zebra"]);
    expect(serializeBriefJson(result.value)).toBe(
      serializeBriefJson({
        source: "sql-ddl",
        tables: [
          { name: "apple", columns: [{ name: "id", type: "INTEGER" }] },
          { name: "zebra", columns: [{ name: "id", type: "INTEGER" }] },
        ],
      }),
    );
  });

  it("refuses duplicate table names across files", async () => {
    const f1 = write("dup1.sql", GOOD_DDL);
    const f2 = write("dup2.sql", GOOD_DDL);
    const result = await readSqlDdlSnapshotFromNode({ files: [f1, f2] });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("DUPLICATE_NAME");
      expect(result.error.path).toBe("tables");
    }
  });

  it("uses the provided source label verbatim", async () => {
    const file = write("src.sql", GOOD_DDL);
    const result = await readSqlDdlSnapshotFromNode({
      files: [file],
      source: "custom-source",
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.source).toBe("custom-source");
  });

  it("reads files only from the validated descriptor snapshot, never re-reading files[i]", async () => {
    const file = write("proxy-get.sql", GOOD_DDL);
    // A proxy whose `get` trap throws for index reads: descriptor validation
    // (getOwnPropertyDescriptor) passes, so the old code that re-read
    // `files[i]` afterwards threw out of the adapter. The snapshot taken
    // during validation must be used instead, and the trap never invoked.
    const hostile = new Proxy([file] as string[], {
      get(target, prop) {
        if (prop === "0") throw new Error("hostile get trap");
        return Reflect.get(target, prop);
      },
    });
    const result = await readSqlDdlSnapshotFromNode({ files: hostile });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.tables.map((t) => t.name)).toEqual(["items"]);
  });

  it("refuses a files proxy whose length read throws with a typed HOSTILE_INPUT error", async () => {
    const file = write("proxy-length.sql", GOOD_DDL);
    const hostile = new Proxy([file] as string[], {
      get(target, prop) {
        if (prop === "length") throw new Error("hostile length trap");
        return Reflect.get(target, prop);
      },
    });
    const result = await readSqlDdlSnapshotFromNode({ files: hostile });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("HOSTILE_INPUT");
      expect(result.error.path).toBe("files");
    }
  });

  it("refuses a descriptor whose close rejects instead of letting the rejection escape", async () => {
    const file = write("close-boom.sql", GOOD_DDL);
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>();
      return {
        ...actual,
        open: async (path: string, flags: number) => {
          const real = await actual.open(path, flags);
          return {
            stat: real.stat.bind(real),
            read: real.read.bind(real),
            close: async () => {
              throw new Error("close boom");
            },
          } as unknown as FileHandle;
        },
      };
    });
    try {
      vi.resetModules();
      const { readSqlDdlSnapshotFromNode: readWithBadClose } =
        await import("../src/adapters/node/sqlDdl.js");
      const result = await readWithBadClose({ files: [file] });
      expect(result.success).toBe(false);
      if (!result.success) {
        // instanceof is meaningless here: resetModules re-evaluates the
        // OntologyAst module, so the error's class is a fresh binding.
        expect(result.error.code).toBe("HOSTILE_INPUT");
        expect(result.error.path).toBe(file);
      }
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.resetModules();
    }
  });
});
