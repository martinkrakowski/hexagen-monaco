// packages/ontology/__tests__/OntologyAnswerability.test.ts
//
// HXO10: pure ontology answerability check. Each title states what the test
// asserts; each refusal test pins the SPECIFIC error code of its hostile
// path. Every failure path must fail closed: the check never throws and
// never returns a partial report.

import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import {
  checkAnswerability,
  decodeOntologySource,
  MAX_ANSWERABILITY_REFS,
  type AnswerabilityQuery,
  type OntologyCodecErrorCode,
  OntologyCodecError,
  type Validated,
  type OntologyDocument,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

const KNOWN_BOUNDED_CONTEXTS = new Set(["intake", "projects", "billing"]);
const FIXTURE_PATH = fileURLToPath(
  new URL("./fixtures/customer-project.ontology.json", import.meta.url),
);

function expectErr(
  result: { success: boolean; error?: unknown },
  code: OntologyCodecErrorCode,
): OntologyCodecError {
  expect(result.success).toBe(false);
  const error = result.error as OntologyCodecError;
  expect(error).toBeInstanceOf(OntologyCodecError);
  expect(error.code).toBe(code);
  return error;
}

/** Decode the Customer/Project fixture through the boundary codec. */
async function decodeFixture(): Promise<Validated<OntologyDocument>> {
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

/** One reference of every kind against the Customer/Project fixture. */
const FULL_QUERY: AnswerabilityQuery = [
  { kind: "entity", entity: "Customer" },
  { kind: "field", entity: "Project", field: "budget" },
  { kind: "link", link: "HAS_PROJECT" },
  { kind: "action", action: "stage_invoice_entry" },
];

describe("ontology answerability check (HXO10)", () => {
  it("golden_serialised_report_matches_exactly_for_owner_and_finance_clerk", async () => {
    const doc = await decodeFixture();
    const owner = checkAnswerability(doc, FULL_QUERY, "owner");
    const clerk = checkAnswerability(doc, FULL_QUERY, "finance_clerk");
    if (!owner.success || !clerk.success) throw new Error("golden refused");

    expect(JSON.stringify(owner.value, null, 2)).toBe(
      `{
  "status": "answerable",
  "role": "owner",
  "entries": [
    {
      "key": "action:stage_invoice_entry",
      "kind": "action",
      "action": "stage_invoice_entry",
      "status": "covered"
    },
    {
      "key": "entity:Customer",
      "kind": "entity",
      "entity": "Customer",
      "status": "covered"
    },
    {
      "key": "field:Project.budget",
      "kind": "field",
      "entity": "Project",
      "field": "budget",
      "status": "covered"
    },
    {
      "key": "link:HAS_PROJECT",
      "kind": "link",
      "link": "HAS_PROJECT",
      "status": "covered"
    }
  ],
  "counts": {
    "covered": 4,
    "missing": 0,
    "not_readable": 0
  }
}`,
    );

    expect(JSON.stringify(clerk.value, null, 2)).toBe(
      `{
  "status": "partial",
  "role": "finance_clerk",
  "entries": [
    {
      "key": "action:stage_invoice_entry",
      "kind": "action",
      "action": "stage_invoice_entry",
      "status": "not_readable"
    },
    {
      "key": "entity:Customer",
      "kind": "entity",
      "entity": "Customer",
      "status": "covered"
    },
    {
      "key": "field:Project.budget",
      "kind": "field",
      "entity": "Project",
      "field": "budget",
      "status": "not_readable"
    },
    {
      "key": "link:HAS_PROJECT",
      "kind": "link",
      "link": "HAS_PROJECT",
      "status": "not_readable"
    }
  ],
  "counts": {
    "covered": 1,
    "missing": 0,
    "not_readable": 3
  }
}`,
    );
  });

  it("normalisation_invariance_reversed_input_order_produces_byte_identical_report", async () => {
    const doc = await decodeFixture();
    const value = doc.value;
    const reverseProperties = (
      properties: OntologyDocument["entities"][number]["properties"],
    ) =>
      Object.fromEntries(
        Object.entries(properties).reverse(),
      ) as typeof properties;
    const reversed: OntologyDocument = {
      ...value,
      entities: value.entities
        .map((entity) => ({
          ...entity,
          properties: reverseProperties(entity.properties),
        }))
        .reverse(),
      links: [...value.links].reverse(),
      kinetic_actions: [...value.kinetic_actions].reverse(),
    };
    const straight = checkAnswerability(doc, FULL_QUERY, "finance_clerk");
    const shuffled = checkAnswerability(
      markValidated(reversed),
      FULL_QUERY,
      "finance_clerk",
    );
    if (!straight.success || !shuffled.success) {
      throw new Error("answerability refused");
    }
    expect(JSON.stringify(shuffled.value)).toBe(JSON.stringify(straight.value));
  });

  it("role_required_and_owner_versus_finance_clerk_classifies_readability", async () => {
    const doc = await decodeFixture();
    const query: AnswerabilityQuery = [
      { kind: "entity", entity: "Project" },
      { kind: "field", entity: "Project", field: "budget" },
      { kind: "link", link: "HAS_PROJECT" },
      { kind: "action", action: "stage_invoice_entry" },
    ];
    const noRole = checkAnswerability(doc, query, undefined);
    const owner = checkAnswerability(doc, query, "owner");
    const clerk = checkAnswerability(doc, query, "finance_clerk");
    if (!owner.success || !clerk.success) {
      throw new Error("answerability refused");
    }
    expect(noRole.success).toBe(false);
    if (!noRole.success) {
      expect(noRole.error).toBeInstanceOf(OntologyCodecError);
      expect(noRole.error.code).toBe("MALFORMED_ONTOLOGY");
    }

    expect(owner.value.role).toBe("owner");
    expect(owner.value.status).toBe("answerable");
    for (const entry of owner.value.entries) {
      expect(entry.status).toBe("covered");
    }

    expect(clerk.value.role).toBe("finance_clerk");
    // Every query in this fixture touches `Project` (restricted), so with
    // `finance_clerk` (general only) nothing is covered: unanswerable.
    expect(clerk.value.status).toBe("unanswerable");
    const statuses = new Map(
      clerk.value.entries.map((entry) => [entry.key, entry.status]),
    );
    expect(statuses.get("entity:Project")).toBe("not_readable");
    expect(statuses.get("field:Project.budget")).toBe("not_readable");
    expect(statuses.get("link:HAS_PROJECT")).toBe("not_readable");
    expect(statuses.get("action:stage_invoice_entry")).toBe("not_readable");
    expect(clerk.value.counts).toEqual({
      covered: 0,
      missing: 0,
      not_readable: 4,
    });
  });

  it("missing_references_yield_partial_or_unanswerable_summary", async () => {
    const doc = await decodeFixture();
    const query: AnswerabilityQuery = [
      { kind: "entity", entity: "Customer" },
      { kind: "entity", entity: "Unknown" },
      { kind: "field", entity: "Project", field: "nope" },
      { kind: "field", entity: "Missing", field: "nope" },
      { kind: "link", link: "NO_LINK" },
      { kind: "action", action: "no_action" },
    ];
    const result = checkAnswerability(doc, query, "owner");
    if (!result.success) throw result.error;
    expect(result.value.status).toBe("partial");
    expect(result.value.counts).toEqual({
      covered: 1,
      missing: 0,
      not_readable: 5,
    });
    for (const entry of result.value.entries) {
      if (entry.key === "entity:Customer") {
        expect(entry.status).toBe("covered");
      } else {
        expect(entry.status).toBe("not_readable");
      }
    }

    const onlyMissing = checkAnswerability(
      doc,
      [{ kind: "link", link: "NO_LINK" }],
      "owner",
    );
    if (!onlyMissing.success) throw onlyMissing.error;
    expect(onlyMissing.value.status).toBe("unanswerable");
    expect(onlyMissing.value.counts.missing).toBe(0);
    expect(onlyMissing.value.counts.covered).toBe(0);
  });

  it("refuses_malformed_or_hostile_ontology_document", async () => {
    const bogus = markValidated({
      schema_version: "1.0",
      access: { roles: { owner: [] } },
      entities: [{ name: "X" }],
    } as unknown as OntologyDocument);
    const result = checkAnswerability(bogus, FULL_QUERY, "owner");
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unreachable");
    // Either the codec's typed refusal or a wrapped HOSTILE_INPUT — the
    // normalisation failure must never be swallowed.
    expect(result.error).toBeInstanceOf(OntologyCodecError);
    expect(["MALFORMED_ONTOLOGY", "HOSTILE_INPUT"]).toContain(
      result.error.code,
    );
    expect(result.error.path).toMatch(/^ontology/);
    // A normaliser throw whose throwable is itself a Proxy refusing every
    // reflective access must be refused too, without throwing.
    const proxyThrowableDoc = new Proxy(
      {} as unknown as Validated<OntologyDocument>,
      {
        getPrototypeOf() {
          throw refusingThrowable();
        },
        getOwnPropertyDescriptor() {
          throw refusingThrowable();
        },
      },
    );
    let proxyResult: unknown;
    expect(() => {
      proxyResult = checkAnswerability(proxyThrowableDoc, FULL_QUERY, "owner");
    }).not.toThrow();
    const proxyChecked = proxyResult as ReturnType<typeof checkAnswerability>;
    if (proxyChecked.success) throw new Error("proxy throwable doc accepted");
    expect(proxyChecked.error).toBeInstanceOf(OntologyCodecError);
    expect(proxyChecked.error.code).toBe("HOSTILE_INPUT");
    expect(proxyChecked.error.path).toMatch(/^ontology/);
  });

  it("refuses_null_and_non_array_query", async () => {
    const doc = await decodeFixture();
    const nullError = expectErr(
      checkAnswerability(doc, null as unknown as AnswerabilityQuery, "owner"),
      "MALFORMED_ONTOLOGY",
    );
    expect(nullError.path).toBe("query");
    expectErr(
      checkAnswerability(
        doc,
        undefined as unknown as AnswerabilityQuery,
        "owner",
      ),
      "MALFORMED_ONTOLOGY",
    );
    expectErr(
      checkAnswerability(
        doc,
        "entity:Customer" as unknown as AnswerabilityQuery,
        "owner",
      ),
      "MALFORMED_ONTOLOGY",
    );
    expectErr(
      checkAnswerability(
        doc,
        {
          kind: "entity",
          entity: "Customer",
        } as unknown as AnswerabilityQuery,
        "owner",
      ),
      "MALFORMED_ONTOLOGY",
    );
  });

  it("refuses_empty_query_never_reports_answerable", async () => {
    const doc = await decodeFixture();
    expectErr(checkAnswerability(doc, [], "owner"), "MALFORMED_ONTOLOGY");
  });

  it("refuses_query_exceeding_max_refs_bound", async () => {
    const doc = await decodeFixture();
    const oversized: AnswerabilityQuery = Array.from(
      { length: MAX_ANSWERABILITY_REFS + 1 },
      (_, i) => ({
        kind: "entity" as const,
        // Distinct names keep the duplicates guard out of the way.
        entity: `E${String(i).padStart(3, "0")}`,
      }),
    );
    expectErr(checkAnswerability(doc, oversized, "owner"), "BOUNDS_EXCEEDED");
  });

  it("refuses_sparse_array_and_throwing_getter_in_query", async () => {
    const doc = await decodeFixture();
    // Sparse: declared length exceeds the exposed own keys.
    const sparse: unknown = ["x"];
    (sparse as string[]).length = 3;
    expectErr(
      checkAnswerability(doc, sparse as AnswerabilityQuery, "owner"),
      "HOSTILE_INPUT",
    );
    // A true index hole.
    const holed: unknown[] = [];
    holed[0] = { kind: "entity", entity: "Customer" };
    holed[2] = { kind: "entity", entity: "Project" };
    const holedResult = checkAnswerability(
      doc,
      holed as unknown as AnswerabilityQuery,
      "owner",
    );
    expectErr(holedResult, "HOSTILE_INPUT");
    // A getter that throws must never be invoked — the accessor is refused.
    const accessor: unknown[] = [{ kind: "entity", entity: "Customer" }];
    Object.defineProperty(accessor, 0, {
      get() {
        throw new Error("getter invoked");
      },
      enumerable: true,
    });
    const accessorResult = checkAnswerability(
      doc,
      accessor as unknown as AnswerabilityQuery,
      "owner",
    );
    if (accessorResult.success) throw new Error("accessor accepted");
    expect(accessorResult.error).toBeInstanceOf(OntologyCodecError);
    expect(accessorResult.error.code).toBe("HOSTILE_INPUT");
  });

  it("refuses_item_with_too_many_or_symbol_keys", async () => {
    const doc = await decodeFixture();
    const tooMany = [
      {
        kind: "entity",
        entity: "Customer",
        extra: 1,
        another: 2,
        yetAnother: 3,
      },
    ];
    expectErr(
      checkAnswerability(
        doc,
        tooMany as unknown as AnswerabilityQuery,
        "owner",
      ),
      "BOUNDS_EXCEEDED",
    );
    const withSymbol: Record<PropertyKey, unknown> = {
      kind: "entity",
      entity: "Customer",
    };
    withSymbol[Symbol("hostile")] = 1;
    const symbolResult = checkAnswerability(
      doc,
      [withSymbol] as unknown as AnswerabilityQuery,
      "owner",
    );
    expectErr(symbolResult, "HOSTILE_INPUT");
  });

  it("refuses_malformed_record_and_accessor_on_query_item", async () => {
    const doc = await decodeFixture();
    // Null item.
    expectErr(
      checkAnswerability(doc, [null] as unknown as AnswerabilityQuery, "owner"),
      "MALFORMED_ONTOLOGY",
    );
    // Non-plain object (inherited prototype).
    class Hostile {
      kind = "entity";
      entity = "Customer";
    }
    expectErr(
      checkAnswerability(
        doc,
        [new Hostile()] as unknown as AnswerabilityQuery,
        "owner",
      ),
      "MALFORMED_ONTOLOGY",
    );
    // Non-enumerable own property.
    const hidden: Record<string, unknown> = { kind: "entity" };
    Object.defineProperty(hidden, "entity", {
      value: "Customer",
      enumerable: false,
    });
    expectErr(
      checkAnswerability(
        doc,
        [hidden] as unknown as AnswerabilityQuery,
        "owner",
      ),
      "HOSTILE_INPUT",
    );
    // Accessor property on an item — the getter must never be invoked.
    const accessorItem: Record<string, unknown> = { kind: "entity" };
    Object.defineProperty(accessorItem, "entity", {
      get() {
        throw new Error("getter invoked");
      },
      enumerable: true,
    });
    const accessorResult = checkAnswerability(
      doc,
      [accessorItem] as unknown as AnswerabilityQuery,
      "owner",
    );
    if (accessorResult.success) throw new Error("accessor accepted");
    expect(accessorResult.error.code).toBe("HOSTILE_INPUT");
  });

  it("refuses_prototype_polluting_keys_in_query", async () => {
    const doc = await decodeFixture();
    // Polluted array.
    const polluted: unknown[] = [{ kind: "entity", entity: "Customer" }];
    Object.defineProperty(polluted, "__proto__", {
      value: { kind: "entity" },
      enumerable: true,
    });
    expectErr(
      checkAnswerability(
        doc,
        polluted as unknown as AnswerabilityQuery,
        "owner",
      ),
      "PROTOTYPE_POLLUTION",
    );
    // Polluted item.
    const item: Record<string, unknown> = { kind: "entity" };
    Object.defineProperty(item, "__proto__", {
      value: "Customer",
      enumerable: true,
    });
    expectErr(
      checkAnswerability(doc, [item] as unknown as AnswerabilityQuery, "owner"),
      "PROTOTYPE_POLLUTION",
    );
  });

  it("refuses_unsupported_reference_kind", async () => {
    const doc = await decodeFixture();
    const error = expectErr(
      checkAnswerability(
        doc,
        [
          { kind: "table", entity: "Customer" },
        ] as unknown as AnswerabilityQuery,
        "owner",
      ),
      "UNSUPPORTED_TYPE",
    );
    expect(error.path).toBe("query[0].kind");
  });

  it("refuses_non_identifier_reference_names", async () => {
    const doc = await decodeFixture();
    // Non-string and empty names.
    expectErr(
      checkAnswerability(
        doc,
        [{ kind: "entity", entity: 42 }] as unknown as AnswerabilityQuery,
        "owner",
      ),
      "MALFORMED_ONTOLOGY",
    );
    expectErr(
      checkAnswerability(
        doc,
        [{ kind: "entity", entity: "" }] as unknown as AnswerabilityQuery,
        "owner",
      ),
      "MALFORMED_ONTOLOGY",
    );
    // Non-identifier shapes.
    expectErr(
      checkAnswerability(
        doc,
        [{ kind: "entity", entity: "9bad" }] as unknown as AnswerabilityQuery,
        "owner",
      ),
      "INVALID_IDENTIFIER",
    );
    expectErr(
      checkAnswerability(
        doc,
        [
          { kind: "field", entity: "Project", field: "has space" },
        ] as unknown as AnswerabilityQuery,
        "owner",
      ),
      "INVALID_IDENTIFIER",
    );
    // Oversized (beyond MAX_STRING_LENGTH).
    expectErr(
      checkAnswerability(
        doc,
        [
          { kind: "link", link: "x".repeat(300) },
        ] as unknown as AnswerabilityQuery,
        "owner",
      ),
      "BOUNDS_EXCEEDED",
    );
    expectErr(
      checkAnswerability(
        doc,
        [
          { kind: "action", action: "x".repeat(300) },
        ] as unknown as AnswerabilityQuery,
        "owner",
      ),
      "BOUNDS_EXCEEDED",
    );
  });

  it("refuses_duplicate_references_in_query", async () => {
    const doc = await decodeFixture();
    const error = expectErr(
      checkAnswerability(
        doc,
        [
          { kind: "entity", entity: "Customer" },
          { kind: "entity", entity: "Customer" },
        ],
        "owner",
      ),
      "DUPLICATE_NAME",
    );
    expect(error.path).toBe("query[1]");
  });

  it("absent_and_unreadable_references_return_identical_not_readable_status", async () => {
    const doc = await decodeFixture();
    const absent: AnswerabilityQuery = [
      { kind: "entity", entity: "Unknown" },
      { kind: "field", entity: "Unknown", field: "nope" },
      { kind: "link", link: "NO_LINK" },
      { kind: "action", action: "no_action" },
    ];
    const absentResult = checkAnswerability(doc, absent, "finance_clerk");
    if (!absentResult.success) throw absentResult.error;
    for (const entry of absentResult.value.entries) {
      expect(entry.status).toBe("not_readable");
    }
    expect(absentResult.value.counts).toEqual({
      covered: 0,
      missing: 0,
      not_readable: 4,
    });

    const unreadable: AnswerabilityQuery = [
      { kind: "entity", entity: "Project" },
      { kind: "field", entity: "Project", field: "budget" },
      { kind: "link", link: "HAS_PROJECT" },
      { kind: "action", action: "stage_invoice_entry" },
    ];
    const unreadableResult = checkAnswerability(
      doc,
      unreadable,
      "finance_clerk",
    );
    if (!unreadableResult.success) throw unreadableResult.error;
    for (const entry of unreadableResult.value.entries) {
      expect(entry.status).toBe("not_readable");
    }
    expect(unreadableResult.value.counts).toEqual(absentResult.value.counts);
  });

  it("refuses_missing_or_null_role", async () => {
    const doc = await decodeFixture();
    const missing = expectErr(
      checkAnswerability(doc, FULL_QUERY, undefined),
      "MALFORMED_ONTOLOGY",
    );
    expect(missing.path).toBe("role");
    const nullRole = expectErr(
      checkAnswerability(doc, FULL_QUERY, null as unknown as string),
      "MALFORMED_ONTOLOGY",
    );
    expect(nullRole.path).toBe("role");
  });

  it("refuses_unknown_or_invalid_role", async () => {
    const doc = await decodeFixture();
    expectErr(
      checkAnswerability(doc, FULL_QUERY, "no_such_role"),
      "UNKNOWN_ROLE",
    );
    expectErr(
      checkAnswerability(doc, FULL_QUERY, "9bad"),
      "INVALID_IDENTIFIER",
    );
    expectErr(checkAnswerability(doc, FULL_QUERY, ""), "MALFORMED_ONTOLOGY");
  });

  /** A throwable that refuses every reflective access on itself. */
  function refusingThrowable(): unknown {
    const refuse = (): never => {
      throw new Error("trap refused");
    };
    return new Proxy(
      {},
      {
        getPrototypeOf: refuse,
        get: refuse,
        ownKeys: refuse,
        getOwnPropertyDescriptor: refuse,
      },
    );
  }

  it("refuses_revoked_proxy_query_without_throwing", async () => {
    const doc = await decodeFixture();
    const { proxy, revoke } = Proxy.revocable([], {});
    revoke();
    let result: unknown;
    expect(() => {
      result = checkAnswerability(
        doc,
        proxy as unknown as AnswerabilityQuery,
        "owner",
      );
    }).not.toThrow();
    const checked = result as ReturnType<typeof checkAnswerability>;
    if (checked.success) throw new Error("revoked proxy accepted");
    expect(checked.error).toBeInstanceOf(OntologyCodecError);
    expect(checked.error.code).toBe("HOSTILE_INPUT");
    expect(checked.error.path).toBe("query");
  });

  it("refuses_proxy_query_with_throwing_traps_without_throwing", async () => {
    const doc = await decodeFixture();
    const throwing = (): never => {
      throw new Error("trap refused");
    };
    const withTrap = (trap: PropertyKey): AnswerabilityQuery =>
      new Proxy([{ kind: "entity", entity: "Customer" }], {
        [trap]: throwing,
      } as ProxyHandler<unknown[]>) as unknown as AnswerabilityQuery;
    for (const trap of ["get", "ownKeys", "getOwnPropertyDescriptor"]) {
      let result: unknown;
      expect(() => {
        result = checkAnswerability(doc, withTrap(trap), "owner");
      }).not.toThrow();
      const checked = result as ReturnType<typeof checkAnswerability>;
      if (checked.success) throw new Error(`trap ${String(trap)} accepted`);
      expect(checked.error).toBeInstanceOf(OntologyCodecError);
      expect(checked.error.code).toBe("HOSTILE_INPUT");
    }
    // Item-level traps.
    const itemThrow = (): never => {
      throw new Error("trap refused");
    };
    for (const trap of [
      "getPrototypeOf",
      "ownKeys",
      "getOwnPropertyDescriptor",
    ]) {
      const itemProxy = new Proxy({ kind: "entity", entity: "Customer" }, {
        [trap]: itemThrow,
      } as ProxyHandler<Record<string, unknown>>);
      let result: unknown;
      expect(() => {
        result = checkAnswerability(
          doc,
          [itemProxy] as unknown as AnswerabilityQuery,
          "owner",
        );
      }).not.toThrow();
      const checked = result as ReturnType<typeof checkAnswerability>;
      if (checked.success) throw new Error(`item trap ${trap} accepted`);
      expect(checked.error).toBeInstanceOf(OntologyCodecError);
      expect(checked.error.code).toBe("HOSTILE_INPUT");
    }
  });

  it("refuses_object_with_throwing_getter_and_proxy_throwable", async () => {
    const doc = await decodeFixture();
    // (a) A query item carrying a throwing getter property — the getter is
    // never invoked; the accessor is refused instead.
    let getterInvoked = false;
    const item: Record<string, unknown> = { kind: "entity" };
    Object.defineProperty(item, "entity", {
      get() {
        getterInvoked = true;
        throw new Error("getter invoked");
      },
      enumerable: true,
    });
    const getterResult = checkAnswerability(
      doc,
      [item] as unknown as AnswerabilityQuery,
      "owner",
    );
    if (getterResult.success) throw new Error("getter item accepted");
    expect(getterResult.error.code).toBe("HOSTILE_INPUT");
    expect(getterInvoked).toBe(false);
    // (b) A Proxy query whose get trap throws a Proxy throwable refusing
    // every reflective access.
    const proxyThrowable = new Proxy([{ kind: "entity", entity: "C" }], {
      get: () => {
        throw refusingThrowable();
      },
    });
    let proxyResult: unknown;
    expect(() => {
      proxyResult = checkAnswerability(
        doc,
        proxyThrowable as unknown as AnswerabilityQuery,
        "owner",
      );
    }).not.toThrow();
    const proxyChecked = proxyResult as ReturnType<typeof checkAnswerability>;
    if (proxyChecked.success) throw new Error("proxy throwable accepted");
    expect(proxyChecked.error).toBeInstanceOf(OntologyCodecError);
    expect(proxyChecked.error.code).toBe("HOSTILE_INPUT");
    // (c) A Proxy query whose get trap throws an object with a throwing
    // `message` getter — the getter is never invoked.
    let messageGetterInvoked = false;
    const messageThrowable = new Proxy([{ kind: "entity", entity: "C" }], {
      get: () => {
        throw Object.defineProperty({}, "message", {
          get() {
            messageGetterInvoked = true;
            throw new Error("message getter invoked");
          },
          enumerable: true,
        });
      },
    });
    let messageResult: unknown;
    expect(() => {
      messageResult = checkAnswerability(
        doc,
        messageThrowable as unknown as AnswerabilityQuery,
        "owner",
      );
    }).not.toThrow();
    const messageChecked = messageResult as ReturnType<
      typeof checkAnswerability
    >;
    if (messageChecked.success) throw new Error("message throwable accepted");
    expect(messageChecked.error.code).toBe("HOSTILE_INPUT");
    expect(messageGetterInvoked).toBe(false);
  });

  it("bounds_echoed_message_for_long_throwable_and_cyclic_value", async () => {
    const doc = await decodeFixture();
    const assertBounded = (result: unknown, label: string): void => {
      const checked = result as ReturnType<typeof checkAnswerability>;
      if (checked.success) throw new Error(`${label} accepted`);
      expect(checked.error).toBeInstanceOf(OntologyCodecError);
      expect(checked.error.code).toBe("HOSTILE_INPUT");
      expect(checked.error.message.length).toBeLessThanOrEqual(256);
    };
    // (a) A trap throwing a 100k-character message.
    const longMessageQuery = new Proxy([{ kind: "entity", entity: "C" }], {
      get: () => {
        throw new Error("a".repeat(100_000));
      },
    });
    let longResult: unknown;
    expect(() => {
      longResult = checkAnswerability(
        doc,
        longMessageQuery as unknown as AnswerabilityQuery,
        "owner",
      );
    }).not.toThrow();
    assertBounded(longResult, "long message");
    // (b) A trap throwing a cyclic object whose string conversion throws.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    Object.defineProperty(cyclic, Symbol.toPrimitive, {
      value: () => {
        throw new Error("unconvertible");
      },
      enumerable: true,
    });
    const cyclicQuery = new Proxy([{ kind: "entity", entity: "C" }], {
      get: () => {
        throw cyclic;
      },
    });
    let cyclicResult: unknown;
    expect(() => {
      cyclicResult = checkAnswerability(
        doc,
        cyclicQuery as unknown as AnswerabilityQuery,
        "owner",
      );
    }).not.toThrow();
    assertBounded(cyclicResult, "cyclic value");
    // (c) A query array with an arbitrarily long all-digit extra key.
    const longDigitKey: unknown[] = [{ kind: "entity", entity: "Customer" }];
    Object.defineProperty(longDigitKey, "9".repeat(500), {
      value: 1,
      enumerable: true,
    });
    let digitResult: unknown;
    expect(() => {
      digitResult = checkAnswerability(
        doc,
        longDigitKey as unknown as AnswerabilityQuery,
        "owner",
      );
    }).not.toThrow();
    assertBounded(digitResult, "long all-digit key");
    // (d) A query item with an arbitrarily long extra key.
    const longExtraItem = {
      kind: "entity",
      entity: "Customer",
      ["k".repeat(500)]: 1,
    };
    let extraResult: unknown;
    expect(() => {
      extraResult = checkAnswerability(
        doc,
        [longExtraItem] as unknown as AnswerabilityQuery,
        "owner",
      );
    }).not.toThrow();
    assertBounded(extraResult, "long extra key");
  });

  it("echo_truncates_by_code_points_after_stripping_control_characters", async () => {
    const doc = await decodeFixture();
    // A long `kind` string is echoed verbatim inside the UNSUPPORTED_TYPE
    // refusal message, so it exercises the echo truncation directly.
    const echoOf = (kind: string): string | null => {
      const result = checkAnswerability(
        doc,
        [{ kind, entity: "Customer" }] as unknown as AnswerabilityQuery,
        "owner",
      );
      if (result.success) throw new Error("long kind accepted");
      if (result.error.code !== "UNSUPPORTED_TYPE") {
        return null;
      }
      const prefix = "unknown reference kind ";
      const start = result.error.message.indexOf(prefix);
      if (start < 0) return null;
      const end = result.error.message.indexOf(" at query[0].kind", start);
      if (end < 0) return null;
      return result.error.message.slice(start + prefix.length, end);
    };
    // (a) Exactly 64 emoji (one code point each): unchanged, no ellipsis.
    const emoji64 = "🙂".repeat(64);
    expect(echoOf(emoji64)).toBe(emoji64);
    // (b) 65 emoji: truncated to 64 code points, then the ellipsis.
    expect(echoOf("🙂".repeat(65))).toBe(`${emoji64}...`);
    // (c) 64 printable characters followed by a control character: the
    // control character is stripped and no ellipsis is appended.
    const printable64 = "a".repeat(64);
    expect(echoOf(`${printable64}\u0001`)).toBe(printable64);
  });

  it("echo_of_oversized_input_returns_bounded_output_quickly", async () => {
    const doc = await decodeFixture();
    // A 5 MB string reaching the echo path must not be copied in full: the
    // result is capped at 64 code points plus "..." and the echo finishes
    // without scanning into a second, proportional copy.
    const oversized = `${"a".repeat(2_500_000)}🙂${"a".repeat(2_500_000)}`;
    const startedAt = Date.now();
    const result = checkAnswerability(
      doc,
      [
        { kind: oversized, entity: "Customer" },
      ] as unknown as AnswerabilityQuery,
      "owner",
    );
    const elapsedMs = Date.now() - startedAt;
    if (result.success) throw new Error("oversized kind accepted");
    expect(result.error.code).toBe("UNSUPPORTED_TYPE");
    const prefix = "unknown reference kind ";
    const start = result.error.message.indexOf(prefix);
    expect(start).toBeGreaterThanOrEqual(0);
    const echo = result.error.message.slice(
      start + prefix.length,
      result.error.message.indexOf(" at query[0].kind", start),
    );
    expect([...echo].length).toBeLessThanOrEqual(67);
    expect(echo.endsWith("...")).toBe(true);
    expect(echo.startsWith("a".repeat(64))).toBe(true);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it("echo_scan_is_bounded_for_control_character_padded_input", async () => {
    const doc = await decodeFixture();
    const echoOf = (kind: string): string => {
      const result = checkAnswerability(
        doc,
        [{ kind, entity: "Customer" }] as unknown as AnswerabilityQuery,
        "owner",
      );
      if (result.success) throw new Error("kind accepted");
      expect(result.error.code).toBe("UNSUPPORTED_TYPE");
      const prefix = "unknown reference kind ";
      const start = result.error.message.indexOf(prefix);
      expect(start).toBeGreaterThanOrEqual(0);
      const end = result.error.message.indexOf(" at query[0].kind", start);
      expect(end).toBeGreaterThanOrEqual(0);
      return result.error.message.slice(start + prefix.length, end);
    };
    // 64 printable characters followed by a very long control-character
    // suffix: the scan must stop at its fixed cap instead of walking the
    // whole suffix, and the emitted text is still the first 64 printable
    // code points (the scan cap appends the ellipsis).
    const printable64 = "a".repeat(64);
    const padded = printable64 + "\u0001".repeat(1_000_000);
    const startedAt = Date.now();
    const echo = echoOf(padded);
    const elapsedMs = Date.now() - startedAt;
    expect(echo).toBe(`${printable64}...`);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it("echo_of_huge_bigint_is_a_placeholder_and_small_bigint_is_stringified", async () => {
    const doc = await decodeFixture();
    const echoOfThrown = (thrown: unknown): string => {
      const query = new Proxy([{ kind: "entity", entity: "C" }], {
        get: () => {
          throw thrown;
        },
      });
      const result = checkAnswerability(
        doc,
        query as unknown as AnswerabilityQuery,
        "owner",
      );
      expect(result.success).toBe(false);
      if (result.success) throw new Error("unreachable");
      expect(result.error.code).toBe("HOSTILE_INPUT");
      const prefix = "query inspection refused: ";
      const start = result.error.message.indexOf(prefix);
      expect(start).toBeGreaterThanOrEqual(0);
      return result.error.message.slice(start + prefix.length);
    };
    // A huge bigint is never stringified — the fixed placeholder is emitted.
    expect(echoOfThrown(10n ** 100000n)).toBe("[bigint]");
    expect(echoOfThrown(-(10n ** 100000n))).toBe("[bigint]");
    // A small bigint is stringified and echoed as usual.
    expect(echoOfThrown(42n)).toBe("42");
    expect(echoOfThrown(-(10n ** 62n))).toBe(`-1${"0".repeat(62)}`);
  });
});
