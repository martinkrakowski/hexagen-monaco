// packages/sync/__tests__/observe-coverage.test.ts
//
// Lane HXO27 unit tests: explicit extractor coverage (D15). The SCIP Python
// extractor and the TypeScript lexical pass must report per-extension
// coverage ("covered" | "partial" | "none"), the port must refuse hostile or
// missing coverage maps, and `edgesComplete` must return false for anything
// other than "covered". Every title states what the test asserts; each body
// proves it.

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  edgesComplete,
  type ObservedReport,
  type Slice,
} from "@hexagen/shared";
import {
  extractEdgesWithPort,
  type ImportEdgeExtractorInput,
} from "../src/commands/observe/imports/port.js";
import { observe } from "../src/commands/observe/index.js";
import { evaluateContract } from "../src/commands/contract/evaluate.js";
import { createScipPythonExtractor } from "../src/commands/observe/imports/scip-extractor.js";
import { createTsImportExtractor } from "../src/commands/observe/imports/ts-extractor.js";
import { SUPPORTED_SCIP_VERSIONS } from "../src/commands/observe/imports/scip-wire.js";

/* Minimal protobuf wire builder (test-only, mirrors scip-extractor.test.ts). */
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
function metadata(): number[] {
  return lenDelim(1, lenDelim(1, str([...SUPPORTED_SCIP_VERSIONS][0])));
}
function indexBytes(parts: number[][]): Uint8Array {
  return Uint8Array.from(message(parts));
}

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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-cov-"));
  tmpDirs.push(root);
  for (const [rel, body] of Object.entries(files)) await put(root, rel, body);
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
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

/** An index with documents for exactly `paths`; app.py references other.mod.Member. */
function scipIndex(paths: readonly string[]): Uint8Array {
  return indexBytes([
    metadata(),
    ...paths.map((p) =>
      lenDelim(
        2,
        document(
          p,
          "python",
          p === "pkg/app.py" ? [occurrence("pkg.other.mod.Member", 0)] : [],
        ),
      ),
    ),
    lenDelim(3, symbolInfo("pkg.other.mod.Member")),
  ]);
}

/** Repo with two .py files and one .pyi stub, all walked. */
async function pyRepo(): Promise<string> {
  return mkRepo({
    "pkg/app.py": "from pkg.other import Member\n",
    "pkg/other.py": "class Member:\n    pass\n",
    "pkg/types.pyi": "def helper() -> None: ...\n",
  });
}

describe("scip extractor coverage (D15)", () => {
  it("reports partial coverage when a walked .py file is missing from the index", async () => {
    const root = await pyRepo();
    const extractor = createScipPythonExtractor({
      scipIndexPath: "index.scip",
    });
    // app.py is present in the index, other.py is not: .py is partial.
    // types.pyi is present: .pyi is covered.
    await put(root, "index.scip", scipIndex(["pkg/app.py", "pkg/types.pyi"]));
    const result = await extractor.extract({
      ...extractorInput(root),
      files: ["pkg/app.py", "pkg/other.py", "pkg/types.pyi"],
    });
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.coverage).toEqual({ py: "partial", pyi: "covered" });
    expect(result.readExtensions.has("py")).toBe(false);
    expect(result.readExtensions.has("pyi")).toBe(true);
  });

  it("reports none coverage when zero walked .py files are in the index", async () => {
    const root = await pyRepo();
    const extractor = createScipPythonExtractor({
      scipIndexPath: "index.scip",
    });
    await put(root, "index.scip", scipIndex(["pkg/types.pyi"]));
    const result = await extractor.extract({
      ...extractorInput(root),
      files: ["pkg/app.py", "pkg/other.py", "pkg/types.pyi"],
    });
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.coverage).toEqual({ py: "none", pyi: "covered" });
    expect(result.readExtensions.has("py")).toBe(false);
    expect(result.readExtensions.has("pyi")).toBe(true);
  });

  it("reports covered coverage and keeps readExtensions limited to covered extensions", async () => {
    const root = await pyRepo();
    const extractor = createScipPythonExtractor({
      scipIndexPath: "index.scip",
    });
    await put(
      root,
      "index.scip",
      scipIndex(["pkg/app.py", "pkg/other.py", "pkg/types.pyi"]),
    );
    const result = await extractor.extract({
      ...extractorInput(root),
      files: ["pkg/app.py", "pkg/other.py", "pkg/types.pyi"],
    });
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.coverage).toEqual({ py: "covered", pyi: "covered" });
    expect([...result.readExtensions].sort()).toEqual(["py", "pyi"]);
  });
});

describe("ts extractor coverage (D15)", () => {
  it("reports partial coverage when a walked .ts file exceeds maxFileBytes and is skipped", async () => {
    const root = await mkRepo({
      "a.ts": "import './b';\n",
      "b.ts": "export{};",
    });
    const result = await createTsImportExtractor().extract({
      ...extractorInput(root),
      files: ["a.ts", "b.ts"],
      // a.ts (14 bytes) exceeds this seam; the pass skips it.
      maxFileBytes: 10,
    });
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.coverage).toEqual({ ts: "partial" });
    expect(result.readExtensions.has("ts")).toBe(false);
  });

  it("reports covered coverage when every walked .ts file is read", async () => {
    const root = await mkRepo({
      "a.ts": "import './b';\n",
      "b.ts": "export const b = 1;\n",
    });
    const result = await createTsImportExtractor().extract({
      ...extractorInput(root),
      files: ["a.ts", "b.ts"],
    });
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.coverage).toEqual({ ts: "covered" });
    expect(result.readExtensions.has("ts")).toBe(true);
  });
});

describe("port coverage validation (D15)", () => {
  const makePort = (result: unknown) => ({
    id: "hostile",
    readExtensions: new Set<string>(),
    async extract() {
      return result;
    },
  });
  const goodResult = (coverage: unknown): unknown => ({
    collected: true,
    readExtensions: new Set(["py"]),
    coverage,
    edges: [],
    unresolved: [],
  });

  it("refuses port result with missing or malformed coverage", async () => {
    for (const coverage of [undefined, null, [], "py", 42]) {
      const result = await extractEdgesWithPort(
        makePort(goodResult(coverage)),
        extractorInput("."),
      );
      expect(result.collected).toBe(false);
      if (!result.collected) {
        expect(result.code).toBe("UNSUPPORTED_TYPE");
      }
    }
  });

  it("refuses port result with coverage exceeding MAX_COVERAGE_ENTRIES", async () => {
    const big: Record<string, string> = {};
    for (let i = 0; i < 65; i++) big[`e${i}`] = "covered";
    const result = await extractEdgesWithPort(
      makePort(goodResult(big)),
      extractorInput("."),
    );
    expect(result.collected).toBe(false);
    if (!result.collected) expect(result.code).toBe("UNSUPPORTED_TYPE");
  });

  it("refuses hostile coverage object on port result", async () => {
    // Accessor property: the getter must never be invoked.
    const accessor: Record<string, unknown> = { py: "covered" };
    Object.defineProperty(accessor, "go", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    const cases: unknown[] = [
      accessor,
      new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("boom");
          },
        },
      ),
    ];
    // Explicit forbidden own keys via defineProperty (a literal spread of
    // `__proto__` would mutate the prototype instead of an own key).
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const hostile: Record<string, unknown> = { py: "covered" };
      Object.defineProperty(hostile, key, {
        value: "covered",
        enumerable: true,
      });
      cases.push(hostile);
    }
    for (const coverage of cases) {
      const result = await extractEdgesWithPort(
        makePort(goodResult(coverage)),
        extractorInput("."),
      );
      expect(result.collected).toBe(false);
      if (!result.collected) {
        expect(["HOSTILE_INPUT", "UNSUPPORTED_TYPE"]).toContain(result.code);
      }
    }
  });

  it("refuses a class instance or a non-throwing Proxy as coverage", async () => {
    // A non-throwing Proxy passes ownKeys/descriptor reads: only a trusted
    // detector can refuse it before its traps run.
    const quietProxy = new Proxy({ py: "covered" }, {});
    // A class instance is a non-null object that is not a plain object.
    class Coverage extends Object {
      py = "covered";
    }
    const instance = new Coverage();
    for (const coverage of [quietProxy, instance]) {
      const result = await extractEdgesWithPort(
        makePort(goodResult(coverage)),
        extractorInput("."),
      );
      expect(result.collected).toBe(false);
      if (!result.collected) {
        expect(["HOSTILE_INPUT", "UNSUPPORTED_TYPE"]).toContain(result.code);
      }
    }
  });

  it("refuses port result with invalid coverage status", async () => {
    for (const status of ["read", "COVERED", "", true, 1, null]) {
      const result = await extractEdgesWithPort(
        makePort(goodResult({ py: status })),
        extractorInput("."),
      );
      expect(result.collected).toBe(false);
      if (!result.collected) {
        expect(result.code).toBe("UNSUPPORTED_TYPE");
      }
    }
  });

  it("refuses a coverage key exceeding the length bound without echoing the key", async () => {
    // Regression: a hostile extractor could supply an arbitrarily long
    // coverage key, which would reach error text unbounded.
    const hostileKey = "e".repeat(129);
    const result = await extractEdgesWithPort(
      makePort(goodResult({ [hostileKey]: "covered" })),
      extractorInput("."),
    );
    expect(result.collected).toBe(false);
    if (!result.collected) {
      expect(result.code).toBe("HOSTILE_INPUT");
      expect(result.reason).not.toContain("eeee");
    }
  });

  it("never echoes an untrusted coverage key into the invalid-status reason", async () => {
    const hostileKey = "evil<key>";
    const result = await extractEdgesWithPort(
      makePort(goodResult({ [hostileKey]: "read" })),
      extractorInput("."),
    );
    expect(result.collected).toBe(false);
    if (!result.collected) {
      expect(result.code).toBe("UNSUPPORTED_TYPE");
      expect(result.reason).not.toContain("evil");
      expect(result.reason).not.toContain("<key>");
    }
  });

  it("accepts a well-formed coverage map and returns it unchanged", async () => {
    const result = await extractEdgesWithPort(
      makePort(goodResult({ py: "covered", go: "none" })),
      extractorInput("."),
    );
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.coverage).toEqual({ py: "covered", go: "none" });
  });

  it("does not invoke getters on unvalidated extra result properties", async () => {
    // Regression: the validated result was rebuilt with object spread, which
    // invokes getters on unvalidated extra properties. The getter must never
    // run, and the extra property must not leak into the validated result.
    let getterRuns = 0;
    const hostile: Record<string, unknown> = {
      collected: true,
      readExtensions: new Set(["py"]),
      coverage: { py: "covered" },
      edges: [],
      unresolved: [],
    };
    Object.defineProperty(hostile, "evil", {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error("boom");
      },
    });
    const result = await extractEdgesWithPort(
      makePort(hostile),
      extractorInput("."),
    );
    expect(getterRuns).toBe(0);
    expect(result.collected).toBe(true);
    if (!result.collected) return;
    expect(result.coverage).toEqual({ py: "covered" });
    expect((result as unknown as Record<string, unknown>).evil).toBeUndefined();
  });
});

describe("observe coverage merge (D15)", () => {
  it("keeps a walked extension unread when an extractor claims it in readExtensions but omits it from coverage", async () => {
    // Regression: `observe` used to union each extractor's readExtensions and
    // only removed an extension when merged coverage explicitly said
    // "partial"/"none", so `readExtensions: ["py"]` with `coverage: {}` made
    // an uncovered .py file look read. Absent coverage must stay unread.
    const root = await mkRepo({ "pkg/app.py": "x = 1\n" });
    // observe records the commit it read: the repo needs one commit.
    execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
      { cwd: root, stdio: "ignore" },
    );
    const lying = {
      id: "lying",
      readExtensions: new Set<string>(),
      async extract() {
        return {
          collected: true as const,
          readExtensions: new Set(["py"]),
          coverage: {},
          edges: [],
          unresolved: [],
        };
      },
    };
    const report = await observe({ root, extractors: [lying] });
    const edges = report.edges;
    expect(edges.collected).toBe(true);
    if (!edges.collected) return;
    expect(edges.unreadLanguages).toContain("py");
    expect(edges.coverage).toEqual({});
  });
});

describe("edgesComplete with coverage (D15)", () => {
  const collectedEdges = (
    coverage?: Record<string, "covered" | "partial" | "none">,
    unreadLanguages: string[] = [],
  ): ObservedReport["edges"] => ({
    collected: true,
    unreadLanguages,
    ...(coverage === undefined ? {} : { coverage }),
    items: [],
  });

  it("returns false for partial and none coverage entries", () => {
    expect(edgesComplete(collectedEdges({ py: "partial" }))).toBe(false);
    expect(edgesComplete(collectedEdges({ py: "none" }))).toBe(false);
    expect(
      edgesComplete(collectedEdges({ ts: "covered", py: "partial" })),
    ).toBe(false);
  });

  it("returns true only for covered-only or absent coverage", () => {
    expect(edgesComplete(collectedEdges({ ts: "covered" }))).toBe(true);
    expect(edgesComplete(collectedEdges({}))).toBe(true);
    expect(edgesComplete(collectedEdges(undefined))).toBe(true);
  });

  it("returns false for an uncollected section or unread languages", () => {
    expect(
      edgesComplete({ collected: false, reason: "import extraction failed" }),
    ).toBe(false);
    expect(edgesComplete(collectedEdges({ ts: "covered" }, ["py"]))).toBe(
      false,
    );
  });
});

describe("evaluateContract coverage semantics (D15 fix round 2)", () => {
  const slice = {
    paths: ["pkg/"],
    excludes: [],
  } as unknown as Slice;
  const observed = (
    coverage: Record<string, string>,
    unreadLanguages: string[] = [],
  ): ObservedReport =>
    ({
      edges: {
        collected: true,
        unreadLanguages,
        coverage,
        items: [],
      },
      unresolved: { collected: true, items: [] },
    }) as unknown as ObservedReport;

  it("emits unread-language violations for in-slice files whose coverage is partial or none even when unreadLanguages is empty", () => {
    // Regression: the evaluator built its unread set only from
    // `edges.unreadLanguages`, so a report with `coverage: { py: "partial" }`
    // and an empty `unreadLanguages` evaluated clean despite the .py edge
    // list being explicitly incomplete.
    for (const status of ["partial", "none"] as const) {
      const { violations, incomplete } = evaluateContract({
        slice,
        contract: undefined,
        observed: observed({ py: status }),
        files: ["pkg/app.py", "out/other.py"],
      });
      expect(incomplete).toBeNull();
      expect(violations).toEqual([
        {
          rule: "unresolved-import",
          file: "pkg/app.py",
          specifier: "<unread language: py>",
          severity: "error",
        },
      ]);
    }
  });

  it("emits no duplicate violation when the extension is already in unreadLanguages", () => {
    const { violations } = evaluateContract({
      slice,
      contract: undefined,
      observed: observed({ py: "none" }, ["py"]),
      files: ["pkg/app.py"],
    });
    expect(violations).toEqual([
      {
        rule: "unresolved-import",
        file: "pkg/app.py",
        specifier: "<unread language: py>",
        severity: "error",
      },
    ]);
  });

  it("stays clean when every in-slice extension is covered", () => {
    const { violations, incomplete } = evaluateContract({
      slice,
      contract: undefined,
      observed: observed({ py: "covered" }),
      files: ["pkg/app.py"],
    });
    expect(incomplete).toBeNull();
    expect(violations).toEqual([]);
  });
});
