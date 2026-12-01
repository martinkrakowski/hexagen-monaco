// packages/ontology/__tests__/CertificationCertificate.test.ts
//
// HXO18: re-checkable certification certificates and the offline verifier.
// Golden snapshot tests, staleness / invalidity paths, and the mandatory
// refusal contract. Every title states what the test asserts; each body
// proves it.
//
// NOTE (review correction 3): `useCustomCheckRunner` / `runCheck` and all
// optional custom-runner behaviour were REMOVED from this slice — certificates
// contain and verification requires only the three built-in checks
// (`element_certified`, `schema_integrity`, `provenance_present`). The
// refusal row "refuses missing optional check runner port when opted in" is
// therefore void: there is no optional runner port to omit.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { describe, expect, it } from "vitest";

import {
  markValidated,
  OntologyCodecError,
  type OntologyDocument,
  type Validated,
} from "../src/core/OntologyAst.js";
import { serializeBriefJson } from "../src/core/WorkOrderTarget.js";
import {
  issueCertificate,
  MAX_CERTIFICATE_CHECKS,
  MAX_CERTIFICATE_BUDGET_MS,
  MAX_DIGEST_LENGTH,
  serializeCertificate,
  serializeCertificateVerification,
  verifyCertificate,
  type CertificateOptions,
  type CertificateVerificationReport,
  type DigestFn,
} from "../src/index.js";

const isProxy = types.isProxy;

/** Deterministic SHA-256 digest for tests (64 hex chars, bounded). */
function sha256(canonicalInput: string): string {
  return createHash("sha256").update(canonicalInput, "utf8").digest("hex");
}

function makeOptions(extra: Record<string, unknown> = {}): CertificateOptions {
  return { isProxy, digest: sha256, ...extra } as CertificateOptions;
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

function expectErrAnyOf(
  result: Result_like,
  codes: readonly string[],
  path?: string,
): OntologyCodecError {
  assert.equal(result.success, false, "expected an err result");
  const error = (result as { error: OntologyCodecError }).error;
  assert.ok(error instanceof OntologyCodecError);
  assert.ok(
    codes.includes(error.code),
    `expected one of ${codes.join(" | ")}, got ${error.code}`,
  );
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

/** Certified ontology fixture: one certified entity / property / link / action. */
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
    links: [
      {
        name: "customer_renames",
        from: "Customer",
        to: "Customer",
        cardinality: "one_to_one",
        certification_status: "certified",
        join: { from_field: "email", to_field: "email" },
      },
    ],
    kinetic_actions: [
      {
        name: "merge_customers",
        bounded_context: "intake",
        target: "Customer",
        allowed_roles: ["operator"],
        certification_status: "certified",
        payload: {},
        invariants: [],
        requires_approval: false,
      },
    ],
  };
}

function decodeDoc(raw: Record<string, unknown>): Validated<OntologyDocument> {
  return markValidated(raw) as unknown as Validated<OntologyDocument>;
}

const ENTITY_REF = { kind: "entity", entity: "Customer" } as const;
const PROPERTY_REF = {
  kind: "property",
  entity: "Customer",
  property: "email",
} as const;
const LINK_REF = { kind: "link", link: "customer_renames" } as const;
const ACTION_REF = { kind: "action", action: "merge_customers" } as const;

// ---------------------------------------------------------------------------
// Golden snapshot & happy-path tests
// ---------------------------------------------------------------------------

describe("CertificationCertificate golden snapshots", () => {
  it("issues and serializes byte-stable certificates for all four element kinds and verifies valid", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    for (const ref of [ENTITY_REF, PROPERTY_REF, LINK_REF, ACTION_REF]) {
      const issued = expectOk<{ certificate_digest: string }>(
        issueCertificate(doc, ref, options),
      );
      // Byte-stable: serializing twice yields identical output.
      const first = expectOk<string>(serializeCertificate(issued, { isProxy }));
      const second = expectOk<string>(
        serializeCertificate(issued, { isProxy }),
      );
      assert.equal(first, second);
      assert.ok(first.endsWith("\n"));
      // The verifier accepts the freshly issued certificate.
      const report = expectOk<CertificateVerificationReport>(
        verifyCertificate(doc, issued, options),
      );
      assert.equal(report.status, "valid");
      assert.equal(report.certificate_digest_matches, true);
      assert.equal(report.element_matches, true);
      assert.equal(report.ontology_matches, true);
      assert.equal(report.checks.length, 3);
      for (const check of report.checks) {
        assert.equal(check.status, "passed");
      }
    }
  });

  it("serializes the verification report deterministically with a trailing newline", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<{ certificate_digest: string }>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(doc, issued, options),
    );
    const first = expectOk<string>(
      serializeCertificateVerification(report, { isProxy }),
    );
    const second = expectOk<string>(
      serializeCertificateVerification(report, { isProxy }),
    );
    assert.equal(first, second);
    assert.ok(first.endsWith("\n"));
  });

  it("pins the golden serialized certificate bytes for the entity fixture", () => {
    const doc = decodeDoc(certifiedOntology());
    const issued = expectOk<{ certificate_digest: string }>(
      issueCertificate(doc, ENTITY_REF, makeOptions()),
    );
    const serialized = expectOk<string>(
      serializeCertificate(issued, { isProxy }),
    );
    // GOLDEN_SNAPSHOT: any byte change to the serialisation format fails here.
    expect(serialized).toMatchInlineSnapshot(`
      "{
        "certificate_digest": "bdfc8d1894c7a66e4168e43eddcdd73a6e6ceb50bb2f5b756f0ab3c24ee51c22",
        "checks": [
          {
            "input_digest": "d965dd3a801dde195d90af5b15a76ad9b4765701971bcb932eafaddb25fa23db",
            "name": "element_certified",
            "passed": true
          },
          {
            "input_digest": "aeb2dd905eccf4fe88dae4327b0b922b5343c2b967bfc1478971633c92c1432a",
            "name": "provenance_present",
            "passed": true
          },
          {
            "input_digest": "b0251a78f6361f9e0ae1dcf05bdc3066960d3972a705e766734efbad5275bac2",
            "name": "schema_integrity",
            "passed": true
          }
        ],
        "element": {
          "entity": "Customer",
          "kind": "entity"
        },
        "element_digest": "b0251a78f6361f9e0ae1dcf05bdc3066960d3972a705e766734efbad5275bac2",
        "ontology_digest": "efeb2ea412b04b5d2d931b190395c8561931c28390f306c7dd32a09f77a5f760",
        "schema_version": "1.0"
      }
      "
    `);
  });

  it("pins the golden serialized verification report bytes for the entity fixture", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<{ certificate_digest: string }>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(doc, issued, options),
    );
    const serialized = expectOk<string>(
      serializeCertificateVerification(report, { isProxy }),
    );
    // GOLDEN_SNAPSHOT: any byte change to the serialisation format fails here.
    expect(serialized).toMatchInlineSnapshot(`
      "{
        "certificate_digest_matches": true,
        "checks": [
          {
            "actual_input_digest": "d965dd3a801dde195d90af5b15a76ad9b4765701971bcb932eafaddb25fa23db",
            "expected_input_digest": "d965dd3a801dde195d90af5b15a76ad9b4765701971bcb932eafaddb25fa23db",
            "name": "element_certified",
            "status": "passed"
          },
          {
            "actual_input_digest": "aeb2dd905eccf4fe88dae4327b0b922b5343c2b967bfc1478971633c92c1432a",
            "expected_input_digest": "aeb2dd905eccf4fe88dae4327b0b922b5343c2b967bfc1478971633c92c1432a",
            "name": "provenance_present",
            "status": "passed"
          },
          {
            "actual_input_digest": "b0251a78f6361f9e0ae1dcf05bdc3066960d3972a705e766734efbad5275bac2",
            "expected_input_digest": "b0251a78f6361f9e0ae1dcf05bdc3066960d3972a705e766734efbad5275bac2",
            "name": "schema_integrity",
            "status": "passed"
          }
        ],
        "element": {
          "entity": "Customer",
          "kind": "entity"
        },
        "element_matches": true,
        "ontology_matches": true,
        "schema_version": "1.0",
        "status": "valid"
      }
      "
    `);
  });

  it("verifies stale when the certified element's schema changes even after re-certification", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<{ certificate_digest: string }>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    // Change the entity's contract-relevant fields but keep it certified.
    const changed = certifiedOntology();
    const entity = (changed.entities as Record<string, unknown>[])[0];
    entity.identity_keys = ["customer_id"];
    const changedDoc = decodeDoc(changed);
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(changedDoc, issued, options),
    );
    assert.equal(report.status, "stale");
    assert.equal(report.certificate_digest_matches, true);
    assert.equal(report.element_matches, false);
    // The certificate's own body still matches its recorded digest.
    const schemaCheck = report.checks.find(
      (c) => c.name === "schema_integrity",
    );
    assert.ok(schemaCheck);
    assert.equal(schemaCheck.status, "stale");
    assert.notEqual(
      schemaCheck.actual_input_digest,
      schemaCheck.expected_input_digest,
    );
  });

  it("verifies stale when provenance changes while the certificate body still matches", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<{ certificate_digest: string }>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const changed = certifiedOntology();
    const entity = (changed.entities as Record<string, unknown>[])[0];
    entity.structured_provenance = [
      {
        connector: "customer-connector",
        table: "customers_v2",
        key_column: "email",
      },
    ];
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(decodeDoc(changed), issued, options),
    );
    assert.equal(report.status, "stale");
    const provenanceCheck = report.checks.find(
      (c) => c.name === "provenance_present",
    );
    assert.ok(provenanceCheck);
    assert.equal(provenanceCheck.status, "stale");
  });

  it("verifies invalid when certificate_digest does not match its contents", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const tampered = {
      ...issued,
      element_digest: "deadbeef".repeat(8),
    };
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(doc, tampered, options),
    );
    assert.equal(report.status, "invalid");
    assert.equal(report.certificate_digest_matches, false);
  });

  it("verifies invalid when a named check fails (element demoted to draft)", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const demoted = certifiedOntology();
    const entity = (demoted.entities as Record<string, unknown>[])[0];
    entity.certification_status = "draft";
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(decodeDoc(demoted), issued, options),
    );
    assert.equal(report.status, "invalid");
    const certifiedCheck = report.checks.find(
      (c) => c.name === "element_certified",
    );
    assert.ok(certifiedCheck);
    assert.equal(certifiedCheck.status, "failed");
  });

  it("verifies invalid when provenance is removed", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const stripped = certifiedOntology();
    const entity = (stripped.entities as Record<string, unknown>[])[0];
    delete entity.provenance;
    delete entity.structured_provenance;
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(decodeDoc(stripped), issued, options),
    );
    assert.equal(report.status, "invalid");
    const provenanceCheck = report.checks.find(
      (c) => c.name === "provenance_present",
    );
    assert.ok(provenanceCheck);
    assert.equal(provenanceCheck.status, "failed");
  });

  it("verifies stale when only the ontology outside the element changed", () => {
    const options = makeOptions();
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(decodeDoc(certifiedOntology()), ENTITY_REF, options),
    );
    const drifted = certifiedOntology();
    drifted.access = { roles: { operator: ["general"], auditor: ["general"] } };
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(decodeDoc(drifted), issued, options),
    );
    assert.equal(report.ontology_matches, false);
    assert.equal(report.element_matches, true);
    assert.equal(report.certificate_digest_matches, true);
    assert.ok(report.checks.every((c) => c.status === "passed"));
    assert.equal(report.status, "stale");
  });

  it("verifies invalid when an unknown check name is present", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const checks = issued.checks as Record<string, unknown>[];
    const withUnknown = [
      ...checks,
      {
        name: "custom_extra_check",
        passed: true,
        input_digest: sha256("x"),
      },
    ];
    const forgedBody = {
      schema_version: issued.schema_version,
      ontology_digest: issued.ontology_digest,
      element: issued.element,
      element_digest: issued.element_digest,
      checks: withUnknown,
    };
    // Recompute certificate_digest over the forged body so the digest is not
    // the cause of the refusal.
    const forged = {
      ...forgedBody,
      certificate_digest: sha256(serializeBriefJson(forgedBody)),
    };
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(doc, forged, options),
    );
    assert.equal(report.certificate_digest_matches, true);
    assert.equal(report.status, "invalid");
    assert.ok(report.checks.some((c) => c.status === "unknown_check"));
  });

  it("verifies invalid when a built-in check is missing (incomplete check set)", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const checks = (issued.checks as Record<string, unknown>[]).filter(
      (c) => c.name !== "provenance_present",
    );
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(doc, { ...issued, checks }, options),
    );
    assert.equal(report.status, "invalid");
    assert.ok(
      report.checks.some(
        (c) => c.name === "provenance_present" && c.status === "failed",
      ),
    );
  });

  it("verifies invalid when a built-in check is duplicated", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const checks = [
      ...(issued.checks as Record<string, unknown>[]),
      ...(issued.checks as Record<string, unknown>[]),
    ];
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(doc, { ...issued, checks }, options),
    );
    assert.equal(report.status, "invalid");
  });

  it("verifies invalid when checks is empty (vacuous truth is refused)", () => {
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(doc, { ...issued, checks: [] }, options),
    );
    assert.equal(report.status, "invalid");
  });
});

// ---------------------------------------------------------------------------
// Refusal contract
// ---------------------------------------------------------------------------

describe("CertificationCertificate refusals", () => {
  it("verifies invalid when a recorded check failure is not overwritten by a passing recomputation", () => {
    // Defect 2: verification never checked `record.passed`, so a certificate
    // carrying `passed: false` for a built-in check could still report that
    // check as "passed" (and overall "valid") whenever the recomputed check
    // happened to pass. A recorded failure is authoritative.
    const doc = decodeDoc(certifiedOntology());
    const options = makeOptions();
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, options),
    );
    const checks = (issued.checks as Record<string, unknown>[]).map((record) =>
      record.name === "element_certified"
        ? { ...record, passed: false }
        : record,
    );
    const forged = { ...issued, checks };
    const report = expectOk<CertificateVerificationReport>(
      verifyCertificate(doc, forged, options),
    );
    assert.equal(report.status, "invalid");
    const certifiedCheck = report.checks.find(
      (c) => c.name === "element_certified",
    );
    assert.ok(certifiedCheck);
    assert.equal(certifiedCheck.status, "failed");
  });

  it("refuses failed or empty digest output", () => {
    const doc = decodeDoc(certifiedOntology());
    for (const bad of [
      (): string => "",
      (): string => 42 as never,
      (): string => undefined as never,
      () => ({
        success: false as const,
        error: new OntologyCodecError("BOUNDS_EXCEEDED", "digest", "boom"),
      }),
    ]) {
      const result = issueCertificate(doc, ENTITY_REF, {
        isProxy,
        digest: bad,
      });
      expectErr(result, "MALFORMED_ONTOLOGY", "digest");
    }
  });

  it("refuses throwing digest or clock port without throwing", () => {
    const doc = decodeDoc(certifiedOntology());
    // Throwing digest.
    expectErr(
      issueCertificate(doc, ENTITY_REF, {
        isProxy,
        digest: () => {
          throw new Error("digest boom");
        },
      }),
      "HOSTILE_INPUT",
      "digest",
    ); // Throwing clock.
    expectErr(
      issueCertificate(doc, ENTITY_REF, {
        isProxy,
        digest: sha256,
        now: () => {
          throw new Error("clock boom");
        },
      }),
      "HOSTILE_INPUT",
      "timeout",
    );
  });

  it("refuses a digest port returning a throwing Result without throwing", () => {
    // Defect 1: runDigest read `success`, `error.message`, and `value` of the
    // port's returned object directly. A returned object with a throwing
    // getter (or a hostile proxy) let the exception escape, violating the
    // exported functions' no-throw contract.
    const doc = decodeDoc(certifiedOntology());
    const hostileResult = new Proxy(
      {},
      {
        get(): never {
          throw new Error("result boom");
        },
      },
    );
    // A getter that throws on property access.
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
    for (const bad of [
      (): unknown => hostileResult,
      throwingGetter,
      // A Result whose `error.message` accessor throws.
      (): unknown => {
        const errLike: Record<string, unknown> = { success: false };
        Object.defineProperty(errLike, "error", {
          get() {
            throw new Error("error getter boom");
          },
          enumerable: true,
        });
        return errLike;
      },
      // A Result whose `value` accessor throws.
      (): unknown => {
        const okLike: Record<string, unknown> = { success: true };
        Object.defineProperty(okLike, "value", {
          get() {
            throw new Error("value getter boom");
          },
          enumerable: true,
        });
        return okLike;
      },
    ]) {
      const result = issueCertificate(doc, ENTITY_REF, {
        isProxy,
        digest: bad as unknown as DigestFn,
      });
      assert.equal(result.success, false, "expected an err result");
      const error = (result as { error: OntologyCodecError }).error;
      assert.ok(error instanceof OntologyCodecError);
      assert.ok(
        error.code === "HOSTILE_INPUT" || error.code === "MALFORMED_ONTOLOGY",
        `expected HOSTILE_INPUT or MALFORMED_ONTOLOGY, got ${error.code}`,
      );
      assert.equal(error.path, "digest");
    }
  });

  it("refuses an operation whose final digest exceeds the clock budget", () => {
    // Defect 3: the last clock-budget checks happened before subsequent digest
    // calls, so a slow digest port could push the operation past
    // MAX_CERTIFICATE_BUDGET_MS and still return success.
    const doc = decodeDoc(certifiedOntology());
    // First call builds the clock; the digest port itself consumes budget, so
    // report the overrun on the second checkBudget read (after the final
    // digest).
    let calls = 0;
    const now = (): number => {
      calls += 1;
      if (calls === 1) return 0;
      return MAX_CERTIFICATE_BUDGET_MS + 1;
    };
    expectErr(
      issueCertificate(doc, ENTITY_REF, { isProxy, digest: sha256, now }),
      "BOUNDS_EXCEEDED",
      "timeout",
    );
    // verifyCertificate path.
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, makeOptions()),
    );
    let verifyCalls = 0;
    const verifyNow = (): number => {
      verifyCalls += 1;
      if (verifyCalls === 1) return 0;
      return MAX_CERTIFICATE_BUDGET_MS + 1;
    };
    expectErr(
      verifyCertificate(doc, issued, {
        isProxy,
        digest: sha256,
        now: verifyNow,
      }),
      "BOUNDS_EXCEEDED",
      "timeout",
    );
  });

  it("refuses malformed certificate or uncertified element record", () => {
    const doc = decodeDoc(certifiedOntology());
    // Uncertified (draft) element.
    const draft = certifiedOntology();
    const entity = (draft.entities as Record<string, unknown>[])[0];
    entity.certification_status = "draft";
    expectErr(
      issueCertificate(decodeDoc(draft), ENTITY_REF, makeOptions()),
      "MALFORMED_ONTOLOGY",
    );
    // Missing element.
    expectErr(
      issueCertificate(
        doc,
        { kind: "entity", entity: "Missing" },
        makeOptions(),
      ),
      "MALFORMED_ONTOLOGY",
    );
    // Invalid identifier in the element ref.
    expectErr(
      issueCertificate(
        doc,
        { kind: "entity", entity: "1_bad_name" },
        makeOptions(),
      ),
      "INVALID_IDENTIFIER",
    );
    // Unknown element kind.
    expectErr(
      issueCertificate(
        doc,
        { kind: "widget", entity: "Customer" } as never,
        makeOptions(),
      ),
      "MALFORMED_ONTOLOGY",
    );
    // Certificate with an invalid schema_version.
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, makeOptions()),
    );
    expectErr(
      verifyCertificate(
        doc,
        { ...issued, schema_version: "2.0" },
        makeOptions(),
      ),
      "MALFORMED_ONTOLOGY",
    );
  });

  it("refuses non-array or sparse checks array", () => {
    const doc = decodeDoc(certifiedOntology());
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, makeOptions()),
    );
    // checks as an object.
    expectErr(
      verifyCertificate(doc, { ...issued, checks: {} }, makeOptions()),
      "MALFORMED_ONTOLOGY",
      "certificate.checks",
    );
    // Sparse checks array.
    const sparse: unknown[] = new Array(3);
    sparse[0] = (issued.checks as Record<string, unknown>[])[0];
    expectErr(
      verifyCertificate(doc, { ...issued, checks: sparse }, makeOptions()),
      "MALFORMED_ONTOLOGY",
      "certificate.checks",
    );
  });

  it("refuses null, undefined, non-object, and array inputs on all entry points", () => {
    const doc = decodeDoc(certifiedOntology());
    for (const bad of [null, undefined, 42, "str", [], true]) {
      // options.
      expectErr(
        issueCertificate(doc, ENTITY_REF, bad as never),
        "HOSTILE_INPUT",
      );
      expectErr(verifyCertificate(doc, {}, bad as never), "HOSTILE_INPUT");
      expectErr(serializeCertificate({}, bad as never), "HOSTILE_INPUT");
      expectErr(
        serializeCertificateVerification({}, bad as never),
        "HOSTILE_INPUT",
      );
      // doc.
      expectErr(
        issueCertificate(bad as never, ENTITY_REF, makeOptions()),
        "HOSTILE_INPUT",
        "doc",
      );
      expectErr(
        verifyCertificate(bad as never, {}, makeOptions()),
        "HOSTILE_INPUT",
        "doc",
      );
      // element (readPlainObject refuses null as MALFORMED_ONTOLOGY; the
      // table allows HOSTILE_INPUT | MALFORMED_ONTOLOGY).
      expectErrAnyOf(
        issueCertificate(doc, bad as never, makeOptions()),
        ["HOSTILE_INPUT", "MALFORMED_ONTOLOGY"],
        "element",
      );
      // certificate / report (readPlainObject refuses null as
      // MALFORMED_ONTOLOGY; the table allows HOSTILE_INPUT | MALFORMED_ONTOLOGY).
      expectErrAnyOf(
        verifyCertificate(doc, bad as never, makeOptions()),
        ["HOSTILE_INPUT", "MALFORMED_ONTOLOGY"],
        "certificate",
      );
      expectErrAnyOf(
        serializeCertificate(bad as never, { isProxy }),
        ["HOSTILE_INPUT", "MALFORMED_ONTOLOGY"],
        "certificate",
      );
      expectErrAnyOf(
        serializeCertificateVerification(bad as never, { isProxy }),
        ["HOSTILE_INPUT", "MALFORMED_ONTOLOGY"],
        "report",
      );
    }
  });

  it("refuses throwing getter, accessor, and proxy trap on all entry points", () => {
    const doc = decodeDoc(certifiedOntology());
    // Accessor on options.
    const hostileOptions: Record<string, unknown> = {};
    Object.defineProperty(hostileOptions, "isProxy", {
      get() {
        throw new Error("getter boom");
      },
      enumerable: true,
    });
    expectErr(
      issueCertificate(doc, ENTITY_REF, hostileOptions as never),
      "HOSTILE_INPUT",
    );
    expectErr(
      verifyCertificate(doc, {}, hostileOptions as never),
      "HOSTILE_INPUT",
    );
    // Accessor on certificate.
    const hostileCert: Record<string, unknown> = {};
    Object.defineProperty(hostileCert, "schema_version", {
      get() {
        throw new Error("getter boom");
      },
      enumerable: true,
    });
    expectErr(
      verifyCertificate(doc, hostileCert, makeOptions()),
      "HOSTILE_INPUT",
    );
    expectErr(serializeCertificate(hostileCert, { isProxy }), "HOSTILE_INPUT");
    // Proxy trap.
    const proxy = new Proxy({}, {});
    expectErr(verifyCertificate(doc, proxy, makeOptions()), "HOSTILE_INPUT");
    expectErr(serializeCertificate(proxy, { isProxy }), "HOSTILE_INPUT");
    expectErr(
      issueCertificate(doc, new Proxy({}, {}), makeOptions()),
      "HOSTILE_INPUT",
    );
  });

  it("refuses a revoked Proxy on options and doc without throwing", () => {
    // Finding: `Array.isArray(options)` / `Array.isArray(doc)` can themselves
    // throw on a revoked Proxy, breaking the no-throw contract. The entry
    // points must catch that and return HOSTILE_INPUT instead of throwing;
    // for `doc`, the proxyGate runs BEFORE the array check so the injected
    // detector can refuse the Proxy first.
    const doc = decodeDoc(certifiedOntology());
    const { proxy: revokedOptions, revoke: revokeOptions } = Proxy.revocable(
      {},
      {},
    );
    revokeOptions();
    expectErr(
      issueCertificate(doc, ENTITY_REF, revokedOptions as never),
      "HOSTILE_INPUT",
    );
    const { proxy: revokedDoc, revoke: revokeDoc } = Proxy.revocable({}, {});
    revokeDoc();
    expectErr(
      issueCertificate(revokedDoc as never, ENTITY_REF, makeOptions()),
      "HOSTILE_INPUT",
    );
    expectErr(
      verifyCertificate(revokedDoc as never, {}, makeOptions()),
      "HOSTILE_INPUT",
    );
  });

  it("refuses element kinds inherited from Object.prototype", () => {
    // Finding: ELEMENT_KIND_FIELDS was a plain object literal, so an
    // unrecognized kind such as "toString" or "constructor" resolved to an
    // inherited function, slipped past the `fields === undefined` guard, and
    // made the field iteration throw instead of returning an error.
    const doc = decodeDoc(certifiedOntology());
    for (const kind of [
      "toString",
      "constructor",
      "valueOf",
      "hasOwnProperty",
    ]) {
      expectErr(
        issueCertificate(
          doc,
          { kind, entity: "Customer" } as never,
          makeOptions(),
        ),
        "MALFORMED_ONTOLOGY",
      );
    }
  });

  it("refuses certificate operation on timeout", () => {
    const doc = decodeDoc(certifiedOntology());
    let calls = 0;
    const now = (): number => {
      calls += 1;
      return calls === 1 ? 0 : MAX_CERTIFICATE_BUDGET_MS + 1;
    };
    expectErr(
      issueCertificate(doc, ENTITY_REF, { isProxy, digest: sha256, now }),
      "BOUNDS_EXCEEDED",
      "timeout",
    );
    // verifyCertificate path.
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, makeOptions()),
    );
    let verifyCalls = 0;
    const verifyNow = (): number => {
      verifyCalls += 1;
      return verifyCalls === 1 ? 0 : MAX_CERTIFICATE_BUDGET_MS + 1;
    };
    expectErr(
      verifyCertificate(doc, issued, {
        isProxy,
        digest: sha256,
        now: verifyNow,
      }),
      "BOUNDS_EXCEEDED",
      "timeout",
    );
  });

  it("refuses certificate when check count or digest budget is exhausted", () => {
    const doc = decodeDoc(certifiedOntology());
    const issued = expectOk<Record<string, unknown>>(
      issueCertificate(doc, ENTITY_REF, makeOptions()),
    );
    // More than MAX_CERTIFICATE_CHECKS records.
    const tooMany: Record<string, unknown>[] = [];
    for (let i = 0; i <= MAX_CERTIFICATE_CHECKS; i++) {
      tooMany.push({
        name: `element_certified`,
        passed: true,
        input_digest: sha256("x"),
      });
    }
    expectErr(
      verifyCertificate(doc, { ...issued, checks: tooMany }, makeOptions()),
      "BOUNDS_EXCEEDED",
      "certificate.checks",
    );
    // Digest longer than MAX_DIGEST_LENGTH.
    const longDigest = "a".repeat(MAX_DIGEST_LENGTH + 1);
    expectErr(
      issueCertificate(doc, ENTITY_REF, { isProxy, digest: () => longDigest }),
      "BOUNDS_EXCEEDED",
    );
  });
});
