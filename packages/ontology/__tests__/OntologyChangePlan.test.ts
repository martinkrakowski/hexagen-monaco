// packages/ontology/__tests__/OntologyChangePlan.test.ts
//
// Lane HXO17 unit tests: the pure change-plan / blast-radius reporter.
// Every title states what the test asserts; each body proves it.

import { describe, expect, it } from "vitest";
import { types } from "node:util";
import {
  decodeOntology,
  MAX_SERIALIZE_NODES,
  planOntologyChange,
  serializeOntologyChangePlan,
  type OntologyChangePlanReport,
  type OntologyDecodeOptions,
  type OntologyDocument,
  type Validated,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

const DECODE_OPTIONS: OntologyDecodeOptions = {
  isProxy: types.isProxy,
  knownBoundedContexts: new Set(["intake"]),
};

const PLAN_OPTIONS = { isProxy: types.isProxy };
const SERIALIZE_OPTIONS = { isProxy: types.isProxy };

/** Decode helper: assert success and return the validated document. */
function decode(raw: unknown): Validated<OntologyDocument> {
  const result = decodeOntology(raw, DECODE_OPTIONS);
  if (!result.success) {
    throw new Error(`expected decode success, got ${result.error.message}`);
  }
  return result.value;
}

/** Plan helper: assert success and return the report. */
function plan(
  before: Validated<OntologyDocument>,
  after: Validated<OntologyDocument>,
  options: Record<string, unknown> = PLAN_OPTIONS,
): OntologyChangePlanReport {
  const result = planOntologyChange(before, after, options as never);
  if (!result.success) {
    throw new Error(`expected plan success, got ${result.error.message}`);
  }
  return result.value;
}

/** Serialize helper: assert success and return the JSON string. */
function serialize(report: OntologyChangePlanReport): string {
  const result = serializeOntologyChangePlan(report, SERIALIZE_OPTIONS);
  if (!result.success) {
    throw new Error(`expected serialize success, got ${result.error.message}`);
  }
  return result.value;
}

/** Expect a refusal and return the typed error code. */
function refused(result: { success: boolean; error?: unknown }): string {
  expect(result.success).toBe(false);
  const error = result.error as { code: string; message: string };
  expect(error).toBeInstanceOf(Error);
  return error.code;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Base document: two entities, one self link, two kinetic actions. */
function beforeDoc(): Record<string, unknown> {
  return {
    schema_version: "1.0",
    access: { roles: { operator: ["general"], viewer: ["general"] } },
    entities: [
      {
        name: "Customer",
        bounded_context: "intake",
        sensitivity_group: "general",
        certification_status: "certified",
        identity_keys: ["email"],
        properties: {
          email: { type: "uuid", certification_status: "certified" },
          name: { type: "string", certification_status: "certified" },
          legacy: { type: "string" },
        },
      },
      {
        name: "AuditLog",
        bounded_context: "intake",
        sensitivity_group: "general",
        certification_status: "certified",
        identity_keys: ["id"],
        properties: { id: { type: "uuid" } },
      },
    ],
    links: [
      {
        name: "customer_renames",
        from: "Customer",
        to: "Customer",
        cardinality: "one_to_many",
        certification_status: "certified",
        join: { from_field: "email", to_field: "email" },
      },
    ],
    kinetic_actions: [
      {
        name: "deploy",
        bounded_context: "intake",
        target: "Customer",
        certification_status: "certified",
        allowed_roles: ["operator"],
        payload: { note: { type: "string" } },
        invariants: [{ scope: "entity", field: "note", op: "eq", value: "OK" }],
        requires_approval: true,
      },
      {
        name: "purge",
        bounded_context: "intake",
        target: "AuditLog",
        certification_status: "certified",
        allowed_roles: ["operator"],
        payload: { reason: { type: "string" } },
        invariants: [
          { scope: "entity", field: "reason", op: "eq", value: "GDPR" },
        ],
      },
    ],
  };
}

/** Comprehensive change: adds, removes, widenings, and demotions. */
function afterDoc(): Record<string, unknown> {
  return {
    schema_version: "1.0",
    access: {
      roles: { viewer: ["general", "restricted"], operator: ["general"] },
    },
    entities: [
      {
        name: "Shipment",
        bounded_context: "intake",
        sensitivity_group: "general",
        identity_keys: ["id"],
        properties: { id: { type: "uuid" } },
      },
      {
        name: "Customer",
        bounded_context: "intake",
        sensitivity_group: "general",
        certification_status: "certified",
        identity_keys: ["email"],
        properties: {
          email: { type: "uuid", certification_status: "certified" },
          name: { type: "string" },
          age: { type: "number" },
        },
      },
    ],
    links: [],
    kinetic_actions: [
      {
        name: "sync",
        bounded_context: "intake",
        target: "Customer",
        allowed_roles: ["operator"],
        payload: { note: { type: "string" } },
        invariants: [{ scope: "entity", field: "note", op: "eq", value: "OK" }],
        requires_approval: false,
      },
      {
        name: "deploy",
        bounded_context: "intake",
        target: "Customer",
        certification_status: "certified",
        allowed_roles: ["operator", "viewer"],
        payload: { note: { type: "string" } },
        invariants: [{ scope: "entity", field: "note", op: "eq", value: "OK" }],
        requires_approval: false,
      },
    ],
  };
}

/** A byte-reordered copy of the same document (keys + array order). */
function reorderedDoc(raw: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
  const doc = copy as unknown as {
    access: { roles: Record<string, string[]> };
    entities: Record<string, unknown>[];
    links: Record<string, unknown>[];
    kinetic_actions: Record<string, unknown>[];
  };
  doc.access.roles = Object.fromEntries(
    Object.entries(doc.access.roles).reverse(),
  );
  doc.entities = [...doc.entities].reverse();
  doc.links = [...doc.links].reverse();
  doc.kinetic_actions = [...doc.kinetic_actions].reverse();
  for (const entity of doc.entities) {
    const reordered: Record<string, unknown> = {};
    for (const key of Object.keys(entity).reverse()) {
      reordered[key] = entity[key];
    }
    for (const key of Object.keys(entity)) delete entity[key];
    Object.assign(entity, reordered);
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Golden snapshots & byte-stability
// ---------------------------------------------------------------------------

describe("planOntologyChange golden and byte-stability", () => {
  it("reports status unchanged with every array empty for identical documents", () => {
    const doc = decode(beforeDoc());
    const report = plan(doc, doc);
    expect(report.status).toBe("unchanged");
    expect(report.artefacts).toEqual([]);
    expect(report.rls_policies).toEqual([]);
    expect(report.mcp_tools).toEqual([]);
    expect(report.kinetic_actions).toEqual([]);
    expect(report.certified_elements).toEqual([]);
    expect(report.consequences).toEqual([]);
    expect(report.schema_version).toBe("1.0");
  });

  it("serialises the unchanged report to the golden JSON snapshot", () => {
    const doc = decode(beforeDoc());
    expect(serialize(plan(doc, doc))).toMatchInlineSnapshot(`
      "{
        "artefacts": [],
        "certified_elements": [],
        "consequences": [],
        "kinetic_actions": [],
        "mcp_tools": [],
        "rls_policies": [],
        "schema_version": "1.0",
        "status": "unchanged"
      }"
    `);
  });

  it("produces byte-identical output for reordered but equivalent documents", () => {
    const before = decode(beforeDoc());
    const after = decode(afterDoc());
    const reorderedAfter = decode(reorderedDoc(afterDoc()));
    const reorderedBefore = decode(reorderedDoc(beforeDoc()));
    expect(serialize(plan(reorderedBefore, reorderedAfter))).toBe(
      serialize(plan(before, after)),
    );
  });

  it("serialises the comprehensive change to the golden JSON snapshot", () => {
    const report = plan(decode(beforeDoc()), decode(afterDoc()));
    expect(report.status).toBe("changed");
    expect(serialize(report)).toMatchInlineSnapshot(`
      "{
        "artefacts": [
          {
            "kind": "modified",
            "path": "contracts.ts"
          },
          {
            "kind": "modified",
            "path": "mcp-kinetic-tools.json"
          },
          {
            "kind": "modified",
            "path": "mcp-read-tools.json"
          },
          {
            "kind": "added",
            "path": "migrations/0001_ontology_diff.sql"
          },
          {
            "kind": "modified",
            "path": "rls.sql"
          },
          {
            "kind": "modified",
            "path": "schema.ts"
          },
          {
            "kind": "modified",
            "path": "verify.ts"
          }
        ],
        "certified_elements": [
          {
            "element_kind": "entity",
            "name": "AuditLog",
            "reason": "removed",
            "status_before": "certified"
          },
          {
            "element_kind": "entity",
            "name": "Customer",
            "reason": "changed",
            "status_before": "certified"
          },
          {
            "element_kind": "property",
            "name": "Customer.name",
            "reason": "changed",
            "status_before": "certified"
          },
          {
            "element_kind": "link",
            "name": "customer_renames",
            "reason": "removed",
            "status_before": "certified"
          },
          {
            "element_kind": "kinetic_action",
            "name": "deploy",
            "reason": "changed",
            "status_before": "certified"
          },
          {
            "element_kind": "kinetic_action",
            "name": "purge",
            "reason": "removed",
            "status_before": "certified"
          }
        ],
        "consequences": [
          {
            "detail": "kinetic action no longer requires human approval",
            "kind": "approval_gate_removed",
            "subject": "deploy"
          },
          {
            "detail": "destructive migration change on table audit_log",
            "kind": "new_destructive_migration",
            "subject": "drop_entity:AuditLog"
          },
          {
            "detail": "destructive migration change on table customer",
            "kind": "new_destructive_migration",
            "subject": "drop_field:Customer.legacy"
          },
          {
            "detail": "destructive migration change on table customer_renames",
            "kind": "new_destructive_migration",
            "subject": "drop_link:customer_renames"
          },
          {
            "detail": "allowed_roles gains: viewer",
            "kind": "widened_access_group",
            "subject": "deploy"
          },
          {
            "detail": "role gains sensitivity groups: restricted",
            "kind": "widened_access_group",
            "subject": "viewer"
          }
        ],
        "kinetic_actions": [
          {
            "kind": "modified",
            "name": "deploy"
          },
          {
            "kind": "removed",
            "name": "purge"
          },
          {
            "kind": "added",
            "name": "sync"
          }
        ],
        "mcp_tools": [
          {
            "kind": "modified",
            "name": "deploy",
            "tool_kind": "kinetic"
          },
          {
            "kind": "removed",
            "name": "purge",
            "tool_kind": "kinetic"
          },
          {
            "kind": "removed",
            "name": "read_audit_log",
            "tool_kind": "read"
          },
          {
            "kind": "modified",
            "name": "read_customer",
            "tool_kind": "read"
          },
          {
            "kind": "added",
            "name": "read_shipment",
            "tool_kind": "read"
          },
          {
            "kind": "added",
            "name": "sync",
            "tool_kind": "kinetic"
          }
        ],
        "rls_policies": [
          {
            "kind": "removed",
            "policy_name": "audit_log_role_read",
            "table": "audit_log"
          },
          {
            "kind": "removed",
            "policy_name": "audit_log_tenant_isolation",
            "table": "audit_log"
          },
          {
            "kind": "added",
            "policy_name": "shipment_role_read",
            "table": "shipment"
          },
          {
            "kind": "added",
            "policy_name": "shipment_tenant_isolation",
            "table": "shipment"
          }
        ],
        "schema_version": "1.0",
        "status": "changed"
      }"
    `);
  });

  it("reports the exact blast radius of the comprehensive change", () => {
    const report = plan(decode(beforeDoc()), decode(afterDoc()));
    expect(report.artefacts.map((a) => [a.path, a.kind])).toEqual([
      ["contracts.ts", "modified"],
      ["mcp-kinetic-tools.json", "modified"],
      ["mcp-read-tools.json", "modified"],
      ["migrations/0001_ontology_diff.sql", "added"],
      ["rls.sql", "modified"],
      ["schema.ts", "modified"],
      ["verify.ts", "modified"],
    ]);
    expect(report.rls_policies.map((p) => [p.policy_name, p.kind])).toEqual([
      ["audit_log_role_read", "removed"],
      ["audit_log_tenant_isolation", "removed"],
      ["shipment_role_read", "added"],
      ["shipment_tenant_isolation", "added"],
    ]);
    expect(report.mcp_tools.map((t) => [t.name, t.tool_kind, t.kind])).toEqual([
      ["deploy", "kinetic", "modified"],
      ["purge", "kinetic", "removed"],
      ["read_audit_log", "read", "removed"],
      ["read_customer", "read", "modified"],
      ["read_shipment", "read", "added"],
      ["sync", "kinetic", "added"],
    ]);
    expect(report.kinetic_actions.map((k) => [k.name, k.kind])).toEqual([
      ["deploy", "modified"],
      ["purge", "removed"],
      ["sync", "added"],
    ]);
    expect(
      report.certified_elements.map((c) => [c.element_kind, c.name, c.reason]),
    ).toEqual([
      ["entity", "AuditLog", "removed"],
      ["entity", "Customer", "changed"],
      ["property", "Customer.name", "changed"],
      ["link", "customer_renames", "removed"],
      ["kinetic_action", "deploy", "changed"],
      ["kinetic_action", "purge", "removed"],
    ]);
    expect(report.consequences.map((c) => [c.kind, c.subject])).toEqual([
      ["approval_gate_removed", "deploy"],
      ["new_destructive_migration", "drop_entity:AuditLog"],
      ["new_destructive_migration", "drop_field:Customer.legacy"],
      ["new_destructive_migration", "drop_link:customer_renames"],
      ["widened_access_group", "deploy"],
      ["widened_access_group", "viewer"],
    ]);
    expect(
      report.certified_elements.every((c) => c.status_before === "certified"),
    ).toBe(true);
  });

  it("reports certified properties independently of the parent entity's certification, including on removed entities", () => {
    const before = decode({
      schema_version: "1.0",
      access: { roles: { operator: ["general"] } },
      links: [],
      kinetic_actions: [],
      entities: [
        {
          name: "Widget",
          bounded_context: "intake",
          sensitivity_group: "general",
          certification_status: "draft",
          identity_keys: ["email"],
          properties: {
            email: { type: "uuid", certification_status: "certified" },
            gone: { type: "string", certification_status: "certified" },
          },
        },
        {
          name: "Ghost",
          bounded_context: "intake",
          sensitivity_group: "general",
          certification_status: "certified",
          identity_keys: ["id"],
          properties: {
            id: { type: "uuid", certification_status: "certified" },
          },
        },
      ],
    });
    const after = decode({
      schema_version: "1.0",
      access: { roles: { operator: ["general"] } },
      links: [],
      kinetic_actions: [],
      entities: [
        {
          name: "Widget",
          bounded_context: "intake",
          sensitivity_group: "general",
          certification_status: "draft",
          identity_keys: ["email"],
          properties: {
            email: { type: "uuid", certification_status: "certified" },
          },
        },
      ],
    });
    const report = plan(before, after);
    expect(
      report.certified_elements.map((c) => [c.element_kind, c.name, c.reason]),
    ).toEqual([
      ["entity", "Ghost", "removed"],
      ["property", "Ghost.id", "removed"],
      ["property", "Widget.gone", "removed"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// planOntologyChange refusals
// ---------------------------------------------------------------------------

describe("planOntologyChange refusals", () => {
  it("refuses null, undefined, primitive, and array options", () => {
    const doc = decode(beforeDoc());
    for (const options of [null, undefined, "nope", 42, []]) {
      expect(refused(planOntologyChange(doc, doc, options as never))).toBe(
        "HOSTILE_INPUT",
      );
    }
  });

  it("refuses options carrying prototype-polluting keys", () => {
    const doc = decode(beforeDoc());
    const polluting = JSON.parse('{"constructor": 1}') as Record<
      string,
      unknown
    >;
    Object.defineProperty(polluting, "isProxy", { value: types.isProxy });
    expect(refused(planOntologyChange(doc, doc, polluting as never))).toBe(
      "PROTOTYPE_POLLUTION",
    );
  });

  it("refuses a throwing isProxy getter, an accessor, and a non-function isProxy", () => {
    const doc = decode(beforeDoc());
    const throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, "isProxy", {
      get() {
        throw new Error("boom");
      },
    });
    expect(refused(planOntologyChange(doc, doc, throwing as never))).toBe(
      "HOSTILE_INPUT",
    );
    const accessor: Record<string, unknown> = {};
    Object.defineProperty(accessor, "isProxy", {
      get: () => types.isProxy,
      set: () => undefined,
    });
    expect(refused(planOntologyChange(doc, doc, accessor as never))).toBe(
      "HOSTILE_INPUT",
    );
    expect(
      refused(planOntologyChange(doc, doc, { isProxy: "nope" } as never)),
    ).toBe("HOSTILE_INPUT");
  });

  it("refuses a throwing now getter and a non-function now", () => {
    const doc = decode(beforeDoc());
    const throwing: Record<string, unknown> = { isProxy: types.isProxy };
    Object.defineProperty(throwing, "now", {
      get() {
        throw new Error("boom");
      },
    });
    expect(refused(planOntologyChange(doc, doc, throwing as never))).toBe(
      "HOSTILE_INPUT",
    );
    expect(
      refused(
        planOntologyChange(doc, doc, {
          isProxy: types.isProxy,
          now: 7,
        } as never),
      ),
    ).toBe("HOSTILE_INPUT");
  });

  it("refuses null, undefined, unvalidated, Proxy, and malformed before/after documents", () => {
    const doc = decode(beforeDoc());
    for (const bad of [
      null,
      undefined,
      { schema_version: "1.0" },
      new Proxy({}, {}),
    ]) {
      expect(refused(planOntologyChange(bad as never, doc, PLAN_OPTIONS))).toBe(
        "HOSTILE_INPUT",
      );
      expect(refused(planOntologyChange(doc, bad as never, PLAN_OPTIONS))).toBe(
        "HOSTILE_INPUT",
      );
    }
    const malformed = markValidated({ schema_version: "1.0" } as never);
    const malformedResult = planOntologyChange(malformed, doc, PLAN_OPTIONS);
    expect(malformedResult.success).toBe(false);
    if (!malformedResult.success) {
      expect([
        "MALFORMED_ONTOLOGY",
        "HOSTILE_INPUT",
        "BOUNDS_EXCEEDED",
      ]).toContain(malformedResult.error.code);
    }
  });

  it("propagates the migration diff's UNSUPPORTED_TYPE refusal for a field type change", () => {
    const base = {
      schema_version: "1.0",
      access: { roles: { operator: ["general"] } },
      links: [],
      kinetic_actions: [],
    };
    const before = decode({
      ...base,
      entities: [
        {
          name: "Customer",
          bounded_context: "intake",
          sensitivity_group: "general",
          identity_keys: ["email"],
          properties: { email: { type: "uuid" } },
        },
      ],
    });
    const after = decode({
      ...base,
      entities: [
        {
          name: "Customer",
          bounded_context: "intake",
          sensitivity_group: "general",
          identity_keys: ["email"],
          properties: { email: { type: "string" } },
        },
      ],
    });
    const result = planOntologyChange(before, after, PLAN_OPTIONS);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("UNSUPPORTED_TYPE");
    }
  });

  it("refuses with BOUNDS_EXCEEDED when the injected clock exhausts the budget", () => {
    const doc = decode(beforeDoc());
    let calls = 0;
    const result = planOntologyChange(doc, doc, {
      isProxy: types.isProxy,
      now: () => {
        calls += 1;
        return calls * 10_000;
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("BOUNDS_EXCEEDED");
    }
  });

  it("refuses with HOSTILE_INPUT when the injected clock throws", () => {
    const doc = decode(beforeDoc());
    const result = planOntologyChange(doc, doc, {
      isProxy: types.isProxy,
      now: () => {
        throw new Error("clock boom");
      },
    });
    expect(refused(result)).toBe("HOSTILE_INPUT");
  });
});

// ---------------------------------------------------------------------------
// serializeOntologyChangePlan refusals
// ---------------------------------------------------------------------------

function validPlan(): OntologyChangePlanReport {
  const doc = decode(beforeDoc());
  return plan(doc, doc);
}

describe("serializeOntologyChangePlan refusals", () => {
  it("refuses invalid options: null, undefined, array, non-object, throwing getter, missing isProxy", () => {
    const report = validPlan();
    for (const options of [null, undefined, [], 42, "nope"]) {
      expect(
        refused(serializeOntologyChangePlan(report, options as never)),
      ).toBe("HOSTILE_INPUT");
    }
    const throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, "isProxy", {
      get() {
        throw new Error("boom");
      },
    });
    expect(
      refused(serializeOntologyChangePlan(report, throwing as never)),
    ).toBe("HOSTILE_INPUT");
    expect(refused(serializeOntologyChangePlan(report, {} as never))).toBe(
      "HOSTILE_INPUT",
    );
    expect(
      refused(serializeOntologyChangePlan(report, { isProxy: 1 } as never)),
    ).toBe("HOSTILE_INPUT");
  });

  it("refuses null, array, Proxy, and non-plain-prototype plans", () => {
    for (const bad of [null, [], new Proxy({}, {}), Object.create(null)]) {
      const result = serializeOntologyChangePlan(
        bad as never,
        SERIALIZE_OPTIONS,
      );
      expect(result.success).toBe(false);
    }
  });

  it("refuses a plan missing a required field", () => {
    const report = validPlan() as unknown as Record<string, unknown>;
    delete report.status;
    expect(
      refused(serializeOntologyChangePlan(report as never, SERIALIZE_OPTIONS)),
    ).toBe("MALFORMED_ONTOLOGY");
  });

  it("refuses a throwing getter and a prototype-polluting key on the plan", () => {
    const throwing = validPlan() as unknown as Record<string, unknown>;
    Object.defineProperty(throwing, "status", {
      get() {
        throw new Error("boom");
      },
    });
    expect(
      refused(
        serializeOntologyChangePlan(throwing as never, SERIALIZE_OPTIONS),
      ),
    ).toBe("HOSTILE_INPUT");

    const withPollution = JSON.parse(
      '{"schema_version":"1.0","status":"unchanged","artefacts":[],"rls_policies":[],"mcp_tools":[],"kinetic_actions":[],"certified_elements":[],"consequences":[],"constructor":1}',
    ) as unknown as OntologyChangePlanReport;
    expect(
      refused(serializeOntologyChangePlan(withPollution, SERIALIZE_OPTIONS)),
    ).toBe("PROTOTYPE_POLLUTION");
  });

  it("refuses non-serialisable leaves: function, symbol, NaN, and Infinity", () => {
    const base = validPlan();
    for (const leaf of [
      () => "fn",
      Symbol("sym"),
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const report = {
        ...base,
        consequences: [
          { kind: "widened_access_group", subject: "x", detail: leaf },
        ],
      } as unknown as OntologyChangePlanReport;
      expect(
        refused(serializeOntologyChangePlan(report, SERIALIZE_OPTIONS)),
      ).toBe("HOSTILE_INPUT");
    }
  });

  it("refuses a plan exceeding MAX_SERIALIZE_NODES", () => {
    const report = {
      ...validPlan(),
      artefacts: Array.from({ length: MAX_SERIALIZE_NODES + 10 }, (_, i) => ({
        path: `p${i}`,
        kind: "added",
      })),
    } as unknown as OntologyChangePlanReport;
    expect(
      refused(serializeOntologyChangePlan(report, SERIALIZE_OPTIONS)),
    ).toBe("BOUNDS_EXCEEDED");
  });

  it("refuses an accessor array element without invoking its getter", () => {
    const base = validPlan();
    let invoked = false;
    const arr = [
      { kind: "widened_access_group", subject: "x", detail: "d" },
    ] as unknown[];
    Object.defineProperty(arr, 0, {
      get() {
        invoked = true;
        throw new Error("getter boom");
      },
    });
    const report = {
      ...base,
      consequences: arr,
    } as unknown as OntologyChangePlanReport;
    expect(
      refused(serializeOntologyChangePlan(report, SERIALIZE_OPTIONS)),
    ).toBe("HOSTILE_INPUT");
    expect(invoked).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Regression: own-property lookups for hostile Object.prototype keys
// ---------------------------------------------------------------------------

describe("OntologyChangePlan own-property lookups", () => {
  it("emits a destructive allowance when a field named toString is removed", () => {
    const before = beforeDoc();
    const afterEntity = (before.entities as Record<string, unknown>[]).find(
      (e) => e.name === "Customer",
    ) as Record<string, unknown>;
    const props = {
      ...(afterEntity.properties as Record<string, unknown>),
    } as Record<string, unknown>;
    delete props.legacy;
    props["toString"] = { type: "string", certification_status: "certified" };
    afterEntity.properties = props;
    const after = JSON.parse(JSON.stringify(before)) as Record<string, unknown>;
    const afterEntities = after.entities as Record<string, unknown>[];
    const afterCustomer = afterEntities.find(
      (e) => e.name === "Customer",
    ) as Record<string, unknown>;
    const afterProps = {
      ...(afterCustomer.properties as Record<string, unknown>),
    } as Record<string, unknown>;
    Reflect.deleteProperty(afterProps, "toString");
    afterCustomer.properties = afterProps;

    const report = plan(decode(before), decode(after));
    // The removed certified field must be reported (own-property lookup),
    // not silently treated as still present via Object.prototype.toString.
    expect(
      report.certified_elements.some(
        (e) =>
          e.element_kind === "property" &&
          e.name === "Customer.toString" &&
          e.reason === "removed",
      ),
    ).toBe(true);
    // And the destructive migration must be reported, not refused.
    expect(
      report.consequences.some((c) => c.kind === "new_destructive_migration"),
    ).toBe(true);
  });

  it("does not throw when a role named toString is newly added", () => {
    const before = beforeDoc();
    const after = JSON.parse(JSON.stringify(before)) as Record<string, unknown>;
    (
      (after.access as { roles: Record<string, unknown> }).roles as Record<
        string,
        unknown
      >
    )["toString"] = ["general"];

    const report = plan(decode(before), decode(after));
    expect(
      report.consequences.some(
        (c) =>
          c.kind === "widened_access_group" &&
          c.subject === "toString" &&
          c.detail.includes("new role"),
      ),
    ).toBe(true);
  });
});
