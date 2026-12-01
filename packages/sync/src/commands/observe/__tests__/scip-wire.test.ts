import { describe, expect, it } from "vitest";
import {
  MAX_SCIP_BYTES,
  MAX_SCIP_DOCUMENTS,
  MAX_WIRE_DEPTH,
  SUPPORTED_SCIP_VERSIONS,
  compareCodePoint,
  decodeScipIndex,
  extractScipPythonEdges,
  safeEcho,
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
  symbols: number[][] = [],
): number[] {
  return message([
    lenDelim(1, str(relativePath)),
    ...occurrences.map((o) => lenDelim(2, o)),
    ...symbols.map((s) => lenDelim(3, s)),
    lenDelim(4, str(language)),
  ]);
}
function metadata(version: string): number[] {
  return lenDelim(1, lenDelim(1, str(version)));
}
function index(parts: number[][]): Uint8Array {
  return Uint8Array.from(message(parts));
}
const VERSION = [...SUPPORTED_SCIP_VERSIONS][0];
const clock = { now: () => 0, start: 0, maxMs: 10_000 };

function assertRefusal(r: unknown): { code: string } {
  expect(
    r !== null &&
      typeof r === "object" &&
      "code" in r &&
      (r as { ok?: unknown }).ok !== true,
  ).toBe(true);
  return r as { code: string };
}

function goodIndex(): Uint8Array {
  return index([
    metadata(VERSION),
    lenDelim(
      2,
      document("pkg/app.py", "python", [
        occurrence("pkg.other.mod.Member", 0),
        occurrence("pkg.app.main", 1),
        occurrence("stdlib.external.Thing", 0),
      ]),
    ),
    lenDelim(
      2,
      document("pkg/other.py", "python", [
        occurrence("pkg.other.mod.Member", 1),
      ]),
    ),
    lenDelim(3, symbolInfo("pkg.app.main")),
    lenDelim(3, symbolInfo("pkg.other.mod.Member")),
    lenDelim(3, symbolInfo("stdlib.external.Thing")),
  ]);
}

describe("decodeScipIndex + extractScipPythonEdges", () => {
  it("decodes a hand-built minimal Python SCIP buffer into ordered edges", () => {
    const decoded = decodeScipIndex(goodIndex(), clock);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    const extracted = extractScipPythonEdges(decoded.index);
    expect(extracted.collected).toBe(true);
    if (!extracted.collected) return;
    expect(extracted.edges).toEqual([
      {
        from: "pkg/app.py",
        to: "pkg/other.py",
        specifier: "pkg.other.mod.Member",
      },
    ]);
    expect(extracted.unresolved).toEqual([]);
  });

  it("emits unresolved with reason not-found for unknown, non-external symbols", () => {
    const bytes = index([
      metadata(VERSION),
      lenDelim(
        2,
        document("pkg/app.py", "python", [occurrence("pkg.missing.Thing", 0)]),
      ),
    ]);
    const decoded = decodeScipIndex(bytes, clock);
    if (!decoded.ok) throw new Error("decode failed");
    const extracted = extractScipPythonEdges(decoded.index);
    if (!extracted.collected) throw new Error("extract failed");
    expect(extracted.unresolved).toEqual([
      {
        from: "pkg/app.py",
        specifier: "pkg.missing.Thing",
        reason: "not-found",
      },
    ]);
    expect(extracted.edges).toEqual([]);
  });

  it("skips references to symbols defined in the same file", () => {
    // A non-definition occurrence of a symbol whose definition lives in
    // the same document is an ordinary local reference: neither an edge
    // nor an unresolved contract violation.
    const bytes = index([
      metadata(VERSION),
      lenDelim(
        2,
        document("pkg/app.py", "python", [
          occurrence("pkg.app.local.Helper", 1),
          occurrence("pkg.app.local.Helper", 0),
        ]),
      ),
    ]);
    const decoded = decodeScipIndex(bytes, clock);
    if (!decoded.ok) throw new Error("decode failed");
    const extracted = extractScipPythonEdges(decoded.index);
    if (!extracted.collected) throw new Error("extract failed");
    expect(extracted.edges).toEqual([]);
    expect(extracted.unresolved).toEqual([]);
  });

  it("is byte-stable: identical input yields identical JSON output", () => {
    const decoded = decodeScipIndex(goodIndex(), clock);
    if (!decoded.ok) throw new Error("decode failed");
    const first = JSON.stringify(extractScipPythonEdges(decoded.index));
    const second = JSON.stringify(extractScipPythonEdges(decoded.index));
    expect(second).toBe(first);
    expect(first).toContain('"from":"pkg/app.py"');
  });

  it("sorts edges and unresolved with compareCodePoint regardless of input order", () => {
    const bytes = index([
      metadata(VERSION),
      lenDelim(
        2,
        document("b.py", "python", [
          occurrence("z.sym", 0),
          occurrence("a.sym", 0),
        ]),
      ),
      lenDelim(
        2,
        document("a.py", "python", [
          occurrence("z.sym", 1),
          occurrence("m.sym", 0),
        ]),
      ),
      lenDelim(3, symbolInfo("z.sym")),
    ]);
    const decoded = decodeScipIndex(bytes, clock);
    if (!decoded.ok) throw new Error("decode failed");
    const extracted = extractScipPythonEdges(decoded.index);
    if (!extracted.collected) throw new Error("extract failed");
    expect(extracted.edges).toEqual([
      { from: "b.py", to: "a.py", specifier: "z.sym" },
    ]);
    expect(extracted.unresolved.map((u) => u.specifier)).toEqual([
      "m.sym",
      "a.sym",
    ]);
  });

  it("refuses unknown scip index version", () => {
    const bytes = index([
      metadata("9.9.9"),
      lenDelim(2, document("a.py", "python", [])),
    ]);
    const decoded = decodeScipIndex(bytes, clock);
    expect(assertRefusal(decoded).code).toBe("UNSUPPORTED_VERSION");
  });
});

describe("refusals", () => {
  it("refuses malformed scip records with a typed error", () => {
    const noMetadata = decodeScipIndex(
      index([lenDelim(2, document("a.py", "python", []))]),
      clock,
    );
    expect(assertRefusal(noMetadata).code).toBe("MALFORMED_SCIP");
    const badWire = decodeScipIndex(Uint8Array.from([0x0b, 0x00]), clock);
    expect(assertRefusal(badWire).code).toBe("MALFORMED_SCIP");
    const truncated = decodeScipIndex(
      Uint8Array.from([0x12, 0x20, 0x01]),
      clock,
    );
    expect(assertRefusal(truncated).code).toBe("MALFORMED_SCIP");
    const unsafe = decodeScipIndex(
      index([
        metadata(VERSION),
        lenDelim(2, document("../evil.py", "python", [])),
      ]),
      clock,
    );
    expect(unsafe.ok).toBe(true);
    if (!unsafe.ok) return;
    expect(assertRefusal(extractScipPythonEdges(unsafe.index)).code).toBe(
      "MALFORMED_SCIP",
    );
  });

  it("refuses discovery input when a budget is exhausted", () => {
    const two = index([
      metadata(VERSION),
      lenDelim(2, document("a.py", "python", [])),
      lenDelim(2, document("b.py", "python", [])),
    ]);
    expect(
      assertRefusal(decodeScipIndex(two, { ...clock, maxDocuments: 1 })).code,
    ).toBe("BOUNDS_EXCEEDED");
    const occurrences = decodeScipIndex(
      index([
        metadata(VERSION),
        lenDelim(
          2,
          document("a.py", "python", [occurrence("s", 0), occurrence("t", 0)]),
        ),
      ]),
      { ...clock, maxOccurrences: 1 },
    );
    expect(assertRefusal(occurrences).code).toBe("BOUNDS_EXCEEDED");
    const depth = decodeScipIndex(goodIndex(), {
      ...clock,
      maxDepth: MAX_WIRE_DEPTH,
    });
    expect(depth.ok).toBe(true);
    const tight = decodeScipIndex(goodIndex(), { ...clock, maxDepth: 2 });
    expect(assertRefusal(tight).code).toBe("BOUNDS_EXCEEDED");
  });

  it("refuses index bytes beyond the byte cap at the decoder entry", () => {
    const oversized = new Uint8Array(MAX_SCIP_BYTES + 1);
    expect(assertRefusal(decodeScipIndex(oversized, clock)).code).toBe(
      "BOUNDS_EXCEEDED",
    );
    const small = decodeScipIndex(goodIndex(), { ...clock, maxBytes: 4 });
    expect(assertRefusal(small).code).toBe("BOUNDS_EXCEEDED");
    expect(decodeScipIndex(goodIndex(), clock).ok).toBe(true);
  });

  it("refuses a message of many tiny fields before accumulating past the budget", () => {
    // 40 tiny unknown varint fields plus metadata: with documents and
    // symbols capped at 1 each, the per-message field budget (1 + 1 + 16)
    // is exceeded during scanning, long before any decoding work.
    const tinyFields: number[][] = [];
    for (let i = 0; i < 40; i++) tinyFields.push([...tag(9, 0), ...varint(0)]);
    const bytes = index([metadata(VERSION), ...tinyFields]);
    const decoded = decodeScipIndex(bytes, {
      ...clock,
      maxDocuments: 1,
      maxSymbols: 1,
    });
    expect(assertRefusal(decoded).code).toBe("BOUNDS_EXCEEDED");
  });

  it("refuses a known Index field with the wrong wire type", () => {
    // `Index.documents` (field 2) sent as a varint: malformed, never a
    // silently empty index.
    const wrongDocuments = decodeScipIndex(
      index([metadata(VERSION), [...tag(2, 0), ...varint(0)]]),
      clock,
    );
    expect(assertRefusal(wrongDocuments).code).toBe("MALFORMED_SCIP");
    // `Index.metadata` (field 1) sent as a varint too.
    const wrongMetadata = decodeScipIndex(
      index([[...tag(1, 0), ...varint(0)]]),
      clock,
    );
    expect(assertRefusal(wrongMetadata).code).toBe("MALFORMED_SCIP");
    // `Index.external_symbols` (field 3) sent as a 32-bit fixed value.
    const wrongExternal = decodeScipIndex(
      index([metadata(VERSION), [...tag(3, 5), 0, 0, 0, 0]]),
      clock,
    );
    expect(assertRefusal(wrongExternal).code).toBe("MALFORMED_SCIP");
  });

  it("refuses discovery parse on timeout", () => {
    const decoded = decodeScipIndex(goodIndex(), {
      now: () => 10_001,
      start: 0,
      maxMs: 10_000,
    });
    expect(assertRefusal(decoded).code).toBe("BOUNDS_EXCEEDED");
  });

  it("refuses null, non-object and hostile options without throwing", () => {
    expect(
      assertRefusal(decodeScipIndex(null as unknown as Uint8Array)).code,
    ).toBe("HOSTILE_INPUT");
    const asArray = decodeScipIndex(goodIndex(), [1] as unknown as undefined);
    expect(assertRefusal(asArray).code).toBe("HOSTILE_INPUT");
    const hostile = {};
    Object.defineProperty(hostile, "maxDocuments", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    expect(
      assertRefusal(decodeScipIndex(goodIndex(), hostile as never)).code,
    ).toBe("HOSTILE_INPUT");
    const proxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("trap");
        },
      },
    );
    expect(
      assertRefusal(decodeScipIndex(goodIndex(), proxy as never)).code,
    ).toBe("HOSTILE_INPUT");
  });

  it("refuses non-array or sparse documents in extraction input", () => {
    expect(
      assertRefusal(extractScipPythonEdges({ documents: "nope" })).code,
    ).toBe("HOSTILE_INPUT");
    expect(
      assertRefusal(extractScipPythonEdges({ documents: new Array(3) })).code,
    ).toBe("HOSTILE_INPUT");
  });

  it("treats a symbol as external only when explicitly listed in external_symbols", () => {
    const bytes = index([
      metadata(VERSION),
      lenDelim(
        2,
        document("a.py", "python", [occurrence("somepkg.stdlib.thing", 0)]),
      ),
    ]);
    const decoded = decodeScipIndex(bytes, clock);
    if (!decoded.ok) throw new Error("decode failed");
    const extracted = extractScipPythonEdges(decoded.index);
    if (!extracted.collected) throw new Error("extract failed");
    expect(extracted.unresolved).toEqual([
      {
        from: "a.py",
        specifier: "somepkg.stdlib.thing",
        reason: "not-found",
      },
    ]);
  });
});

describe("compareCodePoint and safeEcho", () => {
  it("orders strings deterministically", () => {
    expect(compareCodePoint("a", "b")).toBe(-1);
    expect(compareCodePoint("b", "a")).toBe(1);
    expect(compareCodePoint("a", "a")).toBe(0);
  });

  it("bounds and strips control characters in echoes", () => {
    expect(safeEcho("ok")).toBe("ok");
    expect(safeEcho("a\u0000b")).toBe("a\\u0000b");
    expect(safeEcho("x".repeat(200)).length).toBe(64);
  });
});

describe("bounds constants", () => {
  it("pins the documented budgets", () => {
    expect(MAX_SCIP_DOCUMENTS).toBe(20_000);
    expect(MAX_WIRE_DEPTH).toBe(16);
  });
});
