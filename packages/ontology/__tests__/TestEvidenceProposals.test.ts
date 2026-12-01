// packages/ontology/__tests__/TestEvidenceProposals.test.ts
//
// HXO26: refusal contract, allowlist boundary, sample-value/literal
// stripping, exact-name matching, and determinism tests for the pure core
// TestEvidenceProposals module.

import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
  markValidated,
  OntologyCodecError,
  type OntologyDocument,
  type Result,
  type Validated,
} from "../src/core/OntologyAst.js";
import {
  MAX_PARSE_BUDGET_MS,
  MAX_PROPOSALS,
} from "../src/core/LinkProposals.js";
import {
  decodeTestEvidenceBundle,
  MAX_ASSERTIONS_PER_TEST,
  MAX_TEST_RECORDS,
  MAX_TEST_STRING_LENGTH,
  proposeRulesFromTests,
  serializeTestRuleProposalReview,
} from "../src/core/TestEvidenceProposals.js";

const isProxy = (): boolean => false;

function expectErr(
  result: Result<unknown>,
  code: string,
  path?: string,
): OntologyCodecError {
  assert.equal(
    result.success,
    false,
    `expected err, got ${JSON.stringify(result)}`,
  );
  const error = (result as { error: OntologyCodecError }).error;
  assert.equal(error.code, code);
  if (path !== undefined) assert.equal(error.path, path);
  return error;
}

function sampleDoc(): OntologyDocument {
  return {
    schema_version: "1.0",
    access: { roles: { admin: ["admin"] } },
    entities: [
      {
        name: "UserAccount",
        sensitivity_group: "internal",
        identity_keys: ["id"],
        properties: {
          email: { type: "string" },
          display_name: { type: "string" },
        },
      },
      {
        name: "OrderItem",
        sensitivity_group: "internal",
        identity_keys: ["id"],
        properties: { price: { type: "number" } },
      },
    ],
    links: [
      {
        name: "user_orders",
        from: "UserAccount",
        to: "OrderItem",
        cardinality: "one_to_many",
        join: { from_field: "id", to_field: "id" },
      },
    ],
    kinetic_actions: [
      {
        name: "place_order",
        bounded_context: "commerce",
        target: "OrderItem",
        allowed_roles: ["admin"],
        payload: {},
        invariants: [],
      },
    ],
  };
}

function bundleRaw(): Record<string, unknown> {
  return {
    source: "vitest-run",
    records: [
      {
        file: "tests/user.test.ts",
        title: "creates a UserAccount with a valid email",
        assertions: ["UserAccount.display_name is stored"],
      },
      {
        file: "tests/order.test.ts",
        title: "place_order links user_orders",
        assertions: ["OrderItem.price stays positive"],
      },
    ],
  };
}

function decode(raw: unknown, now?: () => number) {
  return decodeTestEvidenceBundle(raw, {
    isProxy,
    ...(now ? { now } : {}),
  });
}

function decodeOk(raw: unknown) {
  const decoded = decode(raw);
  assert.equal(decoded.success, true, JSON.stringify(decoded));
  if (!decoded.success) throw new Error("unreachable");
  return decoded.value;
}

function proposeOk(
  doc: OntologyDocument = sampleDoc(),
  raw: unknown = bundleRaw(),
): readonly {
  target_kind: string;
  target_name: string;
  entity_name?: string;
  evidence: readonly unknown[];
  status: string;
  provenance: { source: string; path: string };
}[] {
  const proposals = proposeRulesFromTests(markValidated(doc), decodeOk(raw), {
    isProxy,
  });
  assert.equal(proposals.success, true, JSON.stringify(proposals));
  if (!proposals.success) throw new Error("unreachable");
  return proposals.value;
}

function serializeOk(proposals: readonly unknown[]): string {
  const json = serializeTestRuleProposalReview(
    proposals as Parameters<typeof serializeTestRuleProposalReview>[0],
    { isProxy },
  );
  assert.equal(json.success, true);
  if (!json.success) throw new Error("unreachable");
  return json.value;
}

// ---------------------------------------------------------------------------
// Happy path / exact-name matching
// ---------------------------------------------------------------------------

describe("proposeRulesFromTests", () => {
  it("matches entities, properties, links, and kinetic actions by exact name", () => {
    const proposals = proposeOk();
    const names = proposals.map(
      (proposal) => `${proposal.target_kind}:${proposal.target_name}`,
    );
    assert.ok(names.includes("entity:UserAccount"));
    assert.ok(names.includes("property:email"));
    assert.ok(names.includes("link:user_orders"));
    assert.ok(names.includes("action:place_order"));
    assert.ok(names.includes("property:price"));
  });

  it("does not match partial or case-different names", () => {
    const raw = {
      source: "s",
      records: [
        {
          file: "tests/x.test.ts",
          title: "useraccount and UserAccounts and place_orders",
          assertions: [],
        },
      ],
    };
    const proposals = proposeOk(sampleDoc(), raw);
    assert.equal(proposals.length, 0);
  });

  it("matches properties by Entity.prop composite token", () => {
    const raw = {
      source: "s",
      records: [
        {
          file: "tests/x.test.ts",
          title: "UserAccount.display_name is set",
          assertions: [],
        },
      ],
    };
    const proposals = proposeOk(sampleDoc(), raw);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]?.target_kind, "property");
    assert.equal(proposals[0]?.target_name, "display_name");
    assert.equal(proposals[0]?.entity_name, "UserAccount");
  });

  it("merges duplicate targets and deduplicates evidence citing only file and title", () => {
    const raw = {
      source: "vitest-run",
      records: [
        {
          file: "tests/a.test.ts",
          title: "UserAccount works",
          assertions: ["UserAccount.email is set"],
        },
        {
          file: "tests/b.test.ts",
          title: "UserAccount works",
          assertions: ["UserAccount.email is set"],
        },
        {
          file: "tests/a.test.ts",
          title: "UserAccount works",
          assertions: [],
        },
      ],
    };
    const proposals = proposeOk(sampleDoc(), raw);
    const entity = proposals.find(
      (proposal) => proposal.target_name === "UserAccount",
    );
    assert.ok(entity);
    const evidence = entity.evidence as { file: string; title: string }[];
    assert.deepEqual(
      evidence.map((entry) => [entry.file, entry.title]),
      [
        ["tests/a.test.ts", "UserAccount works"],
        ["tests/b.test.ts", "UserAccount works"],
      ],
    );
    for (const entry of evidence) {
      assert.deepEqual(Object.keys(entry).sort(), ["file", "title"]);
    }
  });

  it("emits pending proposals with provenance carrying the bundle source", () => {
    const proposals = proposeOk();
    for (const proposal of proposals) {
      assert.equal(proposal.status, "pending");
      const provenance = proposal.provenance as Record<string, unknown>;
      assert.equal(provenance.source, "vitest-run");
      assert.equal(provenance.path, "records");
    }
  });
});

// ---------------------------------------------------------------------------
// Sample-value / literal stripping
// ---------------------------------------------------------------------------

describe("literal stripping", () => {
  it("strips radix, exponent, separator, and BigInt numeric literal forms", () => {
    const raw = {
      source: "s",
      records: [
        {
          file: "tests/x.test.ts",
          title: "tokens survive",
          assertions: [
            "hex is 0xDEADBEEF, exp is 1e10, bin is 0b1010, oct is 0o755, big is 1_000n, dec is 1.5e-3",
          ],
        },
      ],
    };
    const bundle = decodeOk(raw);
    const assertion = (
      bundle.value as unknown as {
        records: { assertions: string[] }[];
      }
    ).records[0]!.assertions[0]!;
    for (const form of [
      "0xDEADBEEF",
      "1e10",
      "0b1010",
      "0o755",
      "1_000n",
      "1.5e-3",
    ]) {
      assert.ok(
        !assertion.includes(form),
        `expected ${form} to be stripped, got: ${assertion}`,
      );
    }
    assert.ok(assertion.includes("<number>"));
  });

  it("never turns a radix literal into a matching identifier token", () => {
    const doc: OntologyDocument = {
      schema_version: "1.0",
      access: { roles: { admin: ["admin"] } },
      entities: [
        {
          name: "xBEEF",
          sensitivity_group: "internal",
          identity_keys: [],
          properties: {},
        },
      ],
      links: [],
      kinetic_actions: [],
    };
    const raw = {
      source: "s",
      records: [
        {
          file: "tests/x.test.ts",
          title: "value check",
          assertions: ["value is 0xBEEF"],
        },
      ],
    };
    const proposals = proposeOk(doc, raw);
    assert.equal(proposals.length, 0);
  });

  it("strips quoted strings, numbers, and booleans from assertions", () => {
    const raw = {
      source: "s",
      records: [
        {
          file: "tests/x.test.ts",
          title: "tokens survive",
          assertions: [
            'email equals "someone@example.com" and count is 42 and active is true',
          ],
        },
      ],
    };
    const bundle = decodeOk(raw);
    const assertion = (
      bundle.value as unknown as {
        records: { assertions: string[] }[];
      }
    ).records[0]!.assertions[0]!;
    assert.ok(!assertion.includes("someone@example.com"));
    assert.ok(!assertion.includes("42"));
    assert.ok(!assertion.includes("true"));
    assert.ok(assertion.includes("<string>"));
    assert.ok(assertion.includes("<number>"));
    assert.ok(assertion.includes("<boolean>"));
  });

  it("never leaks the sample-value sentinel into proposals or serialized output", () => {
    const SENTINEL = "SECRET-SAMPLE-VALUE-9f4e";
    const raw = {
      source: "s",
      records: [
        {
          file: "tests/x.test.ts",
          title: "UserAccount works",
          assertions: ['email is "someone@example.com"'],
          sample_values: { email: SENTINEL },
          fixtures: SENTINEL,
          body: SENTINEL,
          snapshot: SENTINEL,
        },
      ],
      sample_values: SENTINEL,
    };
    const proposals = proposeOk(sampleDoc(), raw);
    const json = serializeOk(proposals);
    assert.ok(!JSON.stringify(proposals).includes(SENTINEL));
    assert.ok(!JSON.stringify(proposals).includes("someone@example.com"));
    assert.ok(!json.includes(SENTINEL));
    assert.ok(!json.includes("someone@example.com"));
  });

  it("redacts the remainder after an unmatched quote opener in assertions", () => {
    const raw = {
      source: "s",
      records: [
        {
          file: "tests/x.test.ts",
          title: "tokens survive",
          assertions: ['UserAccount value is "SECRET'],
        },
      ],
    };
    const bundle = decodeOk(raw);
    const assertion = bundle.value.records[0]?.assertions[0] ?? "";
    assert.ok(
      !assertion.includes("SECRET"),
      `unmatched-quote literal leaked: ${assertion}`,
    );
    assert.ok(assertion.includes("<string>"));
  });

  it("never leaks literal-bearing titles into proposals or serialized output", () => {
    const SENTINEL = "SECRET-TITLE-LITERAL-4b7d";
    const raw = {
      source: "s",
      records: [
        {
          file: "tests/x.test.ts",
          title: `UserAccount returns "SECRET ${SENTINEL}"`,
          assertions: [],
        },
        {
          file: "tests/x.test.ts",
          title: `UserAccount value is "SECRET ${SENTINEL}`,
          assertions: [],
        },
      ],
    };
    const proposals = proposeOk(sampleDoc(), raw);
    const entity = proposals.find(
      (proposal) => proposal.target_name === "UserAccount",
    );
    assert.ok(entity, "expected the title token to still match UserAccount");
    const evidence = entity.evidence as { file: string; title: string }[];
    assert.ok(evidence.length > 0);
    for (const entry of evidence) {
      assert.ok(
        !entry.title.includes(SENTINEL),
        `literal leaked in evidence title: ${entry.title}`,
      );
    }
    const json = serializeOk(proposals);
    assert.ok(
      !json.includes(SENTINEL),
      "literal-bearing title leaked into serialized review JSON",
    );
  });

  it("re-strips literal-bearing titles and assertions when a validated bundle is read after validation", () => {
    // `markValidated` freezes only the wrapper: a caller can swap a record's
    // title (or an assertion) for a literal-bearing string after decoding.
    // Traversal must re-apply the boundary strip instead of trusting the
    // stored value, and serializer reads must strip evidence titles too.
    const SENTINEL = "SECRET-POST-VALIDATION-LITERAL-2c8a";
    const bundle = decodeOk(bundleRaw());
    const record = (
      bundle.value as unknown as {
        records: Record<string, unknown>[];
      }
    ).records[0] as Record<string, unknown>;
    record.title = `UserAccount returns "SECRET ${SENTINEL}"`;
    record.assertions = [
      `UserAccount.display_name equals "SECRET ${SENTINEL}"`,
    ];
    const proposals = proposeRulesFromTests(
      markValidated(sampleDoc()),
      bundle,
      {
        isProxy,
      },
    );
    assert.equal(proposals.success, true, JSON.stringify(proposals));
    if (!proposals.success) throw new Error("unreachable");
    assert.ok(
      !JSON.stringify(proposals.value).includes(SENTINEL),
      "post-validation literal leaked into proposals",
    );
    const json = serializeOk(proposals.value);
    assert.ok(
      !json.includes(SENTINEL),
      "post-validation literal leaked into serialized review JSON",
    );
  });

  it("ignores unknown record fields entirely (never read, invoked, or copied)", () => {
    let invoked = false;
    const raw = {
      source: "s",
      records: [
        {
          file: "tests/x.test.ts",
          title: "UserAccount works",
          assertions: [],
          get sample_values() {
            invoked = true;
            return "LEAK";
          },
          unknown_field: "LEAK",
        },
      ],
    };
    // Accessor fields are never invoked and unknown keys are never read:
    // the decode succeeds without ever touching them.
    const result = decode(raw);
    assert.equal(result.success, true);
    assert.equal(invoked, false);
    const serialized = JSON.stringify(result.value) ?? "";
    assert.ok(!serialized.includes("LEAK"));
    assert.ok(!serialized.includes("sample_values"));
    assert.ok(!serialized.includes("unknown_field"));
  });
});

// ---------------------------------------------------------------------------
// Determinism / serialization
// ---------------------------------------------------------------------------

describe("serialization", () => {
  it("produces byte-identical review JSON for shuffled record order", () => {
    const forwardJson = serializeOk(proposeOk());

    const reversedRaw = bundleRaw();
    reversedRaw.records = (reversedRaw.records as Record<string, unknown>[])
      .slice()
      .reverse();

    const reversedJson = serializeOk(proposeOk(sampleDoc(), reversedRaw));

    const parsed = JSON.parse(forwardJson) as Record<string, unknown>;
    assert.equal(parsed.schema_version, "1.0");
    assert.equal(parsed.target, ".architecture/ontology.discovery-review.json");
    assert.equal(typeof parsed.data_only_notice, "string");
    assert.ok(Array.isArray(parsed.proposals));

    assert.equal(reversedJson, forwardJson);
  });

  it("serializes only the allow-listed proposal fields", () => {
    const proposals = proposeOk() as unknown as Record<string, unknown>[];
    const polluted = proposals.map((proposal) => ({
      ...proposal,
      extra_field: "EXTRA_TOP",
      evidence: (proposal.evidence as Record<string, unknown>[]).map((e) => ({
        ...e,
        extra_evidence: "EXTRA_EV",
      })),
      provenance: {
        ...(proposal.provenance as Record<string, unknown>),
        extra_prov: "EXTRA_PROV",
      },
    }));
    const json = serializeOk(polluted);
    assert.ok(!json.includes("EXTRA_"));
    assert.ok(!json.includes("extra_"));
  });
});

// ---------------------------------------------------------------------------
// Refusal contract
// ---------------------------------------------------------------------------

describe("refusals", () => {
  it("refuses missing options or missing isProxy detector", () => {
    const missingOptions = decodeTestEvidenceBundle(
      bundleRaw(),
      undefined as never,
    );
    expectErr(
      missingOptions,
      "HOSTILE_INPUT",
      "decodeTestEvidenceBundle.options",
    );
    const missingDetector = decodeTestEvidenceBundle(bundleRaw(), {} as never);
    expectErr(
      missingDetector,
      "HOSTILE_INPUT",
      "decodeTestEvidenceBundle.options",
    );
  });

  it("refuses Proxy values and throwing reflection traps without throwing", () => {
    const target = {
      source: "s",
      records: [{ file: "f", title: "t", assertions: [] }],
    };
    const trapped = new Proxy(target as Record<string, unknown>, {
      getOwnPropertyDescriptor() {
        throw new Error("boom");
      },
    });
    expectErr(decode(trapped), "HOSTILE_INPUT");

    const flaggedProxy = new Proxy(target as Record<string, unknown>, {});
    const detector = (value: unknown): boolean => value === flaggedProxy;
    const result = decodeTestEvidenceBundle(flaggedProxy, {
      isProxy: detector,
    });
    expectErr(result, "HOSTILE_INPUT", "bundle");
  });

  it("refuses accessor properties on options and test records", () => {
    const accessorOptions = {
      get isProxy() {
        return isProxy;
      },
    };
    const viaOptions = decodeTestEvidenceBundle(
      bundleRaw(),
      accessorOptions as never,
    );
    expectErr(viaOptions, "HOSTILE_INPUT", "decodeTestEvidenceBundle.options");

    const raw = {
      source: "s",
      records: [
        {
          get file() {
            return "f";
          },
          title: "t",
          assertions: [],
        },
      ],
    };
    const viaRecord = decode(raw);
    expectErr(viaRecord, "HOSTILE_INPUT", "bundle.records.0.file");

    const accessorArray = {
      source: "s",
      get records() {
        return [];
      },
    };
    const viaRecords = decode(accessorArray);
    expectErr(viaRecords, "HOSTILE_INPUT", "bundle.records");
  });

  it("refuses prototype-polluting own keys", () => {
    const pollutedRoot = JSON.parse(
      '{"source":"s","records":[],"__proto__":{"x":1}}',
    ) as Record<string, unknown>;
    expectErr(decode(pollutedRoot), "PROTOTYPE_POLLUTION", "bundle");

    const pollutedRecord = JSON.parse(
      '{"source":"s","records":[{"file":"f","title":"t","assertions":[],"__proto__":{}}]}',
    ) as Record<string, unknown>;
    expectErr(
      decode(pollutedRecord),
      "PROTOTYPE_POLLUTION",
      "bundle.records.0",
    );

    const pollutedOptions = JSON.parse('{"isProxy":null,"__proto__":{}}');
    expectErr(
      decodeTestEvidenceBundle(bundleRaw(), pollutedOptions as never),
      "PROTOTYPE_POLLUTION",
      "decodeTestEvidenceBundle.options",
    );
  });

  it("refuses malformed test records and sparse or non-array collections", () => {
    expectErr(decode(null), "MALFORMED_ONTOLOGY", "bundle");
    expectErr(decode("str"), "MALFORMED_ONTOLOGY", "bundle");
    expectErr(
      decode({ source: "s", records: "nope" }),
      "MALFORMED_ONTOLOGY",
      "bundle.records",
    );
    expectErr(
      decode({ source: "s", records: [null] }),
      "MALFORMED_ONTOLOGY",
      "bundle.records.0",
    );
    expectErr(
      decode({ source: "s", records: [[]] }),
      "HOSTILE_INPUT",
      "bundle.records.0",
    );
    expectErr(
      decode({ records: [{ file: "f", title: "t", assertions: [] }] }),
      "MALFORMED_ONTOLOGY",
      "bundle.source",
    );
    expectErr(
      decode({ source: "s", records: [{ title: "t", assertions: [] }] }),
      "MALFORMED_ONTOLOGY",
      "bundle.records.0.file",
    );
    expectErr(
      decode({ source: "s", records: [{ file: "f", assertions: [] }] }),
      "MALFORMED_ONTOLOGY",
      "bundle.records.0.title",
    );
    expectErr(
      decode({ source: "s", records: [{ file: "f", title: "t" }] }),
      "MALFORMED_ONTOLOGY",
      "bundle.records.0.assertions",
    );
    expectErr(
      decode({
        source: "s",
        records: [{ file: "f", title: "t", assertions: "x" }],
      }),
      "MALFORMED_ONTOLOGY",
      "bundle.records.0.assertions",
    );
    const sparse = { source: "s", records: [] };
    (sparse as { records: unknown[] }).records.length = 2;
    (sparse as { records: unknown[] }).records[1] = {
      file: "f",
      title: "t",
      assertions: [],
    };
    expectErr(decode(sparse), "HOSTILE_INPUT", "bundle.records");
  });

  it("refuses unvalidated or forged ontology and bundle wrappers", () => {
    const raw = bundleRaw();
    const unvalidated = decodeTestEvidenceBundle(raw, { isProxy });
    assert.equal(unvalidated.success, true);
    if (!unvalidated.success) return;

    const forged = {
      value: unvalidated.value,
    } as unknown as Validated<unknown>;
    const noOntology = proposeRulesFromTests(
      forged as never,
      unvalidated as never,
      { isProxy },
    );
    expectErr(noOntology, "HOSTILE_INPUT", "ontology");

    const noBundle = proposeRulesFromTests(
      markValidated(sampleDoc()) as never,
      forged as never,
      { isProxy },
    );
    expectErr(noBundle, "HOSTILE_INPUT", "bundle");
  });

  it("refuses a validated bundle whose records were mutated after validation", () => {
    // `markValidated` freezes only the wrapper, never the wrapped value: a
    // caller can re-define a record field as a throwing getter (or swap in a
    // wrong type) after decoding. Traversal must never invoke the getter and
    // must refuse the invalidated contents instead of throwing.
    const bundle = decodeOk(bundleRaw());
    const record = (
      bundle.value as unknown as {
        records: Record<string, unknown>[];
      }
    ).records[0] as Record<string, unknown>;
    Object.defineProperty(record, "title", {
      get() {
        throw new Error("hostile getter");
      },
      enumerable: true,
      configurable: true,
    });
    const throwingResult = proposeRulesFromTests(
      markValidated(sampleDoc()),
      bundle,
      { isProxy },
    );
    expectErr(throwingResult, "HOSTILE_INPUT", "bundle.records.0.title");

    const retyped = decodeOk(bundleRaw());
    const retypedRecord = (
      retyped.value as unknown as {
        records: Record<string, unknown>[];
      }
    ).records[0] as Record<string, unknown>;
    retypedRecord.title = 42;
    const retypedResult = proposeRulesFromTests(
      markValidated(sampleDoc()),
      retyped,
      { isProxy },
    );
    expectErr(retypedResult, "HOSTILE_INPUT", "bundle.records.0.title");
  });

  it("refuses a validated bundle exceeding decode bounds after validation", () => {
    // The decode path caps records, assertions, and string lengths; traversal
    // must re-enforce those bounds on the mutated-after-validation contents
    // instead of trusting them.
    const decodedSource = decodeOk({ source: "s", records: [] });
    (decodedSource as unknown as { value: { source: string } }).value.source =
      "x".repeat(MAX_TEST_STRING_LENGTH + 1);
    expectErr(
      proposeRulesFromTests(markValidated(sampleDoc()), decodedSource, {
        isProxy,
      }),
      "HOSTILE_INPUT",
      "bundle.source",
    );

    const overRecords = decodeOk({ source: "s", records: [] });
    const decodedRecords = (
      overRecords as unknown as { value: { records: unknown[] } }
    ).value.records;
    while (decodedRecords.length <= MAX_TEST_RECORDS) {
      decodedRecords.push({
        file: "tests/x.test.ts",
        title: "no tokens",
        assertions: [],
      });
    }
    expectErr(
      proposeRulesFromTests(markValidated(sampleDoc()), overRecords, {
        isProxy,
      }),
      "HOSTILE_INPUT",
      "bundle.records",
    );

    const bundle = decodeOk(bundleRaw());
    const record = (
      bundle.value as unknown as {
        records: Record<string, unknown>[];
      }
    ).records[0] as Record<string, unknown>;
    record.file = "f".repeat(MAX_TEST_STRING_LENGTH + 1);
    expectErr(
      proposeRulesFromTests(markValidated(sampleDoc()), bundle, { isProxy }),
      "HOSTILE_INPUT",
      "bundle.records.0",
    );

    const overTitle = decodeOk(bundleRaw());
    const overTitleRecord = (
      overTitle.value as unknown as {
        records: Record<string, unknown>[];
      }
    ).records[0] as Record<string, unknown>;
    overTitleRecord.title = "t".repeat(MAX_TEST_STRING_LENGTH + 1);
    expectErr(
      proposeRulesFromTests(markValidated(sampleDoc()), overTitle, {
        isProxy,
      }),
      "HOSTILE_INPUT",
      "bundle.records.0",
    );

    const overAssertions = decodeOk(bundleRaw());
    const assertionsRecord = (
      overAssertions.value as unknown as {
        records: Record<string, unknown>[];
      }
    ).records[0] as Record<string, unknown>;
    const grown: string[] = [];
    while (grown.length <= MAX_ASSERTIONS_PER_TEST) {
      grown.push("no tokens");
    }
    assertionsRecord.assertions = grown;
    expectErr(
      proposeRulesFromTests(markValidated(sampleDoc()), overAssertions, {
        isProxy,
      }),
      "HOSTILE_INPUT",
      "bundle.records.0.assertions",
    );

    const overAssertionString = decodeOk(bundleRaw());
    const textRecord = (
      overAssertionString.value as unknown as {
        records: Record<string, unknown>[];
      }
    ).records[0] as Record<string, unknown>;
    textRecord.assertions = ["a".repeat(MAX_TEST_STRING_LENGTH + 1)];
    expectErr(
      proposeRulesFromTests(markValidated(sampleDoc()), overAssertionString, {
        isProxy,
      }),
      "HOSTILE_INPUT",
      "bundle.records.0.assertions.0",
    );
  });

  it("refuses missing options or a Proxy-wrapped options object on proposeRulesFromTests", () => {
    expectErr(
      proposeRulesFromTests(
        markValidated(sampleDoc()),
        decodeOk(bundleRaw()),
        undefined as never,
      ),
      "HOSTILE_INPUT",
      "proposeRulesFromTests.options",
    );

    const detector = (value: unknown): boolean =>
      typeof value === "object" &&
      value !== null &&
      (value as { tagged?: boolean }).tagged === true;
    const bag = { isProxy: detector, tagged: true };
    const wrapped = new Proxy(bag as Record<string, unknown>, {});
    const result = proposeRulesFromTests(
      markValidated(sampleDoc()),
      decodeOk(bundleRaw()),
      wrapped as never,
    );
    expectErr(result, "HOSTILE_INPUT", "proposeRulesFromTests.options");
  });

  it("refuses inputs exceeding record, assertion, string, or proposal bounds", () => {
    const tooManyRecords = {
      source: "s",
      records: Array.from({ length: MAX_TEST_RECORDS + 1 }, () => ({
        file: "f",
        title: "t",
        assertions: [],
      })),
    };
    expectErr(decode(tooManyRecords), "BOUNDS_EXCEEDED", "bundle.records");

    const tooManyAssertions = {
      source: "s",
      records: [
        {
          file: "f",
          title: "t",
          assertions: Array.from(
            { length: MAX_ASSERTIONS_PER_TEST + 1 },
            () => "a",
          ),
        },
      ],
    };
    expectErr(
      decode(tooManyAssertions),
      "BOUNDS_EXCEEDED",
      "bundle.records.0.assertions",
    );

    const tooLong = "x".repeat(MAX_TEST_STRING_LENGTH + 1);
    expectErr(
      decode({ source: tooLong, records: [] }),
      "BOUNDS_EXCEEDED",
      "bundle.source",
    );

    // Proposal bound: more distinct matched targets than MAX_RULE_PROPOSALS.
    // Each string is capped at MAX_TEST_STRING_LENGTH, so the entity names
    // are distributed across the title and the assertion texts.
    const names = Array.from(
      { length: MAX_PROPOSALS + 1 },
      (_, i) => `Entity${i}`,
    );
    const texts: string[] = [];
    let current = "";
    for (const name of names) {
      const candidate = current === "" ? name : `${current} ${name}`;
      if (candidate.length > MAX_TEST_STRING_LENGTH - 8) {
        texts.push(current);
        current = name;
      } else {
        current = candidate;
      }
    }
    if (current !== "") texts.push(current);
    assert.ok(texts.length <= MAX_ASSERTIONS_PER_TEST);
    const bigDoc: OntologyDocument = {
      schema_version: "1.0",
      access: { roles: { admin: ["admin"] } },
      entities: names.map((name) => ({
        name,
        sensitivity_group: "internal",
        identity_keys: [],
        properties: {},
      })),
      links: [],
      kinetic_actions: [],
    };
    const bigRaw = {
      source: "s",
      records: [{ file: "f", title: texts[0], assertions: texts.slice(1) }],
    };
    const result = proposeRulesFromTests(
      markValidated(bigDoc),
      decodeOk(bigRaw),
      { isProxy },
    );
    expectErr(result, "BOUNDS_EXCEEDED", "proposals");
  });

  it("refuses on parse budget timeout and hostile injected clock", () => {
    const hostileNow = (): number => {
      throw new Error("clock down");
    };
    const thrownClock = decode(bundleRaw(), hostileNow);
    expectErr(thrownClock, "HOSTILE_INPUT", "timeout");

    const nonFinite = decode(bundleRaw(), () => Number.NaN);
    expectErr(nonFinite, "HOSTILE_INPUT", "timeout");

    // A clock that jumps past the budget mid-decode is a BOUNDS refusal.
    let calls = 0;
    const jumping = (): number => {
      calls += 1;
      return calls % 2 === 1 ? 0 : MAX_PARSE_BUDGET_MS + 1;
    };
    const overBudget = decode(bundleRaw(), jumping);
    expectErr(overBudget, "BOUNDS_EXCEEDED", "timeout");

    const thrownProposal = proposeRulesFromTests(
      markValidated(sampleDoc()) as never,
      decodeOk(bundleRaw()) as never,
      { isProxy, now: hostileNow },
    );
    expectErr(thrownProposal, "HOSTILE_INPUT", "now");

    const nonFiniteProposal = proposeRulesFromTests(
      markValidated(sampleDoc()) as never,
      decodeOk(bundleRaw()) as never,
      { isProxy, now: () => Number.NaN },
    );
    expectErr(nonFiniteProposal, "HOSTILE_INPUT", "now");
  });

  it("refuses a Proxy-wrapped options object on decode", () => {
    const detector = (value: unknown): boolean =>
      typeof value === "object" &&
      value !== null &&
      (value as { tagged?: boolean }).tagged === true;
    const bag = { isProxy: detector, tagged: true };
    const wrapped = new Proxy(bag as Record<string, unknown>, {});
    const result = decodeTestEvidenceBundle(bundleRaw(), wrapped as never);
    expectErr(result, "HOSTILE_INPUT", "decodeTestEvidenceBundle.options");
  });

  it("refuses a revoked Proxy options bag on decode without throwing", () => {
    // A revoked Proxy throws on any reflection (even `Array.isArray`), so the
    // options-validation call itself can throw; the decode entry point must
    // convert that into a refusal instead of propagating the throw.
    const { proxy, revoke } = Proxy.revocable<{ isProxy: () => boolean }>(
      { isProxy },
      {},
    );
    revoke();
    const result = decodeTestEvidenceBundle(bundleRaw(), proxy as never);
    expectErr(result, "HOSTILE_INPUT", "decodeTestEvidenceBundle.options");
  });

  it("refuses colliding NUL-bearing evidence pairs as distinct entries", () => {
    const raw = {
      source: "s",
      records: [
        {
          file: "a\u0000b",
          title: "c UserAccount works",
          assertions: [],
        },
        {
          file: "a",
          title: "b\u0000c UserAccount works",
          assertions: [],
        },
      ],
    };
    const proposals = proposeOk(sampleDoc(), raw);
    const entity = proposals.find(
      (proposal) => proposal.target_name === "UserAccount",
    );
    assert.ok(entity);
    const evidence = entity.evidence as { file: string; title: string }[];
    assert.equal(evidence.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Serializer hardening
// ---------------------------------------------------------------------------

describe("serializeTestRuleProposalReview hardening", () => {
  function oneProposal(): Record<string, unknown> {
    return {
      target_kind: "entity",
      target_name: "UserAccount",
      evidence: [{ file: "tests/x.test.ts", title: "UserAccount works" }],
      status: "pending",
      provenance: { source: "s", path: "records" },
    };
  }

  it("refuses a Proxy-wrapped proposals array", () => {
    const array = [oneProposal()];
    const detector = (value: unknown): boolean => value === array;
    const result = serializeTestRuleProposalReview(array as never, {
      isProxy: detector,
    });
    expectErr(result, "HOSTILE_INPUT", "proposals");
  });

  it("refuses accessor and throwing properties on proposals without escaping", () => {
    const accessor = {
      get target_name() {
        return "UserAccount";
      },
      target_kind: "entity",
      evidence: [{ file: "f", title: "t" }],
      status: "pending",
      provenance: { source: "s", path: "records" },
    };
    expectErr(
      serializeTestRuleProposalReview([accessor] as never, { isProxy }),
      "HOSTILE_INPUT",
      "proposals.0.target_name",
    );

    const throwing = {
      get target_kind() {
        throw new Error("boom");
      },
      target_name: "UserAccount",
      evidence: [{ file: "f", title: "t" }],
      status: "pending",
      provenance: { source: "s", path: "records" },
    };
    const result = serializeTestRuleProposalReview([throwing] as never, {
      isProxy,
    });
    expectErr(result, "HOSTILE_INPUT");
  });

  it("refuses malformed field types and values in proposals", () => {
    const badEvidence = { ...oneProposal(), evidence: "nope" };
    expectErr(
      serializeTestRuleProposalReview([badEvidence] as never, { isProxy }),
      "MALFORMED_ONTOLOGY",
      "proposals.0.evidence",
    );

    const missingProvenance = { ...oneProposal(), provenance: undefined };
    expectErr(
      serializeTestRuleProposalReview([missingProvenance] as never, {
        isProxy,
      }),
      "MALFORMED_ONTOLOGY",
      "proposals.0.provenance",
    );
  });

  it("strips literal-bearing evidence titles when reading proposals", () => {
    const SENTINEL = "SECRET-EVIDENCE-LITERAL-6d3f";
    const proposal = {
      ...oneProposal(),
      evidence: [
        {
          file: "tests/x.test.ts",
          title: `UserAccount returns "SECRET ${SENTINEL}"`,
        },
      ],
    };
    const json = serializeOk([proposal]);
    assert.ok(
      !json.includes(SENTINEL),
      "evidence-title literal leaked into serialized review JSON",
    );
    const parsed = JSON.parse(json) as {
      proposals: { evidence: { title: string }[] }[];
    };
    assert.ok(
      parsed.proposals[0]?.evidence[0]?.title.includes("<string>"),
      `evidence title was not stripped: ${parsed.proposals[0]?.evidence[0]?.title}`,
    );
  });

  it("does not echo unsupported target_kind or status values in errors", () => {
    const SENTINEL = "SECRET-KIND-VALUE-7e1b";
    const badKind = { ...oneProposal(), target_kind: SENTINEL };
    const kindError = expectErr(
      serializeTestRuleProposalReview([badKind] as never, { isProxy }),
      "MALFORMED_ONTOLOGY",
      "proposals.0.target_kind",
    );
    assert.ok(
      !kindError.message.includes(SENTINEL),
      "unsupported target_kind value echoed in error message",
    );

    const badStatus = { ...oneProposal(), status: SENTINEL };
    const statusError = expectErr(
      serializeTestRuleProposalReview([badStatus] as never, { isProxy }),
      "MALFORMED_ONTOLOGY",
      "proposals.0.status",
    );
    assert.ok(
      !statusError.message.includes(SENTINEL),
      "unsupported status value echoed in error message",
    );
  });

  it("refuses proposals exceeding the proposal bound", () => {
    const many = Array.from({ length: MAX_PROPOSALS + 1 }, (_, i) => ({
      ...oneProposal(),
      target_name: `Entity${i}`,
    }));
    expectErr(
      serializeTestRuleProposalReview(many as never, { isProxy }),
      "BOUNDS_EXCEEDED",
      "proposals",
    );
  });

  it("refuses missing or hostile serializer options", () => {
    expectErr(
      serializeTestRuleProposalReview(
        [oneProposal()] as never,
        undefined as never,
      ),
      "HOSTILE_INPUT",
      "serializeTestRuleProposalReview.options",
    );
    expectErr(
      serializeTestRuleProposalReview([oneProposal()] as never, {} as never),
      "HOSTILE_INPUT",
      "serializeTestRuleProposalReview.options",
    );
  });
});
