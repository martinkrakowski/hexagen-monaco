// packages/ontology/__tests__/OntologyDrift.test.ts
//
// HXO7: ontology output drift check — pure core comparator and Node disk
// adapter. Each title states what the test asserts; each refusal test pins
// the SPECIFIC error code of its hostile path. Every failure path must fail
// closed: the check never throws and never reports "converged" on an error.

import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { fstatSync, lstatSync, realpathSync } from "node:fs";
import {
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import {
  checkOntologyDiskDrift,
  checkOntologyDrift,
  createPostgresTargetEmitter,
  decodeOntologySource,
  err,
  MAX_ONTOLOGY_SOURCE_BYTES,
  ok,
  OntologyCodecError,
  type EmittedFile,
  type TargetEmitterPort,
} from "../src/index.js";

// Passthrough mock of node:fs: every binding behaves exactly like the real
// module except where a test explicitly overrides one call, which lets the
// stat→read race (a file growing after fstat) be simulated deterministically.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    fstatSync: vi.fn(actual.fstatSync),
    lstatSync: vi.fn(actual.lstatSync),
    realpathSync: vi.fn(actual.realpathSync),
  };
});

// Passthrough mock of node:fs/promises: same contract — `open` is a spy so a
// test can hand back a handle whose `stat` lies about the file size (the
// ontology source growing after `handle.stat()`).
const fsPromisesHolder = vi.hoisted(() => ({
  actual: undefined as typeof import("node:fs/promises") | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  fsPromisesHolder.actual = actual;
  return { ...actual, open: vi.fn(actual.open) };
});

const KNOWN_BOUNDED_CONTEXTS = new Set(["intake", "projects", "billing"]);
const FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/customer-project.ontology.json", import.meta.url),
);

function expectErr(
  result: { success: boolean; error?: unknown },
  code: string,
): OntologyCodecError {
  expect(result.success).toBe(false);
  const error = result.error as OntologyCodecError;
  expect(error).toBeInstanceOf(OntologyCodecError);
  expect(error.code).toBe(code);
  return error;
}

/** Static emitter emitting a fixed file list (test double). */
function staticEmitter(
  targetId: string,
  files: readonly EmittedFile[],
): TargetEmitterPort {
  return { targetId, emit: () => ok(files) };
}

interface TempDir {
  readonly path: string;
  cleanup(): Promise<void>;
}

async function tempdir(prefix: string): Promise<TempDir> {
  const path = await mkdtemp(nodePath.join(tmpdir(), `hxo7-${prefix}-`));
  return { path, cleanup: () => rm(path, { recursive: true, force: true }) };
}

/** Decode the Customer/Project fixture through the boundary codec. */
async function decodeFixture(): Promise<
  Parameters<typeof checkOntologyDrift>[0]
> {
  const source = await readFile(FIXTURE_PATH, "utf8");
  const result = decodeOntologySource(source, {
    parse: JSON.parse,
    isProxy: types.isProxy,
    knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
  });
  if (!result.success) {
    throw new Error(`fixture refused: ${String(result.error)}`);
  }
  return result.value;
}

/** Write emitter output for the fixture into a fresh temp outDir. */
async function stageOutput(
  outDir: string,
  mutate?: (path: string, content: string) => string | null,
): Promise<readonly EmittedFile[]> {
  const doc = await decodeFixture();
  const emitter = createPostgresTargetEmitter({ isProxy: types.isProxy });
  const emitted = emitter.emit(doc);
  if (!emitted.success)
    throw new Error(`emitter refused: ${String(emitted.error)}`);
  for (const file of emitted.value) {
    const content = mutate ? mutate(file.path, file.content) : file.content;
    if (content !== null) {
      await writeFile(nodePath.join(outDir, file.path), content);
    }
  }
  return emitted.value;
}

function diskDriftOptions(
  outDir: string,
  emitters?: readonly TargetEmitterPort[],
) {
  return {
    ontologyPath: FIXTURE_PATH,
    outDir,
    knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    ...(emitters ? { emitters } : {}),
  };
}

describe("ontology drift check (HXO7)", () => {
  it("drift_check_returns_converged_when_disk_matches_emitted_postgres_output", async () => {
    const dir = await tempdir("converged");
    try {
      await stageOutput(dir.path);
      const result = await checkOntologyDiskDrift(diskDriftOptions(dir.path));
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.status).toBe("converged");
        expect(result.value.entries).toEqual([]);
        expect(result.value.checkedPaths).toEqual([
          "contracts.ts",
          "rls.sql",
          "schema.ts",
          "verify.ts",
        ]);
      }
    } finally {
      await dir.cleanup();
    }
  });

  it("drift_check_fails_with_modified_when_disk_differs_by_one_byte", async () => {
    const dir = await tempdir("modified");
    try {
      await stageOutput(dir.path, (path, content) =>
        path === "schema.ts" ? content.replace("e", "E") : content,
      );
      const result = await checkOntologyDiskDrift(diskDriftOptions(dir.path));
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.status).toBe("drift");
        expect(result.value.entries).toEqual([
          {
            path: "schema.ts",
            kind: "modified",
            expectedBytes: expect.any(Number),
            actualBytes: expect.any(Number),
          },
        ]);
      }
    } finally {
      await dir.cleanup();
    }
  });

  it("drift_check_fails_with_missing_when_emitted_file_is_absent_on_disk", async () => {
    const dir = await tempdir("missing");
    try {
      await stageOutput(dir.path, (path, content) =>
        path === "contracts.ts" ? null : content,
      );
      const result = await checkOntologyDiskDrift(diskDriftOptions(dir.path));
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.status).toBe("drift");
        expect(result.value.entries).toEqual([
          {
            path: "contracts.ts",
            kind: "missing",
            expectedBytes: expect.any(Number),
            actualBytes: null,
          },
        ]);
      }
    } finally {
      await dir.cleanup();
    }
  });

  it("drift_check_reports_modified_when_a_generated_file_gains_a_byte_order_mark", async () => {
    const dir = await tempdir("bom");
    try {
      await stageOutput(dir.path, (path, content) =>
        path === "schema.ts" ? `\uFEFF${content}` : content,
      );
      const result = await checkOntologyDiskDrift(diskDriftOptions(dir.path));
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.status).toBe("drift");
        expect(result.value.entries).toMatchObject([
          { path: "schema.ts", kind: "modified" },
        ]);
      }
    } finally {
      await dir.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")(
    "drift_check_refuses_a_fifo_without_waiting_for_a_writer",
    async () => {
      const dir = await tempdir("fifo");
      try {
        await stageOutput(dir.path);
        const target = nodePath.join(dir.path, "schema.ts");
        await rm(target);
        execFileSync("mkfifo", [target]);
        const asOutput = await checkOntologyDiskDrift(
          diskDriftOptions(dir.path),
        );
        expectErr(asOutput, "HOSTILE_INPUT");
        const asSource = await checkOntologyDiskDrift({
          ...diskDriftOptions(dir.path),
          ontologyPath: target,
        });
        expectErr(asSource, "HOSTILE_INPUT");
      } finally {
        await dir.cleanup();
      }
    },
  );

  it("drift_check_fails_closed_on_empty_emitters_and_duplicate_paths", async () => {
    const doc = await decodeFixture();
    const noopReader = () => ({ exists: false }) as const;

    const empty = checkOntologyDrift(doc, [], noopReader);
    expectErr(empty, "MALFORMED_ONTOLOGY");
    expect((empty as { error: OntologyCodecError }).error.path).toBe(
      "emitters",
    );

    const duplicate = checkOntologyDrift(
      doc,
      [
        staticEmitter("a", [{ path: "schema.ts", content: "export {};\n" }]),
        staticEmitter("b", [{ path: "schema.ts", content: "export {};\n" }]),
      ],
      noopReader,
    );
    expectErr(duplicate, "DUPLICATE_NAME");
    expect((duplicate as { error: OntologyCodecError }).error.path).toBe(
      "schema.ts",
    );
  });

  it("drift_check_fails_closed_on_path_traversal_and_symlinks", async () => {
    const doc = await decodeFixture();
    const noopReader = () => ({ exists: false }) as const;

    // Path traversal in an emitted path is refused outright.
    const traversal = checkOntologyDrift(
      doc,
      [staticEmitter("escape", [{ path: "../escape.ts", content: "x" }])],
      noopReader,
    );
    expectErr(traversal, "INVALID_IDENTIFIER");

    // A symlinked ON-disk leaf is refused (O_NOFOLLOW at open time).
    const dir = await tempdir("leaf-symlink");
    try {
      await stageOutput(dir.path);
      const secret = nodePath.join(dir.path, "secret.ts");
      await writeFile(secret, "stolen");
      await rm(nodePath.join(dir.path, "schema.ts"));
      await symlink(secret, nodePath.join(dir.path, "schema.ts"));
      const leaf = await checkOntologyDiskDrift(diskDriftOptions(dir.path));
      expectErr(leaf, "HOSTILE_INPUT");
    } finally {
      await dir.cleanup();
    }

    // A symlinked ontologyPath is refused atomically at open time.
    const srcDir = await tempdir("src-symlink");
    try {
      const realOntology = nodePath.join(srcDir.path, "real.ontology.json");
      await writeFile(realOntology, await readFile(FIXTURE_PATH, "utf8"));
      const link = nodePath.join(srcDir.path, "link.ontology.json");
      await symlink(realOntology, link);
      const outDir = await tempdir("out");
      try {
        const viaSymlink = await checkOntologyDiskDrift({
          ...diskDriftOptions(outDir.path),
          ontologyPath: link,
        });
        expectErr(viaSymlink, "HOSTILE_INPUT");
      } finally {
        await outDir.cleanup();
      }
    } finally {
      await srcDir.cleanup();
    }

    // A symlinked outDir is refused atomically at open time.
    const linkDir = await tempdir("outsymlink");
    try {
      const realOut = await tempdir("realout");
      try {
        const link = nodePath.join(linkDir.path, "out-link");
        await symlink(realOut.path, link);
        const viaSymlink = await checkOntologyDiskDrift(diskDriftOptions(link));
        expectErr(viaSymlink, "HOSTILE_INPUT");
      } finally {
        await realOut.cleanup();
      }
    } finally {
      await linkDir.cleanup();
    }
  });

  it("drift_check_fails_closed_on_nested_directory_symlink", async () => {
    const dir = await tempdir("nested-symlink");
    try {
      // A directory OUTSIDE outDir holding a regular schema.ts.
      const outside = await tempdir("outside");
      try {
        await writeFile(
          nodePath.join(outside.path, "schema.ts"),
          "export const nested = true;\n",
        );
        // outDir/nested is a symlink to that outside directory.
        await symlink(outside.path, nodePath.join(dir.path, "nested"));
        const result = await checkOntologyDiskDrift({
          ...diskDriftOptions(dir.path),
          emitters: [
            staticEmitter("nested", [
              {
                path: "nested/dir/schema.ts",
                content: "export const nested = true;\n",
              },
            ]),
          ],
        });
        expectErr(result, "HOSTILE_INPUT");
      } finally {
        await outside.cleanup();
      }
    } finally {
      await dir.cleanup();
    }
  });

  it("drift_check_fails_closed_on_oversized_or_malformed_ontology_file", async () => {
    const dir = await tempdir("bounds");
    try {
      const outDir = await tempdir("out");
      try {
        // Oversized source: refused BEFORE the parser runs.
        const oversized = nodePath.join(dir.path, "oversized.ontology.json");
        await writeFile(
          oversized,
          `{"schema_version":"1.0","pad":"${"a".repeat(MAX_ONTOLOGY_SOURCE_BYTES + 1024)}"}`,
        );
        const tooBig = await checkOntologyDiskDrift({
          ...diskDriftOptions(outDir.path),
          ontologyPath: oversized,
        });
        expectErr(tooBig, "BOUNDS_EXCEEDED");

        // Invalid JSON: the injected parser throws -> MALFORMED_ONTOLOGY.
        const invalid = nodePath.join(dir.path, "invalid.ontology.json");
        await writeFile(invalid, "{not json");
        const malformed = await checkOntologyDiskDrift({
          ...diskDriftOptions(outDir.path),
          ontologyPath: invalid,
        });
        expectErr(malformed, "MALFORMED_ONTOLOGY");

        // Unknown bounded context: semantic refusal from the codec.
        const unknownCtx = nodePath.join(dir.path, "unknown.ontology.json");
        await writeFile(
          unknownCtx,
          JSON.stringify({
            schema_version: "1.0",
            access: { roles: { owner: ["general"] } },
            entities: [
              {
                name: "Customer",
                bounded_context: "nope",
                sensitivity_group: "general",
                identity_keys: ["id"],
                properties: { id: { type: "uuid" } },
              },
            ],
            links: [],
            kinetic_actions: [],
          }),
        );
        const unknown = await checkOntologyDiskDrift({
          ...diskDriftOptions(outDir.path),
          ontologyPath: unknownCtx,
        });
        expectErr(unknown, "UNKNOWN_BOUNDED_CONTEXT");
      } finally {
        await outDir.cleanup();
      }
    } finally {
      await dir.cleanup();
    }
  });

  it("drift_check_fails_closed_when_ontology_source_grows_past_the_limit_after_stat", async () => {
    const dir = await tempdir("source-growth");
    try {
      const outDir = await tempdir("out");
      try {
        // A source padded with JSON whitespace to EXACTLY MAX_ONTOLOGY_SOURCE_BYTES
        // (an exact multiple of READ_CHUNK_BYTES), then grown by one byte.
        // The faked stat reports the pre-growth size, so the only guard left
        // is the bounded read itself: it must probe one byte past the limit
        // and refuse with BOUNDS_EXCEEDED instead of decoding the first
        // 256 KiB as a valid source.
        const base = (await readFile(FIXTURE_PATH, "utf8")).trimEnd();
        const stripped = base.slice(0, base.length - 1);
        const padLength =
          MAX_ONTOLOGY_SOURCE_BYTES -
          Buffer.byteLength(stripped, "utf8") -
          Buffer.byteLength("}", "utf8");
        const grown = `${stripped}${" ".repeat(padLength)}}\n`;
        const sourcePath = nodePath.join(dir.path, "grown.ontology.json");
        await writeFile(sourcePath, grown);
        expect(Buffer.byteLength(grown, "utf8")).toBe(
          MAX_ONTOLOGY_SOURCE_BYTES + 1,
        );

        const statSpy = vi
          .mocked(open)
          .mockImplementationOnce(async (...args: Parameters<typeof open>) => {
            const handle = (await fsPromisesHolder.actual?.open(
              ...args,
            )) as FileHandle;
            const fake = Object.create(handle) as FileHandle;
            const fakeStat = {
              isFile: () => true,
              size: MAX_ONTOLOGY_SOURCE_BYTES,
            };
            fake.stat = (async () => fakeStat) as unknown as typeof fake.stat;
            return fake;
          });
        try {
          const result = await checkOntologyDiskDrift({
            ...diskDriftOptions(outDir.path),
            ontologyPath: sourcePath,
          });
          expectErr(result, "BOUNDS_EXCEEDED");
        } finally {
          statSpy.mockRestore();
        }
      } finally {
        await outDir.cleanup();
      }
    } finally {
      await dir.cleanup();
    }
  });

  it("drift_check_fails_closed_when_on_disk_target_is_not_valid_utf8", async () => {
    const dir = await tempdir("bad-utf8");
    try {
      // Emitted content contains U+FFFD; the on-disk file is a lone invalid
      // byte 0xFF, which lossy Buffer.toString("utf8") would decode to the
      // same U+FFFD and falsely read as converged.
      await writeFile(
        nodePath.join(dir.path, "schema.ts"),
        Buffer.from([0xff]),
      );
      const result = await checkOntologyDiskDrift({
        ...diskDriftOptions(dir.path),
        emitters: [
          staticEmitter("utf8", [{ path: "schema.ts", content: "\uFFFD" }]),
        ],
      });
      expectErr(result, "HOSTILE_INPUT");
      expect((result as { error: OntologyCodecError }).error.path).toBe(
        "schema.ts",
      );
    } finally {
      await dir.cleanup();
    }
  });

  it("drift_check_detects_content_appended_after_fstat_instead_of_reading_converged", async () => {
    const dir = await tempdir("growth");
    try {
      const emitted = "export {};\n";
      // Simulate the race: the file on disk already contains the emitted
      // content PLUS appended bytes, but fstat reports only the pre-append
      // size, so a read capped at the stat size would compare as converged
      // while the on-disk file has extra bytes.
      await writeFile(
        nodePath.join(dir.path, "schema.ts"),
        emitted + "grew-after-stat",
      );
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(fstatSync).mockImplementationOnce((fd) => {
        const stat = actual.fstatSync(fd as number);
        stat.size = Buffer.byteLength(emitted);
        return stat;
      });
      const result = await checkOntologyDiskDrift({
        ...diskDriftOptions(dir.path),
        emitters: [
          staticEmitter("one", [{ path: "schema.ts", content: emitted }]),
        ],
      });
      vi.mocked(fstatSync).mockReset();
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.value.status).toBe("drift");
        expect(result.value.entries).toEqual([
          {
            path: "schema.ts",
            kind: "modified",
            expectedBytes: expect.any(Number),
            actualBytes: expect.any(Number),
          },
        ]);
      }
    } finally {
      vi.mocked(fstatSync).mockReset();
      await dir.cleanup();
    }
  });

  /** Check one on-disk file that matches what is emitted for it. */
  async function checkMatchingTarget(outDir: string) {
    const content = "export {};\n";
    await writeFile(nodePath.join(outDir, "schema.ts"), content);
    return checkOntologyDiskDrift({
      ...diskDriftOptions(outDir),
      emitters: [staticEmitter("one", [{ path: "schema.ts", content }])],
    });
  }

  it("drift_check_refuses_a_target_that_resolves_outside_the_output_directory", async () => {
    const dir = await tempdir("escape");
    try {
      vi.mocked(realpathSync).mockImplementationOnce(() => FIXTURE_PATH);
      // The stat of the resolved path must not be what refuses it.
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(lstatSync).mockImplementationOnce(() =>
        actual.lstatSync(nodePath.join(dir.path, "schema.ts")),
      );
      const error = expectErr(
        await checkMatchingTarget(dir.path),
        "HOSTILE_INPUT",
      );
      expect(error.message).toContain("escapes the output directory");
    } finally {
      vi.mocked(realpathSync).mockReset();
      vi.mocked(lstatSync).mockReset();
      await dir.cleanup();
    }
  });

  it.each(["dev", "ino"] as const)(
    "drift_check_refuses_a_target_whose_%s_differs_after_open",
    async (field) => {
      const dir = await tempdir("replaced");
      try {
        const actual =
          await vi.importActual<typeof import("node:fs")>("node:fs");
        vi.mocked(lstatSync).mockImplementationOnce((path) => {
          const stat = actual.lstatSync(path as string);
          stat[field] += 1;
          return stat;
        });
        const error = expectErr(
          await checkMatchingTarget(dir.path),
          "HOSTILE_INPUT",
        );
        expect(error.message).toContain("dev/ino mismatch");
      } finally {
        vi.mocked(lstatSync).mockReset();
        await dir.cleanup();
      }
    },
  );

  it("drift_check_propagates_emitter_error_without_throwing", async () => {
    const doc = await decodeFixture();
    const noopReader = () => ({ exists: false }) as const;

    // A THROWING emitter is wrapped as UNSUPPORTED_TYPE, never propagated
    // as an exception.
    const throwing: TargetEmitterPort = {
      targetId: "boom",
      emit: () => {
        throw new Error("boom");
      },
    };
    const thrown = checkOntologyDrift(doc, [throwing], noopReader);
    expectErr(thrown, "UNSUPPORTED_TYPE");
    expect((thrown as { error: OntologyCodecError }).error.path).toBe("boom");

    // An err-returning emitter propagates its refusal unchanged.
    const refusing: TargetEmitterPort = {
      targetId: "refuser",
      emit: () =>
        err(new OntologyCodecError("BOUNDS_EXCEEDED", "refuser", "refused")),
    };
    const refused = checkOntologyDrift(doc, [refusing], noopReader);
    expectErr(refused, "BOUNDS_EXCEEDED");

    // A throwing reader also fails closed (never "missing", never throws).
    const badReader = () => {
      throw new Error("disk gone");
    };
    const readerThrew = checkOntologyDrift(
      doc,
      [staticEmitter("a", [{ path: "schema.ts", content: "x" }])],
      badReader,
    );
    expectErr(readerThrew, "HOSTILE_INPUT");
  });
});
