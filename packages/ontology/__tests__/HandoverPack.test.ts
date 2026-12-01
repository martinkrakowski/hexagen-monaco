// packages/ontology/__tests__/HandoverPack.test.ts
//
// HXO29: handover-pack manifest building and restore verification.
// Golden byte-stability tests, the never-partial-success verification
// contract, and every refusal path. Every title states what the test
// asserts; each body proves it.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { describe, it } from "vitest";

import {
  markValidated,
  OntologyCodecError,
  type OntologyDocument,
  type Validated,
} from "../src/core/OntologyAst.js";
import {
  buildHandoverPack,
  issueCertificate,
  MAX_DIGEST_LENGTH,
  MAX_HANDOVER_BUDGET_MS,
  MAX_HANDOVER_CERTIFICATES,
  MAX_HANDOVER_FILES,
  MAX_RUNBOOK_BYTES,
  serializeHandoverPack,
  serializeHandoverRestoreReport,
  verifyHandoverRestore,
  type BuildHandoverPackOptions,
  type HandoverPack,
  type HandoverRestoreReport,
} from "../src/index.js";

const isProxy = types.isProxy;

/** Deterministic SHA-256 digest for tests (64 hex chars, bounded). */
function sha256(canonicalInput: string): string {
  return createHash("sha256").update(canonicalInput, "utf8").digest("hex");
}

type Result_like =
  | { success: true; value: unknown }
  | { success: false; error: OntologyCodecError };

function expectErr(
  result: Result_like,
  code: string,
  path?: string,
): OntologyCodecError {
  assert.equal(result.success, false, "expected an err result");
  const error = (result as { error: OntologyCodecError }).error;
  assert.ok(error instanceof OntologyCodecError);
  assert.equal(error.code, code);
  if (path !== undefined) assert.equal(error.path, path);
  return error;
}

function expectOk<T>(result: Result_like): T {
  assert.equal(
    result.success,
    true,
    `expected ok, got ${JSON.stringify((result as { error?: OntologyCodecError }).error?.message ?? result)}`,
  );
  return (result as { value: T }).value;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function certifiedOntology(): Record<string, unknown> {
  return {
    schema_version: "1.0",
    access: { roles: { operator: ["general"] } },
    entities: [
      {
        name: "Customer",
        bounded_context: "intake",
        sensitivity_group: "general",
        certification_status: "certified",
        identity_keys: ["email"],
        provenance: ["customer-connector"],
        structured_provenance: [
          {
            connector: "customer-connector",
            table: "customers",
            key_column: "email",
          },
        ],
        properties: {
          email: {
            type: "uuid",
            certification_status: "certified",
          },
        },
      },
    ],
    links: [],
    kinetic_actions: [],
  };
}

function decodeDoc(raw: Record<string, unknown>): Validated<OntologyDocument> {
  return markValidated(raw) as unknown as Validated<OntologyDocument>;
}

const EMITTED_FILES = [
  { path: "schema/001_customers.sql", content: "CREATE TABLE customers ();" },
  { path: "README.md", content: "# generated ontology" },
];

function makeBuildOptions(
  extra: Record<string, unknown> = {},
): BuildHandoverPackOptions {
  return { isProxy, digest: sha256, ...extra } as BuildHandoverPackOptions;
}

/** Two real certificates issued against the fixture document. */
function issuedCertificates(doc: Validated<OntologyDocument>): unknown[] {
  const entityCert = expectOk<Record<string, unknown>>(
    issueCertificate(
      doc,
      { kind: "entity", entity: "Customer" },
      {
        isProxy,
        digest: sha256,
      },
    ),
  );
  const propertyCert = expectOk<Record<string, unknown>>(
    issueCertificate(
      doc,
      { kind: "property", entity: "Customer", property: "email" },
      {
        isProxy,
        digest: sha256,
      },
    ),
  );
  return [entityCert, propertyCert];
}

function buildFixturePack(): HandoverPack {
  const doc = decodeDoc(certifiedOntology());
  return expectOk<HandoverPack>(
    buildHandoverPack(
      doc,
      EMITTED_FILES,
      issuedCertificates(doc),
      "restore runbook steps",
      makeBuildOptions(),
    ),
  );
}

/** Manifest entries as a restore port would report them. */
function restoredFrom(pack: HandoverPack): unknown[] {
  return pack.files.map((entry) => ({
    path: entry.path,
    digest: entry.digest,
  }));
}

// ---------------------------------------------------------------------------
// Golden snapshots & byte stability
// ---------------------------------------------------------------------------

describe("HandoverPack golden snapshots", () => {
  it("builds a deterministic pack and serializes it identically for reordered inputs", () => {
    const doc = decodeDoc(certifiedOntology());
    const certificates = issuedCertificates(doc);
    const first = expectOk<HandoverPack>(
      buildHandoverPack(
        doc,
        EMITTED_FILES,
        certificates,
        "runbook",
        makeBuildOptions(),
      ),
    );
    const second = expectOk<HandoverPack>(
      buildHandoverPack(
        doc,
        [...EMITTED_FILES].reverse(),
        [...certificates].reverse(),
        "runbook",
        makeBuildOptions(),
      ),
    );
    assert.deepEqual(second, first);
    assert.equal(second.schema_version, "1.0");
    // Files are sorted by path in the manifest.
    assert.deepEqual(
      second.files.map((entry) => entry.path),
      [...second.files.map((entry) => entry.path)].sort(),
    );
    for (const entry of second.files) {
      assert.equal(
        entry.digest,
        sha256(EMITTED_FILES.find((f) => f.path === entry.path)?.content ?? ""),
      );
    }
    const serialized = expectOk<string>(
      serializeHandoverPack(first, { isProxy }),
    );
    assert.equal(
      serialized,
      expectOk<string>(serializeHandoverPack(second, { isProxy })),
    );
    assert.equal(serialized.endsWith("\n"), true);
  });

  it("serializes a built pack byte-stably across repeated calls", () => {
    const pack = buildFixturePack();
    const first = expectOk<string>(serializeHandoverPack(pack, { isProxy }));
    const second = expectOk<string>(serializeHandoverPack(pack, { isProxy }));
    assert.equal(first, second);
  });
});

// ---------------------------------------------------------------------------
// Verification contract (never partial success)
// ---------------------------------------------------------------------------

describe("HandoverPack restore verification", () => {
  it("reports verified when every restored digest matches the manifest", () => {
    const pack = buildFixturePack();
    const report = expectOk<HandoverRestoreReport>(
      verifyHandoverRestore(pack, () => restoredFrom(pack), { isProxy }),
    );
    assert.equal(report.status, "verified");
    assert.deepEqual(report.missing, []);
    assert.deepEqual(report.extra, []);
    assert.deepEqual(report.changed, []);
  });

  it("reports mismatch with missing when a manifest file was not restored", () => {
    const pack = buildFixturePack();
    const restored = restoredFrom(pack).slice(1);
    const report = expectOk<HandoverRestoreReport>(
      verifyHandoverRestore(pack, () => restored, { isProxy }),
    );
    assert.equal(report.status, "mismatch");
    assert.deepEqual(report.missing, [pack.files[0].path]);
    assert.deepEqual(report.extra, []);
    assert.deepEqual(report.changed, []);
  });

  it("reports mismatch with extra when an unmanifested file was restored", () => {
    const pack = buildFixturePack();
    const report = expectOk<HandoverRestoreReport>(
      verifyHandoverRestore(
        pack,
        () => [
          ...restoredFrom(pack),
          { path: "zz_extra.txt", digest: sha256("x") },
        ],
        { isProxy },
      ),
    );
    assert.equal(report.status, "mismatch");
    assert.deepEqual(report.extra, ["zz_extra.txt"]);
    assert.deepEqual(report.missing, []);
    assert.deepEqual(report.changed, []);
  });

  it("reports mismatch with changed when a restored digest differs", () => {
    const pack = buildFixturePack();
    const restored = restoredFrom(pack).map((entry, i) =>
      i === 0
        ? { path: (entry as { path: string }).path, digest: sha256("tampered") }
        : entry,
    );
    const report = expectOk<HandoverRestoreReport>(
      verifyHandoverRestore(pack, () => restored, { isProxy }),
    );
    assert.equal(report.status, "mismatch");
    assert.equal(report.changed.length, 1);
    assert.equal(report.changed[0].path, pack.files[0].path);
    assert.equal(report.changed[0].expected_digest, pack.files[0].digest);
    assert.equal(report.changed[0].actual_digest, sha256("tampered"));
    assert.deepEqual(report.missing, []);
    assert.deepEqual(report.extra, []);
  });

  it("reports mismatch with combined missing, extra, and changed (never partial success)", () => {
    const pack = buildFixturePack();
    const restored = [
      { path: "zz_extra.txt", digest: sha256("extra") },
      // files[0] digest tampered; files[1] dropped entirely.
      { path: pack.files[0].path, digest: sha256("tampered") },
    ];
    const report = expectOk<HandoverRestoreReport>(
      verifyHandoverRestore(pack, () => restored, { isProxy }),
    );
    assert.equal(report.status, "mismatch");
    assert.deepEqual(report.missing, [pack.files[1].path]);
    assert.deepEqual(report.extra, ["zz_extra.txt"]);
    assert.equal(report.changed.length, 1);
    assert.equal(report.changed[0].path, pack.files[0].path);
  });

  it("serializes a restore report byte-stably across reordered inputs", () => {
    const report: HandoverRestoreReport = {
      schema_version: "1.0",
      status: "mismatch",
      missing: ["zz.sql", "aa.md"],
      extra: ["bb.txt", "cc.txt"],
      changed: [
        {
          path: "zz.sql",
          expected_digest: sha256("expected"),
          actual_digest: sha256("actual"),
        },
        {
          path: "aa.md",
          expected_digest: sha256("e2"),
          actual_digest: sha256("a2"),
        },
      ],
    };
    const reordered: HandoverRestoreReport = {
      schema_version: "1.0",
      status: "mismatch",
      missing: [...report.missing].reverse(),
      extra: [...report.extra].reverse(),
      changed: [...report.changed].reverse(),
    };
    const first = expectOk<string>(
      serializeHandoverRestoreReport(report, { isProxy }),
    );
    const second = expectOk<string>(
      serializeHandoverRestoreReport(reordered, { isProxy }),
    );
    assert.equal(first, second);
    assert.equal(first.endsWith("\n"), true);
  });
});

// ---------------------------------------------------------------------------
// Refusals: options & ports
// ---------------------------------------------------------------------------

describe("HandoverPack refusals: options and ports", () => {
  const doc = decodeDoc(certifiedOntology());

  it("refuses missing, non-plain, Proxy, or accessor options and missing isProxy", () => {
    const accessorOptions = {};
    Object.defineProperty(accessorOptions, "isProxy", {
      get() {
        return isProxy;
      },
      enumerable: true,
    });
    const hostileProxy = new Proxy(
      {},
      {
        get(): never {
          throw new Error("options boom");
        },
      },
    );
    for (const [fnName, call] of [
      [
        "buildHandoverPack",
        (options: unknown): Result_like =>
          buildHandoverPack(
            doc,
            EMITTED_FILES,
            [],
            "r",
            options as BuildHandoverPackOptions,
          ),
      ],
      [
        "verifyHandoverRestore",
        (options: unknown): Result_like =>
          verifyHandoverRestore(
            {},
            () => [],
            options as { isProxy: typeof isProxy },
          ),
      ],
      [
        "serializeHandoverPack",
        (options: unknown): Result_like =>
          serializeHandoverPack({}, options as { isProxy: typeof isProxy }),
      ],
      [
        "serializeHandoverRestoreReport",
        (options: unknown): Result_like =>
          serializeHandoverRestoreReport(
            {},
            options as { isProxy: typeof isProxy },
          ),
      ],
    ] as const) {
      for (const bad of [
        undefined,
        null,
        42,
        "options",
        [],
        hostileProxy,
        // A TRANSPARENT Proxy carrying plausible own fields must still be
        // refused via the supplied detector, not merely look like data.
        new Proxy({ isProxy, digest: sha256 }, {}),
        { digest: sha256 }, // missing isProxy
        accessorOptions,
      ]) {
        const result = call(bad);
        expectErr(result, "HOSTILE_INPUT", `${fnName}.options`);
      }
    }
  });

  it("refuses missing or non-function digest, restoreCheck, or now port", () => {
    // buildHandoverPack: digest required.
    for (const digest of [undefined, "not-a-function", 42]) {
      expectErr(
        buildHandoverPack(doc, EMITTED_FILES, [], "r", {
          isProxy,
          digest: digest as unknown as (input: string) => string,
        }),
        "HOSTILE_INPUT",
        "buildHandoverPack.options",
      );
    }
    // buildHandoverPack: now must be a function when provided.
    expectErr(
      buildHandoverPack(doc, EMITTED_FILES, [], "r", {
        isProxy,
        digest: sha256,
        now: "nope" as unknown as () => number,
      }),
      "HOSTILE_INPUT",
      "buildHandoverPack.options",
    );
    // verifyHandoverRestore: restoreCheck must be a function.
    for (const restoreCheck of [undefined, "nope", 42]) {
      expectErr(
        verifyHandoverRestore({}, restoreCheck, { isProxy }),
        "HOSTILE_INPUT",
        "verifyHandoverRestore.options",
      );
    }
    // verifyHandoverRestore: now must be a function when provided.
    expectErr(
      verifyHandoverRestore({}, () => [], {
        isProxy,
        now: 42 as unknown as () => number,
      }),
      "HOSTILE_INPUT",
      "verifyHandoverRestore.options",
    );
  });

  it("refuses throwing or failing digest and restoreCheck ports without throwing", () => {
    // Throwing digest.
    expectErr(
      buildHandoverPack(doc, EMITTED_FILES, [], "r", {
        isProxy,
        digest: () => {
          throw new Error("digest boom");
        },
      }),
      "HOSTILE_INPUT",
      "digest",
    );
    // Digest returning err(...), empty, or non-string output.
    for (const bad of [
      (): string => "",
      (): string => 42 as never,
      () => ({
        success: false as const,
        error: new OntologyCodecError("BOUNDS_EXCEEDED", "digest", "boom"),
      }),
    ]) {
      expectErr(
        buildHandoverPack(doc, EMITTED_FILES, [], "r", {
          isProxy,
          digest: bad,
        }),
        "MALFORMED_ONTOLOGY",
        "digest",
      );
    }
    // Throwing restoreCheck (against a structurally valid pack).
    const validPack = buildFixturePack();
    expectErr(
      verifyHandoverRestore(
        validPack,
        () => {
          throw new Error("restore boom");
        },
        { isProxy },
      ),
      "HOSTILE_INPUT",
      "restoreCheck",
    );
    // restoreCheck returning err(...).
    expectErr(
      verifyHandoverRestore(
        validPack,
        () => ({
          success: false as const,
          error: new OntologyCodecError(
            "HOSTILE_INPUT",
            "restoreCheck",
            "boom",
          ),
        }),
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "restoreCheck",
    );
    // restoreCheck returning a hostile (throwing) Result.
    const hostileResult = new Proxy(
      {},
      {
        get(): never {
          throw new Error("result boom");
        },
      },
    );
    const throwingGetter = (): unknown => {
      const out: Record<string, unknown> = {};
      Object.defineProperty(out, "success", {
        get() {
          throw new Error("success getter boom");
        },
        enumerable: true,
      });
      return out;
    };
    for (const bad of [(): unknown => hostileResult, throwingGetter]) {
      const result = verifyHandoverRestore(
        validPack,
        bad as unknown as () => unknown,
        { isProxy },
      );
      assert.equal(result.success, false);
      const error = (result as { error: OntologyCodecError }).error;
      assert.ok(
        error.code === "HOSTILE_INPUT" || error.code === "MALFORMED_ONTOLOGY",
        `expected HOSTILE_INPUT or MALFORMED_ONTOLOGY, got ${error.code}`,
      );
      assert.ok(
        error.path === "restoreCheck" || error.path === "restored",
        `expected restoreCheck or restored path, got ${error.path}`,
      );
    }
  });

  it("never executes side effects in a failing port's error message getter or proxy trap", () => {
    // A failing digest Result whose `error` is a plain object carrying a
    // `message` GETTER: the getter must never execute (descriptor-only
    // boundary) — a bare try/catch around `error.message` would still run
    // it even though no exception escapes.
    let getterRan = false;
    const errorWithGetter: Record<string, unknown> = {};
    Object.defineProperty(errorWithGetter, "message", {
      get() {
        getterRan = true;
        return "hostile getter side effect";
      },
      enumerable: true,
    });
    const digestResult = buildHandoverPack(doc, EMITTED_FILES, [], "r", {
      isProxy,
      digest: () => ({
        success: false as const,
        error: errorWithGetter as unknown as OntologyCodecError,
      }),
    });
    expectErr(digestResult, "MALFORMED_ONTOLOGY", "digest");
    assert.equal(getterRan, false, "error.message getter must not execute");
    // Same boundary for a failing restoreCheck whose `error` is a Proxy:
    // the Proxy trap must never fire while reading the message.
    let trapRan = false;
    const proxyError = new Proxy(
      {},
      {
        get() {
          trapRan = true;
          return "hostile proxy side effect";
        },
      },
    );
    const validPack = buildFixturePack();
    const restoreResult = verifyHandoverRestore(
      validPack,
      () => ({ success: false as const, error: proxyError }),
      { isProxy },
    );
    expectErr(restoreResult, "MALFORMED_ONTOLOGY", "restoreCheck");
    assert.equal(trapRan, false, "proxy error trap must not execute");
    // A legitimate own-data string `message` is still surfaced verbatim.
    const plainResult = buildHandoverPack(doc, EMITTED_FILES, [], "r", {
      isProxy,
      digest: () => ({
        success: false as const,
        error: { message: "port refused" } as unknown as OntologyCodecError,
      }),
    });
    const plainErr = expectErr(plainResult, "MALFORMED_ONTOLOGY", "digest");
    assert.ok(
      plainErr.message.includes("port refused"),
      `expected the plain error message to surface, got ${plainErr.message}`,
    );
  });

  it("refuses a digest port returning a transparent Proxy Result", () => {
    // A transparent Proxy around a valid `{ success: true, value }` result
    // must be rejected by the supplied Proxy detector BEFORE its descriptors
    // are inspected — the hostile-input contract for port return values.
    const transparentResult = (): unknown =>
      new Proxy({ success: true, value: "digest" }, {});
    expectErr(
      buildHandoverPack(doc, EMITTED_FILES, [], "r", {
        isProxy,
        digest: transparentResult as never,
      }),
      "HOSTILE_INPUT",
      "digest",
    );
  });

  it("refuses a digest port returning an oversized digest string", () => {
    const longDigest = "a".repeat(MAX_DIGEST_LENGTH + 1);
    expectErr(
      buildHandoverPack(doc, EMITTED_FILES, [], "r", {
        isProxy,
        digest: () => longDigest,
      }),
      "BOUNDS_EXCEEDED",
      "digest",
    );
  });

  it("refuses throwing clock and operations exceeding MAX_HANDOVER_BUDGET_MS", () => {
    // Throwing clock.
    expectErr(
      buildHandoverPack(doc, EMITTED_FILES, [], "r", {
        isProxy,
        digest: sha256,
        now: () => {
          throw new Error("clock boom");
        },
      }),
      "HOSTILE_INPUT",
      "timeout",
    );
    // Budget overrun: first read builds the clock, the second read reports it.
    let calls = 0;
    const now = (): number => {
      calls += 1;
      if (calls === 1) return 0;
      return MAX_HANDOVER_BUDGET_MS + 1;
    };
    expectErr(
      buildHandoverPack(doc, EMITTED_FILES, [], "r", {
        isProxy,
        digest: sha256,
        now,
      }),
      "BOUNDS_EXCEEDED",
      "timeout",
    );
    // Non-finite clock reading.
    let finiteCalls = 0;
    expectErr(
      buildHandoverPack(doc, EMITTED_FILES, [], "r", {
        isProxy,
        digest: sha256,
        now: () => {
          finiteCalls += 1;
          return finiteCalls === 1 ? 0 : Number.NaN;
        },
      }),
      "BOUNDS_EXCEEDED",
      "timeout",
    );
  });
});

// ---------------------------------------------------------------------------
// Refusals: untrusted inputs
// ---------------------------------------------------------------------------

describe("HandoverPack refusals: untrusted inputs", () => {
  const doc = decodeDoc(certifiedOntology());

  it("refuses forged, Proxy, or non-validated ontology documents", () => {
    const proxyDoc = new Proxy(
      {},
      {
        get(): never {
          throw new Error("doc boom");
        },
      },
    );
    const accessorDoc = markValidated(certifiedOntology());
    const forged = { ...accessorDoc };
    Object.defineProperty(forged, "value", {
      get() {
        return accessorDoc.value;
      },
      enumerable: true,
    });
    for (const bad of [null, undefined, "doc", 42, [], proxyDoc, forged, {}]) {
      expectErr(
        buildHandoverPack(
          bad as Validated<OntologyDocument>,
          EMITTED_FILES,
          [],
          "r",
          makeBuildOptions(),
        ),
        "HOSTILE_INPUT",
        "doc",
      );
    }
  });

  it("refuses prototype-polluting keys across options, files, pack, and restored entries", () => {
    const withPollutedKey = (key: string): Record<string, unknown> => {
      const out: Record<string, unknown> = { path: "a.txt", content: "x" };
      Object.defineProperty(out, key, {
        value: "polluted",
        enumerable: true,
        writable: true,
        configurable: true,
      });
      return out;
    };
    // Polluted file entry.
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expectErr(
        buildHandoverPack(
          doc,
          [withPollutedKey(key)],
          [],
          "r",
          makeBuildOptions(),
        ),
        "PROTOTYPE_POLLUTION",
      );
    }
    // Polluted options bag.
    const pollutedOptions: Record<string, unknown> = {
      isProxy,
      digest: sha256,
    };
    Object.defineProperty(pollutedOptions, "__proto__", {
      value: {},
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expectErr(
      buildHandoverPack(
        doc,
        EMITTED_FILES,
        [],
        "r",
        pollutedOptions as unknown as BuildHandoverPackOptions,
      ),
      "PROTOTYPE_POLLUTION",
    );
    // Polluted pack.
    const pack = buildFixturePack();
    const pollutedPack = { ...pack } as Record<string, unknown>;
    Object.defineProperty(pollutedPack, "prototype", {
      value: "polluted",
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expectErr(
      verifyHandoverRestore(pollutedPack, () => [], { isProxy }),
      "PROTOTYPE_POLLUTION",
    );
    // Polluted restored entry.
    const pollutedRestored: Record<string, unknown> = {
      path: "a.txt",
      digest: sha256("x"),
    };
    Object.defineProperty(pollutedRestored, "constructor", {
      value: Object,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expectErr(
      verifyHandoverRestore(pack, () => [pollutedRestored], { isProxy }),
      "PROTOTYPE_POLLUTION",
    );
  });

  it("refuses Proxy, accessor getters, and sparse arrays in inputs and port outputs", () => {
    const hostileProxy = new Proxy(
      {},
      {
        get(): never {
          throw new Error("boom");
        },
      },
    );
    // Proxy file entry.
    expectErr(
      buildHandoverPack(doc, [hostileProxy], [], "r", makeBuildOptions()),
      "HOSTILE_INPUT",
    );
    // Sparse files array (a hole is HOSTILE_INPUT).
    const sparseFiles: unknown[] = [EMITTED_FILES[0]];
    sparseFiles[2] = EMITTED_FILES[1];
    expectErr(
      buildHandoverPack(doc, sparseFiles, [], "r", makeBuildOptions()),
      "HOSTILE_INPUT",
    );
    // Accessor file entry.
    const accessorFile: Record<string, unknown> = {};
    Object.defineProperty(accessorFile, "path", {
      get() {
        return "a.txt";
      },
      enumerable: true,
    });
    expectErr(
      buildHandoverPack(doc, [accessorFile], [], "r", makeBuildOptions()),
      "HOSTILE_INPUT",
    );
    // Proxy certificate entry.
    expectErr(
      buildHandoverPack(
        doc,
        EMITTED_FILES,
        [hostileProxy],
        "r",
        makeBuildOptions(),
      ),
      "HOSTILE_INPUT",
    );
    // Accessor field on a pack (pack.files getter).
    const pack = buildFixturePack();
    const accessorPack = { ...pack } as Record<string, unknown>;
    Object.defineProperty(accessorPack, "files", {
      get() {
        return pack.files;
      },
      enumerable: true,
    });
    expectErr(
      verifyHandoverRestore(accessorPack, () => [], { isProxy }),
      "HOSTILE_INPUT",
      "pack",
    );
    // Sparse restoreCheck output.
    const sparseRestored: unknown[] = [restoredFrom(pack)[0]];
    sparseRestored[2] = restoredFrom(pack)[1];
    expectErr(
      verifyHandoverRestore(pack, () => sparseRestored, { isProxy }),
      "HOSTILE_INPUT",
    );
    // Proxy in restoreCheck output.
    expectErr(
      verifyHandoverRestore(pack, () => [hostileProxy], { isProxy }),
      "HOSTILE_INPUT",
    );
  });

  it("builds an identical pack for reordered certificates sharing one digest", () => {
    // Two DISTINCT certificate records carrying the SAME certificate_digest:
    // the digest comparator alone would tie, so stable sorting would keep
    // the input order and make the pack (and its digest) input-dependent.
    const doc = decodeDoc(certifiedOntology());
    const [realCert] = issuedCertificates(doc) as Array<
      Record<string, unknown>
    >;
    const shared = sha256("shared-certificate-digest");
    const certA = { ...realCert, certificate_digest: shared };
    const certB = {
      ...realCert,
      certificate_digest: shared,
      element: { kind: "entity", entity: "Other" },
    };
    assert.notDeepEqual(certA, certB);
    const first = expectOk<HandoverPack>(
      buildHandoverPack(
        doc,
        EMITTED_FILES,
        [certA, certB],
        "runbook",
        makeBuildOptions(),
      ),
    );
    const second = expectOk<HandoverPack>(
      buildHandoverPack(
        doc,
        EMITTED_FILES,
        [certB, certA], // reordered input
        "runbook",
        makeBuildOptions(),
      ),
    );
    assert.deepEqual(second, first);
    assert.equal(
      expectOk<string>(serializeHandoverPack(first, { isProxy })),
      expectOk<string>(serializeHandoverPack(second, { isProxy })),
    );
  });

  it("refuses empty, traversal, absolute, and duplicate file paths", () => {
    for (const [badPath, index] of [
      ["", 0],
      ["a\0b", 0],
      ["/abs/path.sql", 0],
      ["../escape.sql", 0],
      ["a/../b.sql", 0],
      // Windows separators: "..\" is traversal for Windows consumers.
      ["..\\escape.txt", 0],
      ["sub\\file.txt", 0],
      // Windows drive-absolute paths.
      ["C:\\outside.txt", 0],
      ["C:/outside.txt", 0],
      // UNC absolute paths.
      ["//server/share/file.txt", 0],
    ] as const) {
      const result = buildHandoverPack(
        doc,
        [{ path: badPath, content: "x" }],
        [],
        "r",
        makeBuildOptions(),
      );
      expectErr(result, "MALFORMED_ONTOLOGY", `files[${index}].path`);
    }
    // Duplicate manifest paths.
    expectErr(
      buildHandoverPack(
        doc,
        [
          { path: "dup.txt", content: "x" },
          { path: "dup.txt", content: "y" },
        ],
        [],
        "r",
        makeBuildOptions(),
      ),
      "MALFORMED_ONTOLOGY",
      "files[1].path",
    );
    // Invalid restored paths.
    const pack = buildFixturePack();
    for (const badPath of ["", "/abs", "../escape", "a\0b"]) {
      const result = verifyHandoverRestore(
        pack,
        () => [{ path: badPath, digest: sha256("x") }],
        { isProxy },
      );
      expectErr(result, "MALFORMED_ONTOLOGY", "restored[0].path");
    }
    // Duplicate restored paths.
    expectErr(
      verifyHandoverRestore(
        pack,
        () => [
          { path: "dup.txt", digest: sha256("x") },
          { path: "dup.txt", digest: sha256("x") },
        ],
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "restored[1].path",
    );
  });

  it("refuses oversized runbook, file list, certificate list, and digest strings", () => {
    // Oversized runbook.
    expectErr(
      buildHandoverPack(
        doc,
        EMITTED_FILES,
        [],
        "r".repeat(MAX_RUNBOOK_BYTES + 1),
        makeBuildOptions(),
      ),
      "BOUNDS_EXCEEDED",
      "runbook",
    );
    // Non-string runbook.
    expectErr(
      buildHandoverPack(doc, EMITTED_FILES, [], 42, makeBuildOptions()),
      "MALFORMED_ONTOLOGY",
      "runbook",
    );
    // Oversized files list.
    const tooManyFiles = Array.from(
      { length: MAX_HANDOVER_FILES + 1 },
      (_, i) => ({
        path: `f${i}.txt`,
        content: "x",
      }),
    );
    expectErr(
      buildHandoverPack(doc, tooManyFiles, [], "r", makeBuildOptions()),
      "BOUNDS_EXCEEDED",
      "files",
    );
    // Oversized certificates list.
    const doc2 = decodeDoc(certifiedOntology());
    const certs = issuedCertificates(doc2);
    const tooManyCerts = Array.from(
      { length: MAX_HANDOVER_CERTIFICATES + 1 },
      () => certs[0],
    );
    expectErr(
      buildHandoverPack(
        doc2,
        EMITTED_FILES,
        tooManyCerts,
        "r",
        makeBuildOptions(),
      ),
      "BOUNDS_EXCEEDED",
      "certificates",
    );
    // Oversized digest inside a pack manifest.
    const pack = buildFixturePack() as unknown as Record<string, unknown>;
    const oversized = {
      ...pack,
      pack_digest: "d".repeat(MAX_DIGEST_LENGTH + 1),
    };
    expectErr(
      verifyHandoverRestore(oversized, () => [], { isProxy }),
      "BOUNDS_EXCEEDED",
      "pack.pack_digest",
    );
    // Non-string / empty restored digest.
    expectErr(
      verifyHandoverRestore(pack, () => [{ path: "a.txt", digest: "" }], {
        isProxy,
      }),
      "MALFORMED_ONTOLOGY",
      "restored[0].digest",
    );
    expectErr(
      verifyHandoverRestore(
        pack,
        () => [{ path: "a.txt", digest: 42 as unknown as string }],
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "restored[0].digest",
    );
  });

  it("refuses malformed pack and report structures in serializers", () => {
    // Missing keys in a pack.
    expectErr(
      serializeHandoverPack({}, { isProxy }),
      "MALFORMED_ONTOLOGY",
      "pack",
    );
    // Wrong schema_version.
    const pack = buildFixturePack() as unknown as Record<string, unknown>;
    expectErr(
      serializeHandoverPack({ ...pack, schema_version: "2.0" }, { isProxy }),
      "MALFORMED_ONTOLOGY",
      "pack.schema_version",
    );
    // Missing keys in a report.
    expectErr(
      serializeHandoverRestoreReport({}, { isProxy }),
      "MALFORMED_ONTOLOGY",
      "report",
    );
    // Unknown report status.
    expectErr(
      serializeHandoverRestoreReport(
        {
          schema_version: "1.0",
          status: "maybe",
          missing: [],
          extra: [],
          changed: [],
        },
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "report.status",
    );
  });
});

// ---------------------------------------------------------------------------
// Fix round 2 (HXO29 review findings)
// ---------------------------------------------------------------------------

describe("HandoverPack fix round 2", () => {
  it("refuses a report whose status contradicts its mismatch lists", () => {
    // "verified" with a non-empty changed list must be refused.
    expectErr(
      serializeHandoverRestoreReport(
        {
          schema_version: "1.0",
          status: "verified",
          missing: [],
          extra: [],
          changed: [
            {
              path: "README.md",
              expected_digest: sha256("expected"),
              actual_digest: sha256("actual"),
            },
          ],
        },
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "report.status",
    );
    // "verified" with a non-empty missing list must be refused too.
    expectErr(
      serializeHandoverRestoreReport(
        {
          schema_version: "1.0",
          status: "verified",
          missing: ["README.md"],
          extra: [],
          changed: [],
        },
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "report.status",
    );
    // "mismatch" with all lists empty must be refused as well.
    expectErr(
      serializeHandoverRestoreReport(
        {
          schema_version: "1.0",
          status: "mismatch",
          missing: [],
          extra: [],
          changed: [],
        },
        { isProxy },
      ),
      "MALFORMED_ONTOLOGY",
      "report.status",
    );
    // Consistent reports still round-trip.
    const verified = expectOk<string>(
      serializeHandoverRestoreReport(
        {
          schema_version: "1.0",
          status: "verified",
          missing: [],
          extra: [],
          changed: [],
        },
        { isProxy },
      ),
    );
    assert.ok(verified.includes("verified"));
  });

  it("deep-freezes certificate checks so the pack cannot be mutated after digest", () => {
    const pack = buildFixturePack();
    assert.ok(Object.isFrozen(pack));
    for (const cert of pack.certificates) {
      assert.ok(Object.isFrozen(cert), "certificate object is frozen");
      assert.ok(Object.isFrozen(cert.checks), "checks array is frozen");
      for (const record of cert.checks) {
        assert.ok(Object.isFrozen(record), "check record is frozen");
      }
    }
  });
});
