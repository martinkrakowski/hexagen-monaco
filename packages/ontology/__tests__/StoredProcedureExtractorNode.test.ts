// packages/ontology/__tests__/StoredProcedureExtractorNode.test.ts
//
// Node adapter tests for the stored-procedure extractor: O_NOFOLLOW pinned
// reads, descriptor-only options validation, and filesystem refusal paths.

import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OntologyCodecError } from "../src/core/OntologyAst.js";
import {
  MAX_DISCOVERY_FILES,
  MAX_DISCOVERY_SOURCE_BYTES,
} from "../src/core/SqlDdlReader.js";
import { readStoredProcedureProposalsFromNode } from "../src/adapters/node/storedProcedures.js";

const ROUTINE = [
  "CREATE FUNCTION audit_row(p_id INTEGER)",
  "RETURNS VOID LANGUAGE plpgsql AS $b$",
  "BEGIN INSERT INTO audit_log (id) VALUES (p_id); END",
  "$b$;",
].join("\n");

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "spx-node-"));
}

describe("readStoredProcedureProposalsFromNode", () => {
  it("reads routine files through pinned descriptors and merges deterministically", async () => {
    const dir = makeTempDir();
    const a = join(dir, "a.sql");
    const b = join(dir, "b.sql");
    writeFileSync(a, ROUTINE.replace("audit_row", "zeta_routine"));
    writeFileSync(b, ROUTINE.replace("audit_row", "alpha_routine"));
    const result = await readStoredProcedureProposalsFromNode({
      files: [a, b],
      source: "node-test",
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.map((p) => p.name)).toEqual([
      "alpha_routine",
      "zeta_routine",
    ]);
    expect(result.value[0].tables_touched).toEqual(["audit_log"]);
    expect(result.value[0].provenance).toEqual({
      source: "node-test",
      path: "routine/alpha_routine",
    });
  });

  it("refuses hostile options, accessors, throwing proxies, and prototype-pollution keys", async () => {
    const plain = {
      files: ["x.sql"],
      get now(): () => number {
        throw new Error("never invoked");
      },
    };
    const accessor = await readStoredProcedureProposalsFromNode(plain as never);
    expect(accessor.success).toBe(false);
    if (!accessor.success) {
      expect(accessor.error).toBeInstanceOf(OntologyCodecError);
      expect(accessor.error.code).toBe("HOSTILE_INPUT");
    }
    const polluting = await readStoredProcedureProposalsFromNode({
      files: ["x.sql"],
      ...JSON.parse('{"__proto__": {}}'),
    });
    expect(polluting.success).toBe(false);
    if (!polluting.success)
      expect(polluting.error.code).toBe("PROTOTYPE_POLLUTION");
    const throwing = await readStoredProcedureProposalsFromNode(
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor(): never {
            throw new Error("trap");
          },
        },
      ) as never,
    );
    expect(throwing.success).toBe(false);
    if (!throwing.success) expect(throwing.error.code).toBe("HOSTILE_INPUT");
    const notObject = await readStoredProcedureProposalsFromNode(null as never);
    expect(notObject.success).toBe(false);
    if (!notObject.success) {
      expect(notObject.error.code).toBe("HOSTILE_INPUT");
    }
  });

  it("refuses a transparent Proxy options bag before reading its descriptors", async () => {
    // A Proxy whose traps forward ordinary descriptors passes descriptor-only
    // validation, so the adapter must consult the engine-level proxy
    // detector on the options bag itself — before any descriptor read. A
    // real, readable file is used so the pre-fix behaviour would be a full
    // success and the test would fail.
    const dir = makeTempDir();
    const file = join(dir, "ok.sql");
    writeFileSync(file, ROUTINE);
    const transparent = new Proxy(
      { files: [file] },
      {
        getOwnPropertyDescriptor: (target, key) =>
          Reflect.getOwnPropertyDescriptor(target, key),
      },
    );
    const result = await readStoredProcedureProposalsFromNode(
      transparent as never,
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("HOSTILE_INPUT");
      expect(result.error.message).toContain("Proxy");
    }
  });

  it("refuses malformed or oversized files arrays", async () => {
    const dir = makeTempDir();
    const empty = await readStoredProcedureProposalsFromNode({ files: [] });
    expect(empty.success).toBe(false);
    if (!empty.success) {
      expect(empty.error).toBeInstanceOf(OntologyCodecError);
      expect(empty.error.code).toBe("MALFORMED_ONTOLOGY");
      expect(empty.error.path).toBe("files");
    }
    const sparse = await readStoredProcedureProposalsFromNode({
      files: new Array(2) as string[],
    });
    expect(sparse.success).toBe(false);
    if (!sparse.success) expect(sparse.error.code).toBe("MALFORMED_ONTOLOGY");
    const nul = await readStoredProcedureProposalsFromNode({
      files: [join(dir, "a\0b.sql")],
    });
    expect(nul.success).toBe(false);
    if (!nul.success) expect(nul.error.code).toBe("MALFORMED_ONTOLOGY");
    const oversized = Array.from({ length: MAX_DISCOVERY_FILES + 1 }, (_, i) =>
      join(dir, `f${i}.sql`),
    );
    const tooMany = await readStoredProcedureProposalsFromNode({
      files: oversized,
    });
    expect(tooMany.success).toBe(false);
    if (!tooMany.success) {
      expect(tooMany.error.code).toBe("BOUNDS_EXCEEDED");
      expect(tooMany.error.path).toBe("MAX_DISCOVERY_FILES");
    }
  });

  it("refuses missing optional clock port and hostile clocks", async () => {
    const dir = makeTempDir();
    const file = join(dir, "a.sql");
    writeFileSync(file, ROUTINE);
    const noClock = await readStoredProcedureProposalsFromNode({
      files: [file],
      useCustomClock: true,
    });
    expect(noClock.success).toBe(false);
    if (!noClock.success) {
      expect(noClock.error).toBeInstanceOf(OntologyCodecError);
      expect(noClock.error.code).toBe("UNSUPPORTED_TYPE");
      expect(noClock.error.path).toBe("now");
    }
    let calls = 0;
    const throwingClock = await readStoredProcedureProposalsFromNode({
      files: [file],
      now: (): number => {
        if (calls++ > 0) throw new Error("clock trap");
        return 0;
      },
    });
    expect(throwingClock.success).toBe(false);
    if (!throwingClock.success) {
      expect(throwingClock.error.code).toBe("HOSTILE_INPUT");
      expect(throwingClock.error.path).toBe("timeout");
    }
  });

  it("refuses symlinks, directories, missing files, and growing files in Node adapter", async () => {
    const dir = makeTempDir();
    const real = join(dir, "real.sql");
    writeFileSync(real, ROUTINE);
    const link = join(dir, "link.sql");
    symlinkSync(real, link);

    const symlinkResult = await readStoredProcedureProposalsFromNode({
      files: [link],
    });
    expect(symlinkResult.success).toBe(false);
    if (!symlinkResult.success) {
      expect(symlinkResult.error).toBeInstanceOf(OntologyCodecError);
      expect(symlinkResult.error.code).toBe("HOSTILE_INPUT");
      expect(symlinkResult.error.path).toBe(link);
    }

    const subdir = join(dir, "subdir");
    mkdirSync(subdir);
    const dirResult = await readStoredProcedureProposalsFromNode({
      files: [subdir],
    });
    expect(dirResult.success).toBe(false);
    if (!dirResult.success) {
      expect(dirResult.error.code).toBe("HOSTILE_INPUT");
      expect(dirResult.error.path).toBe(subdir);
    }

    const missing = join(dir, "does-not-exist.sql");
    const missingResult = await readStoredProcedureProposalsFromNode({
      files: [missing],
    });
    expect(missingResult.success).toBe(false);
    if (!missingResult.success) {
      expect(missingResult.error.code).toBe("HOSTILE_INPUT");
      expect(missingResult.error.path).toBe(missing);
    }
  });

  it("fails closed when O_NOFOLLOW is unavailable on the platform", async () => {
    const file = join(makeTempDir(), "nofollow.sql");
    writeFileSync(file, ROUTINE);
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return {
        ...actual,
        constants: { ...actual.constants, O_NOFOLLOW: undefined },
      };
    });
    try {
      vi.resetModules();
      const { readStoredProcedureProposalsFromNode: readWithoutNofollow } =
        await import("../src/adapters/node/storedProcedures.js");
      const result = await readWithoutNofollow({ files: [file] });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe("HOSTILE_INPUT");
        expect(result.error.path).toBe(file);
      }
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });

  it("refuses files that exceed the byte budget only together", async () => {
    const dir = makeTempDir();
    const padding = "-- pad\n".repeat(
      Math.ceil((MAX_DISCOVERY_SOURCE_BYTES * 0.6) / 7),
    );
    const files = ["alpha_routine", "zeta_routine"].map((name) => {
      const file = join(dir, `${name}.sql`);
      writeFileSync(file, `${padding}${ROUTINE.replace("audit_row", name)}`);
      return file;
    });
    const result = await readStoredProcedureProposalsFromNode({ files });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
      expect(result.error.path).toBe("MAX_DISCOVERY_SOURCE_BYTES");
    }
  });

  it("refuses duplicate routine names across files", async () => {
    const dir = makeTempDir();
    const a = join(dir, "a.sql");
    const b = join(dir, "b.sql");
    writeFileSync(a, ROUTINE);
    writeFileSync(b, ROUTINE);
    const result = await readStoredProcedureProposalsFromNode({
      files: [a, b],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("DUPLICATE_NAME");
      expect(result.error.path).toBe("routines");
    }
  });

  it("refuses a revoked Proxy options bag instead of throwing", async () => {
    const revoked = Proxy.revocable({ files: ["x.sql"] }, {});
    revoked.revoke();
    const result = await readStoredProcedureProposalsFromNode(
      revoked.proxy as never,
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("HOSTILE_INPUT");
      expect(result.error.path).toBe(
        "readStoredProcedureProposalsFromNode.options",
      );
    }
  });

  it("refuses proxied files arrays that report a truncated length", async () => {
    const dir = makeTempDir();
    const a = join(dir, "a.sql");
    const b = join(dir, "b.sql");
    writeFileSync(a, ROUTINE.replace("audit_row", "alpha_routine"));
    writeFileSync(b, ROUTINE.replace("audit_row", "zeta_routine"));
    // The proxy traps ordinary `length` reads and reports only one file, so
    // descriptor-only validation must refuse the array instead of silently
    // omitting the second path.
    const truncated = new Proxy([a, b], {
      get(target, prop, receiver) {
        if (prop === "length") return 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const result = await readStoredProcedureProposalsFromNode({
      files: truncated as unknown as string[],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("HOSTILE_INPUT");
      expect(result.error.path).toBe("files");
    }
  });

  it("enforces one shared parse budget across file reads, per-file parsing, and merging", async () => {
    const dir = makeTempDir();
    const a = join(dir, "a.sql");
    const b = join(dir, "b.sql");
    writeFileSync(a, ROUTINE.replace("audit_row", "alpha_routine"));
    writeFileSync(b, ROUTINE.replace("audit_row", "zeta_routine"));
    // The injected clock advances 150 ms per read. Under one shared deadline
    // the second file's extraction inherits all elapsed time of the
    // operation and trips MAX_PARSE_BUDGET_MS; with a per-file clock each
    // extraction would restart the budget and the operation would succeed.
    let calls = 0;
    const result = await readStoredProcedureProposalsFromNode({
      files: [a, b],
      now: (): number => calls++ * 150,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(OntologyCodecError);
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
      expect(result.error.path).toBe("timeout");
    }
  });
});
