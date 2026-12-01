import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Slice } from "@hexagen/shared";
import { evaluateContract } from "../../../commands/contract/evaluate.js";
import { ObserveError, observe } from "../../../commands/observe/index.js";
import { createScipPythonExtractor } from "../imports/scip-extractor.js";
import { safeReadBytesNoFollow } from "../imports/safe-read.js";
import {
  extractEdgesWithPort,
  type ImportEdgeExtractorInput,
} from "../imports/port.js";
import { createTsImportExtractor } from "../imports/ts-extractor.js";
import { runImportPass } from "../imports/pass.js";
import {
  decodeScipIndex,
  extractScipPythonEdges,
  MAX_SCIP_BYTES,
  SUPPORTED_SCIP_VERSIONS,
} from "../imports/scip-wire.js";

/* Minimal protobuf wire builder (test-only). */
function varint(n: number): number[] {
  const out: number[] = [];
  let value = n;
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value !== 0) byte |= 0x80;
    out.push(byte);
  } while (value !== 0);
  return out;
}
function tag(fieldNo: number, wire: number): number[] {
  return varint((fieldNo << 3) | wire);
}
function lenDelim(fieldNo: number, bytes: readonly number[]): number[] {
  return [...tag(fieldNo, 2), ...varint(bytes.length), ...bytes];
}
function str(text: string): number[] {
  return [...Buffer.from(text, "utf8")];
}
function message(parts: readonly number[][]): number[] {
  return parts.flat();
}
function occurrence(symbol: string, roles: number): number[] {
  return message([lenDelim(2, str(symbol)), [...tag(3, 0), ...varint(roles)]]);
}
function symbolInfo(symbol: string): number[] {
  return lenDelim(1, str(symbol));
}
function document(
  relativePath: string,
  language: string,
  occurrences: number[][] = [],
): number[] {
  return message([
    lenDelim(1, str(relativePath)),
    ...occurrences.map((o) => lenDelim(2, o)),
    lenDelim(4, str(language)),
  ]);
}
function metadata(version: string): number[] {
  return lenDelim(1, lenDelim(1, str(version)));
}
function indexBytes(parts: number[][]): Uint8Array {
  return Uint8Array.from(message(parts));
}
const VERSION = [...SUPPORTED_SCIP_VERSIONS][0];

const tmpDirs: string[] = [];

async function put(
  root: string,
  rel: string,
  body: string | Uint8Array,
): Promise<void> {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body);
}

async function mkRepo(
  files: Record<string, string | Uint8Array>,
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-scip-"));
  tmpDirs.push(root);
  for (const [rel, body] of Object.entries(files)) await put(root, rel, body);
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A"],
    { cwd: root, stdio: "ignore" },
  );
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "-m",
      "fixture",
      "--no-gpg-sign",
    ],
    { cwd: root, stdio: "ignore" },
  );
  return root;
}

afterEach(async () => {
  while (tmpDirs.length) {
    await fs.rm(tmpDirs.pop() as string, { recursive: true, force: true });
  }
});

function extractorInput(root: string): ImportEdgeExtractorInput {
  return {
    root,
    files: [],
    packages: [],
    maxFiles: 20_000,
    maxBytes: 256 * 1024 * 1024,
    maxMs: 30_000,
    now: () => 0,
    start: 0,
    notes: [],
  };
}

/** app.py references a symbol defined in other.py; optionally an unknown one.
 *  `withPyi` controls whether the index covers the walked `pkg/types.pyi`. */
function scipIndex(withUnknown = false, withPyi = true): Uint8Array {
  return indexBytes([
    metadata(VERSION),
    lenDelim(
      2,
      document("pkg/app.py", "python", [
        occurrence("pkg.other.mod.Member", 0),
        ...(withUnknown ? [occurrence("pkg.unknown.Thing", 0)] : []),
      ]),
    ),
    lenDelim(
      2,
      document("pkg/other.py", "python", [
        occurrence("pkg.other.mod.Member", 1),
      ]),
    ),
    ...(withPyi
      ? [
          lenDelim(
            2,
            document("pkg/types.pyi", "python", [
              occurrence("pkg.types.helper", 1),
            ]),
          ),
        ]
      : []),
    lenDelim(3, symbolInfo("pkg.other.mod.Member")),
  ]);
}

describe("createScipPythonExtractor refusals", () => {
  it("refuses empty SCIP index", async () => {
    const root = await mkRepo({ "empty.scip": new Uint8Array() });
    const extractor = createScipPythonExtractor({
      scipIndexPath: "empty.scip",
    });
    const result = await extractor.extract(extractorInput(root));
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("MALFORMED_SCIP");
  });

  it("refuses unreadable discovery file instead of treating as missing", async () => {
    const root = await mkRepo({ "real.scip": new Uint8Array([1]) });
    await fs.symlink(
      path.join(root, "real.scip"),
      path.join(root, "link.scip"),
    );
    const extractor = createScipPythonExtractor({ scipIndexPath: "link.scip" });
    const result = await extractor.extract(extractorInput(root));
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("HOSTILE_INPUT");
    await fs.symlink(path.join(root, "dir"), path.join(root, "sdir"));
    const deep = createScipPythonExtractor({
      scipIndexPath: "sdir/index.scip",
    });
    const deepResult = await deep.extract(extractorInput(root));
    expect(deepResult.collected).toBe(false);
    if (!deepResult.collected) expect(deepResult.code).toBe("HOSTILE_INPUT");
  });

  it("refuses malformed discovery record with typed error", async () => {
    const root = await mkRepo({
      "bad.scip": new Uint8Array([0x12, 0x20, 0x01]),
    });
    const extractor = createScipPythonExtractor({ scipIndexPath: "bad.scip" });
    const result = await extractor.extract(extractorInput(root));
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("MALFORMED_SCIP");
  });

  it("refuses unknown scip index version", async () => {
    const bytes = indexBytes([
      metadata("9.9.9"),
      lenDelim(2, document("a.py", "python")),
    ]);
    const root = await mkRepo({ "version.scip": bytes });
    const extractor = createScipPythonExtractor({
      scipIndexPath: "version.scip",
    });
    const result = await extractor.extract(extractorInput(root));
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("UNSUPPORTED_VERSION");
  });

  it("refuses non-array or sparse array in discovery input", async () => {
    const decoded = decodeScipIndex(scipIndex());
    if (!decoded.ok) throw new Error("decode failed");
    const nonArray = extractScipPythonEdges({
      ...decoded.index,
      documents: "nope",
    });
    expect(nonArray.collected).toBe(false);
    if (!nonArray.collected) expect(nonArray.code).toBe("HOSTILE_INPUT");
    const sparse = extractScipPythonEdges({
      ...decoded.index,
      documents: new Array(3),
    });
    expect(sparse.collected).toBe(false);
    if (!sparse.collected) expect(sparse.code).toBe("HOSTILE_INPUT");
    const port = await extractEdgesWithPort(createTsImportExtractor(), {
      ...extractorInput("."),
      files: "nope",
    });
    expect(port.collected).toBe(false);
    if (!port.collected) expect(port.code).toBe("HOSTILE_INPUT");
  });
});

describe("createScipPythonExtractor hostile input", () => {
  it("refuses null root or required discovery field", async () => {
    expect(
      (await extractEdgesWithPort(null, extractorInput("."))).collected,
    ).toBe(false);
    const noPath = createScipPythonExtractor(
      "" as unknown as { scipIndexPath: string },
    );
    const result = await noPath.extract(extractorInput("."));
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("HOSTILE_INPUT");
    const noBytes = await extractEdgesWithPort(createTsImportExtractor(), null);
    expect(noBytes.collected).toBe(false);
    if (!noBytes.collected) expect(noBytes.code).toBe("HOSTILE_INPUT");
  });

  it("refuses throwing getter and proxy trap without throwing", async () => {
    const hostile: Record<string, never> = {};
    Object.defineProperty(hostile, "scipIndexPath", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    const extractor = createScipPythonExtractor(
      hostile as unknown as { scipIndexPath: string },
    );
    const result = await extractor.extract(extractorInput("."));
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("HOSTILE_INPUT");
    const proxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("trap");
        },
      },
    );
    const trapped = createScipPythonExtractor(
      proxy as unknown as { scipIndexPath: string },
    );
    const trappedResult = await trapped.extract(extractorInput("."));
    expect(trappedResult.collected).toBe(false);
    if (!trappedResult.collected)
      expect(trappedResult.code).toBe("HOSTILE_INPUT");
  });

  it("refuses discovery parse on timeout", async () => {
    const root = await mkRepo({ "idx.scip": scipIndex() });
    const extractor = createScipPythonExtractor({ scipIndexPath: "idx.scip" });
    const input = extractorInput(root);
    const result = await extractor.extract({
      ...input,
      now: () => input.maxMs + 1,
    });
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("BOUNDS_EXCEEDED");
  });

  it("refuses discovery input when size or node budget is exhausted", async () => {
    const root = await mkRepo({ "idx.scip": scipIndex() });
    const tiny = createScipPythonExtractor({
      scipIndexPath: "idx.scip",
      maxScipBytes: 1,
    });
    const tinyResult = await tiny.extract(extractorInput(root));
    expect(tinyResult.collected).toBe(false);
    if (!tinyResult.collected) expect(tinyResult.code).toBe("BOUNDS_EXCEEDED");
  });

  it("clamps maxScipBytes to the 16 MiB bound before reading", async () => {
    const root = await mkRepo({
      "big.scip": new Uint8Array(MAX_SCIP_BYTES + 1),
    });
    const allocSpy = vi.spyOn(Buffer, "alloc");
    try {
      const extractor = createScipPythonExtractor({
        scipIndexPath: "big.scip",
        maxScipBytes: Number.POSITIVE_INFINITY,
      });
      const result = await extractor.extract(extractorInput(root));
      expect(result.collected).toBe(false);
      if (!result.collected) expect(result.code).toBe("BOUNDS_EXCEEDED");
      // No allocation may exceed the fixed 16 MiB bound, however the
      // caller set `maxScipBytes`.
      for (const call of allocSpy.mock.calls) {
        expect(call[0] as number).toBeLessThanOrEqual(MAX_SCIP_BYTES);
      }
    } finally {
      allocSpy.mockRestore();
    }
  });

  it("keeps an uncovered extension unread instead of claiming it was read", async () => {
    const root = await mkRepo({ "idx.scip": scipIndex(false, false) });
    const extractor = createScipPythonExtractor({ scipIndexPath: "idx.scip" });
    const input = {
      ...extractorInput(root),
      files: ["pkg/app.py", "pkg/other.py", "pkg/types.pyi"],
    };
    const result = await extractor.extract(input);
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.readExtensions.has("py")).toBe(true);
    expect(result.readExtensions.has("pyi")).toBe(false);
  });

  it("keeps an extension unread when only some of its walked files are indexed", async () => {
    const root = await mkRepo({ "idx.scip": scipIndex(false, true) });
    const extractor = createScipPythonExtractor({ scipIndexPath: "idx.scip" });
    const result = await extractor.extract({
      ...extractorInput(root),
      files: ["pkg/app.py", "pkg/other.py", "pkg/missing.py", "pkg/types.pyi"],
    });
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.readExtensions.has("py")).toBe(false);
    expect(result.readExtensions.has("pyi")).toBe(true);
  });

  it("drops rows whose source file is outside the walked files", async () => {
    const bytes = indexBytes([
      metadata(VERSION),
      lenDelim(
        2,
        document("pkg/app.py", "python", [
          occurrence("pkg.other.mod.Member", 0),
        ]),
      ),
      lenDelim(
        2,
        document("pkg/outside.py", "python", [
          occurrence("pkg.other.mod.Member", 0),
          occurrence("pkg.unknown.Thing", 0),
        ]),
      ),
      lenDelim(
        2,
        document("pkg/other.py", "python", [
          occurrence("pkg.other.mod.Member", 1),
        ]),
      ),
      lenDelim(3, symbolInfo("pkg.other.mod.Member")),
    ]);
    const root = await mkRepo({ "idx.scip": bytes });
    const extractor = createScipPythonExtractor({ scipIndexPath: "idx.scip" });
    const result = await extractor.extract({
      ...extractorInput(root),
      files: ["pkg/app.py", "pkg/other.py"],
    });
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.edges.map((e) => e.from)).toEqual(["pkg/app.py"]);
    expect(result.unresolved).toEqual([]);
  });

  it("stops edge extraction at the injected deadline", () => {
    const decoded = decodeScipIndex(scipIndex(true, true));
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    let calls = 0;
    const result = extractScipPythonEdges(decoded.index, {
      now: () => (++calls <= 1 ? 0 : 1_000),
      start: 0,
      maxMs: 10,
    });
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("BOUNDS_EXCEEDED");
    // A non-finite budget is refused rather than silently disabling the guard.
    const nan = extractScipPythonEdges(decoded.index, {
      now: () => 0,
      start: 0,
      maxMs: Number.NaN,
    });
    expect(nan.collected).toBe(false);
    // A deadline that passes only at the very last check (after the sort).
    let total = 0;
    extractScipPythonEdges(decoded.index, {
      now: () => {
        total += 1;
        return 0;
      },
      start: 0,
      maxMs: 10,
    });
    let seen = 0;
    const lastMinute = extractScipPythonEdges(decoded.index, {
      now: () => {
        seen += 1;
        return seen === total ? 1_000 : 0;
      },
      start: 0,
      maxMs: 10,
    });
    expect(lastMinute.collected).toBe(false);
    // Without a clock the same index extracts normally.
    expect(extractScipPythonEdges(decoded.index).collected).toBe(true);
  });

  it("refuses missing optional port method when invoked", async () => {
    const missingExtract = await extractEdgesWithPort(
      { id: "broken", readExtensions: new Set<string>() },
      extractorInput("."),
    );
    expect(missingExtract.collected).toBe(false);
    if (!missingExtract.collected) {
      expect(missingExtract.code).toBe("UNSUPPORTED_TYPE");
    }
    const badPreflight = await extractEdgesWithPort(
      { id: "broken", readExtensions: new Set<string>(), preflight: null },
      extractorInput("."),
    );
    expect(badPreflight.collected).toBe(false);
    if (!badPreflight.collected) {
      expect(badPreflight.code).toBe("UNSUPPORTED_TYPE");
    }
  });
});

describe("createTsImportExtractor", () => {
  it("preserves existing runImportPass behaviour unchanged", async () => {
    const root = await mkRepo({
      "package.json": JSON.stringify({ name: "fixture", private: true }),
      "src/a.ts": 'import { b } from "./b";\nexport const x = b;\n',
      "src/b.ts": "export const b = 1;\n",
    });
    const files = ["src/a.ts", "src/b.ts"];
    const input = extractorInput(root);
    const pass = await runImportPass({
      root,
      files,
      packages: [],
      maxFiles: input.maxFiles,
      maxBytes: input.maxBytes,
      maxMs: input.maxMs,
      now: input.now,
      start: input.start,
      notes: [],
    });
    const result = await createTsImportExtractor().extract({
      ...input,
      files,
    });
    expect(result.collected).toBe(true);
    expect(pass.collected).toBe(true);
    if (!result.collected || !pass.collected) return;
    expect(result.edges).toEqual(pass.edges);
    expect(result.unresolved).toEqual(pass.unresolved);
  });
});

const PY_REPO: Record<string, string> = {
  "package.json": JSON.stringify({ name: "pyslice", private: true }),
  "pkg/app.py":
    "from pkg.other import Member\n\ndef use():\n    return Member\n",
  "pkg/other.py": "class Member:\n    pass\n",
  "pkg/types.pyi": "def helper() -> int: ...\n",
};

function sliceFor(paths: string[]): Slice {
  return {
    schemaVersion: "1",
    id: "slice",
    repo: {},
    paths,
    excludes: [],
    createdBy: "test",
    createdAt: new Date().toISOString(),
  } as unknown as Slice;
}

describe("observe with a SCIP index", () => {
  it("emits Python edges and leaves unreadLanguages empty for py and pyi", async () => {
    const root = await mkRepo({
      ...PY_REPO,
      "pkg/scip-python.scip": scipIndex(),
    });
    const report = await observe({ root, scipIndex: "pkg/scip-python.scip" });
    expect(report.edges.collected).toBe(true);
    if (!report.edges.collected) return;
    expect(report.edges.unreadLanguages).toEqual([]);
    expect(report.edges.items).toContainEqual({
      from: "pkg/app.py",
      to: "pkg/other.py",
      specifier: "pkg.other.mod.Member",
    });
    expect(report.unresolved.collected).toBe(true);
  });

  it("names py and pyi as unread when no SCIP extractor succeeds", async () => {
    const root = await mkRepo(PY_REPO);
    const report = await observe({ root });
    expect(report.edges.collected).toBe(true);
    if (!report.edges.collected) return;
    expect(report.edges.unreadLanguages).toContain("py");
    expect(report.edges.unreadLanguages).toContain("pyi");
  });

  it("keeps pyi unread when a partial index does not cover the pyi file", async () => {
    const root = await mkRepo({
      ...PY_REPO,
      "pkg/scip-python.scip": scipIndex(false, false),
    });
    const report = await observe({ root, scipIndex: "pkg/scip-python.scip" });
    expect(report.edges.collected).toBe(true);
    if (!report.edges.collected) return;
    expect(report.edges.unreadLanguages).toEqual(["pyi"]);
  });

  it("passes evaluateContract for a Python slice (clean and violating)", async () => {
    const cleanRoot = await mkRepo({
      ...PY_REPO,
      "pkg/scip-python.scip": scipIndex(),
    });
    const cleanReport = await observe({
      root: cleanRoot,
      scipIndex: "pkg/scip-python.scip",
    });
    const clean = evaluateContract({
      slice: sliceFor(["pkg/"]),
      contract: undefined,
      observed: cleanReport,
      files: ["pkg/app.py", "pkg/other.py", "pkg/types.pyi"],
    });
    expect(clean.incomplete).toBeNull();
    expect(clean.violations).toEqual([]);

    const violatingRoot = await mkRepo({
      ...PY_REPO,
      "pkg/scip-python.scip": scipIndex(true),
    });
    const violatingReport = await observe({
      root: violatingRoot,
      scipIndex: "pkg/scip-python.scip",
    });
    const violating = evaluateContract({
      slice: sliceFor(["pkg/"]),
      contract: undefined,
      observed: violatingReport,
      files: ["pkg/app.py", "pkg/other.py", "pkg/types.pyi"],
    });
    expect(violating.incomplete).toBeNull();
    expect(violating.violations).toContainEqual({
      rule: expect.any(String),
      file: "pkg/app.py",
      specifier: "pkg.unknown.Thing",
      severity: "error",
    });
  });
});

describe("pinned-handle no-follow reads", () => {
  it("reads through pinned directory handles, so a swapped component cannot redirect the lookup", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-pin-"));
    tmpDirs.push(root);
    await put(root, "d/sub/index.scip", "MAGIC-BYTES");
    await put(root, "else/sub/index.scip", "TAMPERED");
    const realOpen = fs.open.bind(fs);
    let swapped = false;
    const spy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (p: unknown, flags?: unknown) => {
        const handle = await realOpen(p as string, flags as number);
        // Simulate the race: the moment the walk opens `d` by pathname,
        // an attacker swaps it for a symlink to a look-alike directory.
        if (!swapped && typeof p === "string" && p === path.join(root, "d")) {
          swapped = true;
          await fs.rename(path.join(root, "d"), path.join(root, "d.real"));
          await fs.symlink(path.join(root, "else"), path.join(root, "d"));
        }
        return handle;
      });
    try {
      const read = await safeReadBytesNoFollow(root, "d/sub/index.scip", 1024);
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.bytes.toString("utf8")).toBe("MAGIC-BYTES");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("hostile option accessors", () => {
  it("refuses hostile accessor limits on the scip extractor", async () => {
    const hostile: Record<string, unknown> = { scipIndexPath: "idx.scip" };
    Object.defineProperty(hostile, "maxScipBytes", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    const extractor = createScipPythonExtractor(hostile as never);
    const result = await extractor.extract(extractorInput("."));
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("HOSTILE_INPUT");
  });

  it("refuses hostile observe option accessors through the typed path", async () => {
    const root = await mkRepo(PY_REPO);
    const hostileDontTouch: Record<string, unknown> = { root };
    Object.defineProperty(hostileDontTouch, "dontTouch", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    await expect(observe(hostileDontTouch as never)).rejects.toBeInstanceOf(
      ObserveError,
    );
    await expect(observe(hostileDontTouch as never)).rejects.toThrow(
      /observe options rejected/,
    );
    const hostileMaxFiles: Record<string, unknown> = { root };
    Object.defineProperty(hostileMaxFiles, "maxFiles", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    await expect(observe(hostileMaxFiles as never)).rejects.toBeInstanceOf(
      ObserveError,
    );
  });
});

describe("port boundary result validation", () => {
  const makePort = (result: unknown) => ({
    id: "hostile",
    readExtensions: new Set<string>(),
    async extract() {
      return result;
    },
  });

  it("refuses malformed extractor success results", async () => {
    const nullEdges = await extractEdgesWithPort(
      makePort({
        collected: true,
        readExtensions: new Set(["py"]),
        edges: null,
        unresolved: [],
      }),
      extractorInput("."),
    );
    expect(nullEdges.collected).toBe(false);
    if (!nullEdges.collected) {
      expect(nullEdges.code).toBe("UNSUPPORTED_TYPE");
    }
    const nonSetExtensions = await extractEdgesWithPort(
      makePort({
        collected: true,
        readExtensions: "py",
        edges: [],
        unresolved: [],
      }),
      extractorInput("."),
    );
    expect(nonSetExtensions.collected).toBe(false);
    if (!nonSetExtensions.collected) {
      expect(nonSetExtensions.code).toBe("UNSUPPORTED_TYPE");
    }
    const badRows = await extractEdgesWithPort(
      makePort({
        collected: true,
        readExtensions: new Set(["py"]),
        edges: [{ from: "a", to: "b", specifier: "s" }],
        unresolved: [null],
      }),
      extractorInput("."),
    );
    expect(badRows.collected).toBe(false);
    if (!badRows.collected) {
      expect(badRows.code).toBe("UNSUPPORTED_TYPE");
    }
  });

  it("still accepts a well-formed success result", async () => {
    const good = await extractEdgesWithPort(
      makePort({
        collected: true,
        readExtensions: new Set(["py"]),
        coverage: { py: "covered" },
        edges: [],
        unresolved: [],
      }),
      extractorInput("."),
    );
    expect(good.collected).toBe(true);
  });
});
