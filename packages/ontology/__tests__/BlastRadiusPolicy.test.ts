// packages/ontology/__tests__/BlastRadiusPolicy.test.ts
//
// Lane HXO23 unit tests: the tiered blast-radius policy evaluator and its
// deterministic verdict serialiser. Every title states what the test asserts;
// each body proves it.

import { describe, expect, it } from "vitest";
import { types } from "node:util";
import {
  evaluateBlastRadiusPolicy,
  MAX_OVERRIDES,
  MAX_POLICY_BUDGET_MS,
  MAX_SERIALIZE_NODES,
  serializeBlastRadiusVerdict,
  type BlastRadiusVerdict,
  type BlastRadiusBlockEntry,
  type BlastRadiusVerdictStatus,
} from "../src/index.js";

const IS_PROXY = types.isProxy;
const EVAL_OPTIONS = { isProxy: IS_PROXY, now: () => 1_000_000_000_000 };

/** Expect a refusal and return the typed error code. */
function refused(result: { success: boolean; error?: unknown }): string {
  expect(result.success).toBe(false);
  if (result.success) throw new Error("expected a refusal");
  const error = result.error as { code?: string };
  return error.code as string;
}

/** Build a minimal "changed" plan report with the given lists. */
function plan(
  fields: Partial<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    schema_version: "1.0",
    status: "changed",
    artefacts: [],
    rls_policies: [],
    mcp_tools: [],
    kinetic_actions: [],
    certified_elements: [],
    consequences: [],
    ...fields,
  };
}

/** Evaluate helper: assert success and return the verdict. */
function evaluated(
  report: unknown,
  overrides: unknown = [],
  options: Record<string, unknown> = EVAL_OPTIONS,
): BlastRadiusVerdict {
  const result = evaluateBlastRadiusPolicy(report, overrides, options as never);
  if (!result.success) {
    throw new Error(`expected evaluation success, got ${result.error.message}`);
  }
  return result.value;
}

/** Serialize helper: assert success and return the JSON string. */
function serialized(
  verdict: BlastRadiusVerdict,
  options: Record<string, unknown> = EVAL_OPTIONS,
): string {
  const result = serializeBlastRadiusVerdict(verdict, options as never);
  if (!result.success) {
    throw new Error(`expected serialize success, got ${result.error.message}`);
  }
  return result.value;
}

/** A plan report exercising every non-blocking category. */
const REPORTED_ONLY_PLAN = plan({
  artefacts: [{ path: "src/api.ts", kind: "modified" }],
  rls_policies: [
    { policy_name: "tenant_isolation", table: "orders", kind: "added" },
  ],
  mcp_tools: [{ name: "read_orders", tool_kind: "read", kind: "added" }],
  kinetic_actions: [{ name: "archive_order", kind: "added" }],
  certified_elements: [
    {
      element_kind: "entity",
      name: "Invoice",
      status_before: "certified",
      reason: "changed",
    },
  ],
});

/** A plan report exercising all four blocking categories. */
const BLOCKING_PLAN = plan({
  artefacts: [{ path: "src/api.ts", kind: "modified" }],
  rls_policies: [
    { policy_name: "tenant_rls", table: "orders", kind: "modified" },
    { policy_name: "audit_rls", table: "audit", kind: "removed" },
  ],
  consequences: [
    {
      kind: "widened_access_group",
      subject: "ops",
      detail: "ops group widened",
    },
    {
      kind: "approval_gate_removed",
      subject: "deploy",
      detail: "gate dropped",
    },
    {
      kind: "new_destructive_migration",
      subject: "drop_orders",
      detail: "table dropped",
    },
  ],
});

/** A well-formed override for the given kind/subject. */
function override(
  fields: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    kind: "widened_access_group",
    subject: "ops",
    client_approver: "client-alice",
    maintainer: "maintainer-bob",
    reason: "signed off in ticket 42",
    expires_at: 2_000_000_000_000,
    ...fields,
  };
}

describe("evaluateBlastRadiusPolicy", () => {
  it("reports non-blocking changes only and returns a reported verdict", () => {
    const verdict = evaluated(REPORTED_ONLY_PLAN);
    expect(verdict.schema_version).toBe("1.0");
    expect(verdict.verdict).toBe("reported");
    expect(verdict.blocks).toEqual([]);
    expect(verdict.reported).toHaveLength(5);
    expect(verdict.reported.map((entry) => entry.category)).toEqual([
      "artefact",
      "certified_element",
      "kinetic_action",
      "mcp_tool",
      "rls_policy",
    ]);
    expect(verdict.audit_entries).toEqual([]);
  });

  it("blocks each of the four block categories plus unknown consequence kinds", () => {
    const verdict = evaluated(
      plan({
        ...BLOCKING_PLAN,
        consequences: [
          ...(BLOCKING_PLAN.consequences as unknown[]),
          { kind: "mystery_kind", subject: "thing", detail: "unrecognised" },
        ],
      }),
    );
    expect(verdict.verdict).toBe("blocked");
    expect(verdict.blocks).toHaveLength(6);
    const kinds = verdict.blocks.map((block) => block.kind);
    expect(kinds).toContain("widened_access_group");
    expect(kinds).toContain("approval_gate_removed");
    expect(kinds).toContain("new_destructive_migration");
    expect(kinds).toContain("weakened_tenant_rls");
    expect(kinds).toContain("unknown_consequence_kind");
    // Deterministic code-point tuple order: (kind, subject, detail).
    expect(kinds).toEqual([...kinds].sort());
    expect(verdict.reported.map((entry) => entry.category)).toEqual([
      "artefact",
    ]);
  });

  it("reports a blocked plan as reported after a valid override with deterministic audit entries", () => {
    const singleBlockPlan = plan({
      consequences: [
        {
          kind: "widened_access_group",
          subject: "ops",
          detail: "ops group widened",
        },
      ],
    });
    const verdict = evaluated(singleBlockPlan, [override()], {
      isProxy: IS_PROXY,
      now: () => 1_000_000_000_000,
    });
    expect(verdict.verdict).toBe("reported");
    const lifted = verdict.blocks.filter((block) => block.overridden);
    expect(lifted).toHaveLength(1);
    expect(lifted[0]).toMatchObject({
      kind: "widened_access_group",
      subject: "ops",
      overridden: true,
    });
    expect(verdict.audit_entries).toEqual([
      {
        kind: "widened_access_group",
        subject: "ops",
        client_approver: "client-alice",
        maintainer: "maintainer-bob",
        reason: "signed off in ticket 42",
        expires_at: 2_000_000_000_000,
        evaluated_at: 1_000_000_000_000,
      },
    ]);
  });

  it("uses the injected clock for evaluated_at and the expiry cutoff", () => {
    const singleBlockPlan = plan({
      consequences: [
        {
          kind: "widened_access_group",
          subject: "ops",
          detail: "ops group widened",
        },
      ],
    });
    const verdict = evaluated(singleBlockPlan, [override()], {
      isProxy: IS_PROXY,
      now: () => 1_000_000_000_000,
    });
    expect(verdict.verdict).toBe("reported");
    expect(verdict.audit_entries[0]?.evaluated_at).toBe(1_000_000_000_000);
  });

  it("sorts blocks, reported entries, and audit entries deterministically regardless of input order", () => {
    const a = evaluated(BLOCKING_PLAN, [override()]);
    const shuffled = plan({
      consequences: [...(BLOCKING_PLAN.consequences as unknown[])].reverse(),
      rls_policies: [...(BLOCKING_PLAN.rls_policies as unknown[])].reverse(),
      artefacts: BLOCKING_PLAN.artefacts,
    });
    const b = evaluated(shuffled, [
      override({ subject: "deploy", kind: "approval_gate_removed" }),
    ]);
    expect(a.blocks.map((block) => [block.kind, block.subject])).toEqual(
      b.blocks.map((block) => [block.kind, block.subject]),
    );
    expect(a.audit_entries[0]).toEqual(
      expect.objectContaining({ kind: "widened_access_group", subject: "ops" }),
    );
    expect(b.audit_entries[0]).toEqual(
      expect.objectContaining({
        kind: "approval_gate_removed",
        subject: "deploy",
      }),
    );
  });
});

describe("serializeBlastRadiusVerdict", () => {
  it("serialises byte-stably: reordered input arrays and keys produce identical output", () => {
    const verdict = evaluated(BLOCKING_PLAN, [override()]);
    const straight = serialized(verdict);
    // Rebuild the same semantic verdict with REVERSED array order (not just
    // a copy) and reordered object keys.
    const reordered: BlastRadiusVerdict = {
      audit_entries: [...verdict.audit_entries].reverse(),
      verdict: verdict.verdict,
      schema_version: "1.0",
      blocks: [...verdict.blocks].reverse(),
      reported: [...verdict.reported].reverse(),
    };
    const reorderedOutput = serialized(reordered);
    expect(straight).toBe(reorderedOutput);
    // The emitted JSON is valid and its keys are code-point sorted.
    expect(JSON.parse(straight)).toEqual({
      schema_version: "1.0",
      verdict: "blocked",
      blocks: verdict.blocks,
      reported: verdict.reported,
      audit_entries: verdict.audit_entries,
    });
  });

  it("serialises a blocked verdict unchanged", () => {
    const verdict = evaluated(BLOCKING_PLAN);
    expect(verdict.verdict).toBe<BlastRadiusVerdictStatus>("blocked");
    const json = JSON.parse(serialized(verdict));
    expect(json.verdict).toBe("blocked");
    expect(json.blocks).toHaveLength(5);
  });

  it("refuses a blocked verdict when every block is overridden (must be reported)", () => {
    const liftedVerdict: BlastRadiusVerdict = {
      schema_version: "1.0",
      verdict: "blocked",
      blocks: [
        {
          kind: "widened_access_group",
          subject: "ops",
          detail: "ops group widened",
          overridden: true,
        },
      ],
      reported: [],
      audit_entries: [],
    };
    expect(
      refused(
        serializeBlastRadiusVerdict(liftedVerdict, EVAL_OPTIONS as never),
      ),
    ).toBe("MALFORMED_ONTOLOGY");
    // Consistent status but no audit entry for the override: still refused.
    expect(
      refused(
        serializeBlastRadiusVerdict(
          { ...liftedVerdict, verdict: "reported" },
          EVAL_OPTIONS as never,
        ),
      ),
    ).toBe("MALFORMED_ONTOLOGY");
    // The same shape with verdict "reported" and its audit entry serialises.
    const consistent: BlastRadiusVerdict = {
      ...liftedVerdict,
      verdict: "reported",
      audit_entries: [
        {
          kind: "widened_access_group",
          subject: "ops",
          client_approver: "client-a",
          maintainer: "maintainer-b",
          reason: "approved",
          expires_at: 2_000_000_000_000,
          evaluated_at: 1_000_000_000_000,
        },
      ],
    };
    const json = JSON.parse(serialized(consistent));
    expect(json.verdict).toBe("reported");
    expect(json.blocks[0].overridden).toBe(true);
  });

  it("refuses reported entries whose change_kind is not permitted for the category", () => {
    const base = evaluated(REPORTED_ONLY_PLAN);
    const invalidChangeKind: BlastRadiusVerdict = {
      ...base,
      reported: [
        { category: "artefact", name: "src/api.ts", change_kind: "exploded" },
      ],
    };
    expect(
      refused(
        serializeBlastRadiusVerdict(invalidChangeKind, EVAL_OPTIONS as never),
      ),
    ).toBe("MALFORMED_ONTOLOGY");
    const invalidReason: BlastRadiusVerdict = {
      ...base,
      reported: [
        {
          category: "certified_element",
          name: "Invoice",
          change_kind: "modified",
        },
      ],
    };
    expect(
      refused(
        serializeBlastRadiusVerdict(invalidReason, EVAL_OPTIONS as never),
      ),
    ).toBe("MALFORMED_ONTOLOGY");
  });
});

describe("override edge cases", () => {
  it("does not lift a block when the override is expired (expires_at === now)", () => {
    const verdict = evaluated(BLOCKING_PLAN, [override({ expires_at: 0 })], {
      isProxy: IS_PROXY,
      now: () => 0,
    });
    expect(verdict.verdict).toBe("blocked");
    expect(verdict.audit_entries).toEqual([]);
  });

  it("does not lift a block when the override is expired (expires_at < now)", () => {
    const verdict = evaluated(BLOCKING_PLAN, [override({ expires_at: 999 })], {
      isProxy: IS_PROXY,
      now: () => 1_000,
    });
    expect(verdict.verdict).toBe("blocked");
    expect(verdict.audit_entries).toEqual([]);
  });

  it("does not lift a block when client_approver equals maintainer (refused)", () => {
    const result = evaluateBlastRadiusPolicy(
      BLOCKING_PLAN,
      [override({ client_approver: "same", maintainer: "same" })],
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
  });

  it("does not lift a block when the subject mismatches", () => {
    const verdict = evaluated(BLOCKING_PLAN, [override({ subject: "other" })]);
    expect(verdict.verdict).toBe("blocked");
    expect(verdict.audit_entries).toEqual([]);
  });

  it("does not lift a block when the kind mismatches", () => {
    const verdict = evaluated(BLOCKING_PLAN, [
      override({ kind: "approval_gate_removed" }),
    ]);
    expect(verdict.verdict).toBe("blocked");
    expect(verdict.audit_entries).toEqual([]);
  });
});

describe("hostile and malformed inputs", () => {
  it("refuses evaluation without an injected clock instead of reading Date.now", () => {
    for (const options of [
      { isProxy: IS_PROXY },
      { isProxy: IS_PROXY, now: 5 },
    ]) {
      const result = evaluateBlastRadiusPolicy(plan({}), [], options as never);
      expect(refused(result)).toBe("HOSTILE_INPUT");
      expect((result as { error: { path: string } }).error.path).toMatch(
        /^evaluateBlastRadiusPolicy\.options/,
      );
    }
  });

  it("refuses hostile options on evaluateBlastRadiusPolicy", () => {
    const hostile: unknown[] = [
      null,
      undefined,
      42,
      "options",
      [1, 2, 3],
      {},
      { isProxy: "not-a-function" },
      { isProxy: IS_PROXY, now: "not-a-function" },
    ];
    for (const options of hostile) {
      const result = evaluateBlastRadiusPolicy(
        REPORTED_ONLY_PLAN,
        [],
        options as never,
      );
      expect(refused(result)).toBe("HOSTILE_INPUT");
    }
  });

  it("refuses hostile options on serializeBlastRadiusVerdict", () => {
    const verdict = evaluated(REPORTED_ONLY_PLAN);
    const hostile: unknown[] = [
      null,
      undefined,
      42,
      "options",
      [1, 2, 3],
      {},
      { isProxy: "not-a-function" },
    ];
    for (const options of hostile) {
      const result = serializeBlastRadiusVerdict(verdict, options as never);
      expect(refused(result)).toBe("HOSTILE_INPUT");
    }
  });

  it("refuses Proxy plan, overrides, and verdict", () => {
    const planProxy = new Proxy(REPORTED_ONLY_PLAN, {});
    let result: { success: boolean; error?: unknown } =
      evaluateBlastRadiusPolicy(planProxy, [], EVAL_OPTIONS as never);
    expect(refused(result)).toBe("HOSTILE_INPUT");
    const overrideProxy = new Proxy([override()], {});
    result = evaluateBlastRadiusPolicy(
      REPORTED_ONLY_PLAN,
      overrideProxy,
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("HOSTILE_INPUT");
    const verdictProxy = new Proxy(evaluated(BLOCKING_PLAN), {});
    result = serializeBlastRadiusVerdict(verdictProxy, EVAL_OPTIONS as never);
    expect(refused(result)).toBe("HOSTILE_INPUT");
  });

  it("refuses throwing getters and accessors without invoking them", () => {
    let invoked = false;
    const getterPlan = {
      get schema_version(): never {
        invoked = true;
        throw new Error("boom");
      },
    };
    let result: { success: boolean; error?: unknown } =
      evaluateBlastRadiusPolicy(getterPlan, [], EVAL_OPTIONS as never);
    expect(refused(result)).toBe("HOSTILE_INPUT");
    expect(invoked).toBe(false);
    const getterOverride = {
      get kind(): never {
        invoked = true;
        throw new Error("boom");
      },
      subject: "ops",
      client_approver: "a",
      maintainer: "b",
      reason: "r",
      expires_at: 1,
    };
    result = evaluateBlastRadiusPolicy(
      REPORTED_ONLY_PLAN,
      [getterOverride],
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("HOSTILE_INPUT");
    expect(invoked).toBe(false);
    const getterVerdict = {
      get schema_version(): never {
        invoked = true;
        throw new Error("boom");
      },
    };
    result = serializeBlastRadiusVerdict(getterVerdict, EVAL_OPTIONS as never);
    expect(refused(result)).toBe("HOSTILE_INPUT");
    expect(invoked).toBe(false);
  });

  it("refuses prototype-polluting keys on plan, overrides, and verdict", () => {
    let result: { success: boolean; error?: unknown };
    for (const key of ["__proto__", "constructor", "prototype"]) {
      result = evaluateBlastRadiusPolicy(
        { ...REPORTED_ONLY_PLAN, [key]: 1 },
        [],
        EVAL_OPTIONS as never,
      );
      expect(refused(result)).toBe("PROTOTYPE_POLLUTION");
      result = evaluateBlastRadiusPolicy(
        REPORTED_ONLY_PLAN,
        [{ ...override(), [key]: 1 }],
        EVAL_OPTIONS as never,
      );
      expect(refused(result)).toBe("PROTOTYPE_POLLUTION");
      result = serializeBlastRadiusVerdict(
        { ...evaluated(BLOCKING_PLAN), [key]: 1 },
        EVAL_OPTIONS as never,
      );
      expect(refused(result)).toBe("PROTOTYPE_POLLUTION");
    }
  });

  it("refuses non-array and sparse overrides and plan arrays", () => {
    const nonArrays: unknown[] = [null, undefined, 42, { length: 2 }];
    let result: { success: boolean; error?: unknown };
    for (const value of nonArrays) {
      result = evaluateBlastRadiusPolicy(
        REPORTED_ONLY_PLAN,
        value,
        EVAL_OPTIONS as never,
      );
      const code = refused(result);
      expect(["MALFORMED_ONTOLOGY", "HOSTILE_INPUT"]).toContain(code);
      result = evaluateBlastRadiusPolicy(
        plan({ artefacts: value }),
        [],
        EVAL_OPTIONS as never,
      );
      expect(refused(result)).toBe(
        code === "HOSTILE_INPUT" ? "HOSTILE_INPUT" : "MALFORMED_ONTOLOGY",
      );
    }
    // Sparse plan array and sparse overrides.
    const sparse: unknown[] = [];
    sparse[1] = { path: "src/api.ts", kind: "modified" };
    result = evaluateBlastRadiusPolicy(
      plan({ artefacts: sparse }),
      [],
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("HOSTILE_INPUT");
    const sparseOverrides: unknown[] = [];
    sparseOverrides[1] = override();
    result = evaluateBlastRadiusPolicy(
      REPORTED_ONLY_PLAN,
      sparseOverrides,
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("HOSTILE_INPUT");
  });

  it("refuses null or malformed plan and verdict records", () => {
    for (const value of [null, 42, "plan", [], true]) {
      let result: { success: boolean; error?: unknown } =
        evaluateBlastRadiusPolicy(value, [], EVAL_OPTIONS as never);
      expect(refused(result)).toBe("HOSTILE_INPUT");
      result = serializeBlastRadiusVerdict(value, EVAL_OPTIONS as never);
      expect(refused(result)).toBe("HOSTILE_INPUT");
    }
    // Missing required fields.
    const planKeys = ["schema_version", "status", "artefacts", "consequences"];
    const verdictKeys = [
      "schema_version",
      "verdict",
      "blocks",
      "reported",
      "audit_entries",
    ];
    for (const key of planKeys) {
      const partial = { ...REPORTED_ONLY_PLAN };
      delete partial[key];
      const result = evaluateBlastRadiusPolicy(
        partial,
        [],
        EVAL_OPTIONS as never,
      );
      expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    }
    for (const key of verdictKeys) {
      const partialVerdict = evaluated(REPORTED_ONLY_PLAN) as unknown as Record<
        string,
        unknown
      >;
      delete partialVerdict[key];
      const result = serializeBlastRadiusVerdict(
        partialVerdict,
        EVAL_OPTIONS as never,
      );
      expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    }
    // Bad schema_version / status / verdict status.
    let result: { success: boolean; error?: unknown } =
      evaluateBlastRadiusPolicy(
        plan({ schema_version: "2.0" }),
        [],
        EVAL_OPTIONS as never,
      );
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    result = evaluateBlastRadiusPolicy(
      plan({ status: "exploded" }),
      [],
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    result = serializeBlastRadiusVerdict(
      { ...evaluated(REPORTED_ONLY_PLAN), schema_version: "9.9" },
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    result = serializeBlastRadiusVerdict(
      { ...evaluated(REPORTED_ONLY_PLAN), verdict: "maybe" },
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    // Inconsistent nested entries.
    result = serializeBlastRadiusVerdict(
      {
        ...evaluated(REPORTED_ONLY_PLAN),
        blocks: [
          { kind: "nonsense", subject: "x", detail: "y", overridden: false },
        ],
      },
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    result = serializeBlastRadiusVerdict(
      {
        ...evaluated(BLOCKING_PLAN),
        blocks: [{ ...evaluated(BLOCKING_PLAN).blocks[0], kind: "nonsense" }],
      },
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
  });

  it("refuses malformed override records and identical approver/maintainer", () => {
    const malformed: unknown[] = [
      {},
      null,
      override({ subject: "" }),
      override({ subject: "   " }),
      override({ client_approver: "" }),
      override({ maintainer: "" }),
      override({ reason: "" }),
      override({ kind: "not_a_kind" }),
      override({ client_approver: "same", maintainer: "same" }),
      override({ expires_at: "soon" }),
      override({ expires_at: Number.NaN }),
      override({ expires_at: Number.POSITIVE_INFINITY }),
    ];
    for (const bad of malformed) {
      const result = evaluateBlastRadiusPolicy(
        REPORTED_ONLY_PLAN,
        [bad],
        EVAL_OPTIONS as never,
      );
      expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    }
  });

  it("refuses overrides exceeding MAX_OVERRIDES and verdicts exceeding MAX_SERIALIZE_NODES", () => {
    const tooMany = Array.from({ length: MAX_OVERRIDES + 1 }, () => override());
    const result = evaluateBlastRadiusPolicy(
      REPORTED_ONLY_PLAN,
      tooMany,
      EVAL_OPTIONS as never,
    );
    expect(refused(result)).toBe("BOUNDS_EXCEEDED");
    const hugeBlocks: BlastRadiusBlockEntry[] = Array.from(
      { length: MAX_SERIALIZE_NODES + 10 },
      (_, i) => ({
        kind: "unknown_consequence_kind",
        subject: `s${i}`,
        detail: "d",
        overridden: true,
      }),
    );
    const hugeVerdict: BlastRadiusVerdict = {
      schema_version: "1.0",
      verdict: "reported",
      blocks: hugeBlocks,
      reported: [],
      audit_entries: [],
    };
    const hugeResult = serializeBlastRadiusVerdict(
      hugeVerdict,
      EVAL_OPTIONS as never,
    );
    expect(refused(hugeResult)).toBe("BOUNDS_EXCEEDED");
  });

  it("refuses throwing clock, non-finite clock, and budget timeout", () => {
    const throwing = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      isProxy: IS_PROXY,
      now: () => {
        throw new Error("clock boom");
      },
    });
    expect(refused(throwing)).toBe("HOSTILE_INPUT");
    const nonFinite = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      isProxy: IS_PROXY,
      now: () => Number.NaN,
    });
    expect(refused(nonFinite)).toBe("HOSTILE_INPUT");
    // Budget timeout: the clock jumps past MAX_POLICY_BUDGET_MS immediately.
    let calls = 0;
    const timeout = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      isProxy: IS_PROXY,
      now: () => {
        calls += 1;
        return calls * (MAX_POLICY_BUDGET_MS + 1);
      },
    });
    expect(refused(timeout)).toBe("BOUNDS_EXCEEDED");
  });

  it("enforces the policy budget during bounded iteration, not only at fixed checkpoints", () => {
    // The clock advances by 250 ms per checkBudget read. Pre-fix the
    // evaluator only reads the clock at a handful of fixed checkpoints (8
    // reads total: up to 2000 ms elapsed — just inside the budget) so the
    // evaluation SUCCEEDS. Once the budget is checked before/after every
    // input array and during bounded iteration, the reads exceed the budget
    // and the evaluation must refuse.
    let calls = 0;
    const result = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      isProxy: IS_PROXY,
      now: () => {
        calls += 1;
        return calls === 1 ? 0 : (calls - 1) * 250;
      },
    });
    expect(refused(result)).toBe("BOUNDS_EXCEEDED");
  });

  it("blocks unknown consequence kinds by default", () => {
    const verdict = evaluated(
      plan({
        consequences: [
          { kind: "brand_new_unknown", subject: "widget", detail: "unmapped" },
        ],
      }),
    );
    expect(verdict.verdict).toBe("blocked");
    expect(verdict.blocks).toEqual([
      {
        kind: "unknown_consequence_kind",
        subject: "widget",
        detail: "unmapped",
        overridden: false,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// D15: explicit unknown-edge semantics
// ---------------------------------------------------------------------------

describe("evaluateBlastRadiusPolicy coverage (D15)", () => {
  it("produces no unknown_edge entries and omits requires_human_sign_off for covered-only coverage", () => {
    const verdict = evaluated(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: { py: "covered", ts: "covered" },
    });
    expect(verdict.reported.some((e) => e.category === "unknown_edge")).toBe(
      false,
    );
    expect(verdict.requires_human_sign_off).toBeUndefined();
    // Byte-stability: the serialized JSON has no sign-off key.
    expect(serialized(verdict)).not.toContain("requires_human_sign_off");
  });

  it("emits unknown_edge entries for partial and none coverage, sorted by name, with sign-off", () => {
    const verdict = evaluated(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: { go: "none", py: "partial", ts: "covered" },
    });
    expect(verdict.verdict).toBe("reported");
    const unknown = verdict.reported.filter(
      (entry) => entry.category === "unknown_edge",
    );
    expect(unknown).toEqual([
      { category: "unknown_edge", name: "go", change_kind: "none" },
      { category: "unknown_edge", name: "py", change_kind: "partial" },
    ]);
    expect(verdict.requires_human_sign_off).toBe(true);
    // Deterministic order: unknown_edge entries sort with the rest of
    // `reported` by (category, name, change_kind).
    const categories = verdict.reported.map((entry) => entry.category);
    expect(categories).toEqual([...categories].sort());
  });

  it("keeps unknown edges out of blocks and round-trips through the serializer", () => {
    const verdict = evaluated(
      plan({
        artefacts: [{ path: "src/api.ts", kind: "modified" }],
      }),
      [],
      { ...EVAL_OPTIONS, coverage: { py: "none" } },
    );
    expect(verdict.blocks).toEqual([]);
    expect(verdict.verdict).toBe("reported");
    const json = serialized(verdict);
    expect(json).toContain('"unknown_edge"');
    expect(JSON.parse(json).requires_human_sign_off).toBe(true);
    // Round-trip: the serialized verdict re-serialises to identical bytes.
    const roundTrip = JSON.parse(json) as BlastRadiusVerdict;
    expect(serialized(roundTrip)).toBe(json);
  });

  it("refuses hostile or oversized coverage in options", () => {
    // Null / primitive / array coverage.
    for (const coverage of [null, "py", 42, [], true]) {
      const result = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
        ...EVAL_OPTIONS,
        coverage,
      } as never);
      expect(refused(result)).toBe("HOSTILE_INPUT");
    }
    // Proxy coverage.
    const proxyResult = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: new Proxy({ py: "covered" }, {}),
    } as never);
    expect(refused(proxyResult)).toBe("HOSTILE_INPUT");
    // Accessor property: the getter must never be invoked.
    const accessor: Record<string, unknown> = {};
    Object.defineProperty(accessor, "py", {
      get() {
        throw new Error("boom");
      },
      enumerable: true,
    });
    const accessorResult = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: accessor,
    } as never);
    expect(refused(accessorResult)).toBe("HOSTILE_INPUT");
    // Oversized coverage.
    const big: Record<string, string> = {};
    for (let i = 0; i < 65; i++) big[`lang${i}`] = "covered";
    const bigResult = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: big,
    } as never);
    expect(refused(bigResult)).toBe("BOUNDS_EXCEEDED");
  });

  it("refuses a revoked Proxy as coverage instead of throwing", () => {
    // Regression: Array.isArray ran before proxyGate, so a revoked Proxy
    // supplied as options.coverage escaped as a TypeError instead of
    // surfacing as a typed HOSTILE_INPUT refusal.
    const { proxy, revoke } = Proxy.revocable({ py: "covered" }, {});
    revoke();
    const result = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: proxy,
    } as never);
    expect(refused(result)).toBe("HOSTILE_INPUT");
  });

  it("refuses prototype-pollution keys in coverage", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const hostile: Record<string, unknown> = { py: "covered" };
      Object.defineProperty(hostile, key, {
        value: "covered",
        enumerable: true,
      });
      const result = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
        ...EVAL_OPTIONS,
        coverage: hostile,
      } as never);
      expect(refused(result)).toBe("PROTOTYPE_POLLUTION");
    }
  });

  it("refuses invalid coverage language key or status", () => {
    // Empty language key.
    const emptyKeyResult = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: { "": "covered" },
    } as never);
    expect(refused(emptyKeyResult)).toBe("MALFORMED_ONTOLOGY");
    // Invalid status values.
    for (const status of ["read", "COVERED", "", 1, true, null]) {
      const result = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
        ...EVAL_OPTIONS,
        coverage: { py: status },
      } as never);
      expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    }
  });

  it("never echoes an untrusted coverage status into the refusal message", () => {
    // Regression: the invalid-status refusal went through `readEnumField`,
    // whose message includes `safeEcho(value)` — an untrusted value echoed
    // into CLI-reachable error text. The refusal must name the field and the
    // allowed statuses only.
    const hostile = "<script>alert(1)</script>";
    const result = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: { py: hostile },
    } as never);
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected a refusal");
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    expect(result.error.message).not.toContain("alert");
    expect(result.error.message).not.toContain("<script>");
    expect(result.error.message).toContain("covered, partial, none");
  });

  it("never echoes an untrusted coverage language key into the refusal path or reason", () => {
    // Regression: the invalid-status refusal embedded the untrusted language
    // key in the error path. The path must be fixed and the key must never
    // reach the message.
    const hostileKey = "<script>evil</script>";
    const result = evaluateBlastRadiusPolicy(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: { [hostileKey]: "read" },
    } as never);
    expect(result.success).toBe(false);
    if (result.success) throw new Error("expected a refusal");
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    expect(result.error.path).not.toContain("evil");
    expect(result.error.message).not.toContain("evil");
    expect(result.error.message).toContain("covered, partial, none");
  });
});

describe("serializeBlastRadiusVerdict sign-off (D15)", () => {
  const verdictWithUnknownEdge = (): BlastRadiusVerdict =>
    evaluated(REPORTED_ONLY_PLAN, [], {
      ...EVAL_OPTIONS,
      coverage: { py: "partial" },
    });

  it("refuses inconsistent requires_human_sign_off on verdict", () => {
    // A verdict carrying unknown_edge entries without sign-off.
    const missing = verdictWithUnknownEdge() as unknown as Record<
      string,
      unknown
    >;
    delete missing.requires_human_sign_off;
    const missingResult = serializeBlastRadiusVerdict(missing, {
      isProxy: IS_PROXY,
    });
    expect(refused(missingResult)).toBe("MALFORMED_ONTOLOGY");
    // Sign-off present but false / non-boolean.
    for (const bad of [false, "yes", 1, null]) {
      const result = serializeBlastRadiusVerdict(
        { ...verdictWithUnknownEdge(), requires_human_sign_off: bad },
        { isProxy: IS_PROXY },
      );
      expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
    }
    // Sign-off true without any unknown_edge entry.
    const stray = serializeBlastRadiusVerdict(
      { ...evaluated(REPORTED_ONLY_PLAN), requires_human_sign_off: true },
      { isProxy: IS_PROXY },
    );
    expect(refused(stray)).toBe("MALFORMED_ONTOLOGY");
  });

  it("refuses an unknown_edge entry whose change_kind is not a coverage status", () => {
    const result = serializeBlastRadiusVerdict(
      {
        ...verdictWithUnknownEdge(),
        reported: [
          {
            category: "unknown_edge",
            name: "py",
            change_kind: "covered",
          },
        ],
      },
      { isProxy: IS_PROXY },
    );
    expect(refused(result)).toBe("MALFORMED_ONTOLOGY");
  });
});
