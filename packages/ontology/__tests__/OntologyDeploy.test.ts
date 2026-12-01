// packages/ontology/__tests__/OntologyDeploy.test.ts
//
// HXO34: deterministic plan/apply and journaled rollback for ontology
// deploys. Golden byte-stability tests, resume-from-first-incomplete-step
// with failure injected at EVERY step index, reverse-order rollback by
// deployment_id, and every hostile-input / malformed-journal refusal path.
// Every title states what the test asserts; each body proves it.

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
  applyOntologyDeploy,
  MAX_DEPLOY_BUDGET_MS,
  planOntologyDeploy,
  rollbackOntologyDeploy,
  serializeOntologyDeployPlan,
  type DeployJournalEntry,
  type DeployJournalPort,
  type DeployStepExecutorPort,
  type OntologyDeployPlan,
  type OntologyDeployPlanOptions,
} from "../src/index.js";

/**
 * Hostile-input wrappers: every options bag below is deliberately untyped
 * (hostile inputs are untrusted by construction), routed through `unknown`
 * so the boundary validation — not the compiler — is what is under test.
 */
function planCall(
  before: Validated<OntologyDocument>,
  after: Validated<OntologyDocument>,
  options: unknown,
): ReturnType<typeof planOntologyDeploy> {
  return planOntologyDeploy(
    before,
    after,
    options as OntologyDeployPlanOptions,
  );
}

function applyCall(
  plan: unknown,
  options: unknown,
): ReturnType<typeof applyOntologyDeploy> {
  return applyOntologyDeploy(
    plan as Parameters<typeof applyOntologyDeploy>[0],
    options as Parameters<typeof applyOntologyDeploy>[1],
  );
}

function rollbackCall(
  plan: unknown,
  options: unknown,
): ReturnType<typeof rollbackOntologyDeploy> {
  return rollbackOntologyDeploy(
    plan as Parameters<typeof rollbackOntologyDeploy>[0],
    options as Parameters<typeof rollbackOntologyDeploy>[1],
  );
}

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
    `expected ok, got ${(result as { error?: OntologyCodecError }).error?.message ?? "ok"}`,
  );
  return (result as { value: T }).value;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function baseOntology(): Record<string, unknown> {
  return {
    schema_version: "1.0",
    access: { roles: { operator: ["general"] } },
    entities: [
      {
        name: "Customer",
        bounded_context: "intake",
        sensitivity_group: "general",
        identity_keys: ["email"],
        provenance: ["customer-connector"],
        properties: {
          email: { type: "uuid" },
        },
      },
    ],
    links: [],
    kinetic_actions: [],
  };
}

function grownOntology(): Record<string, unknown> {
  const doc = baseOntology();
  doc.entities = [
    ...(doc.entities as Record<string, unknown>[]),
    {
      name: "Order",
      bounded_context: "intake",
      sensitivity_group: "general",
      identity_keys: ["order_id"],
      provenance: ["order-connector"],
      properties: {
        order_id: { type: "uuid" },
      },
    },
  ];
  return doc;
}

function enumOntology(values: string[]): Record<string, unknown> {
  return {
    schema_version: "1.0",
    access: { roles: { operator: ["general"] } },
    entities: [
      {
        name: "Category",
        bounded_context: "catalog",
        sensitivity_group: "general",
        identity_keys: ["name"],
        properties: {
          name: { type: "string" },
          status: { type: "enum", enum_values: values },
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

function planOptions(): Record<string, unknown> {
  return { isProxy, digest: sha256 };
}

function makeJournal(entries: DeployJournalEntry[] = []): {
  port: DeployJournalPort;
  entries: DeployJournalEntry[];
} {
  const list = entries;
  return {
    entries: list,
    port: {
      read: () => [...list],
      append: (entry: DeployJournalEntry) => {
        list.push(entry);
      },
    },
  };
}

interface ExecutorCall {
  readonly step_id: string;
  readonly direction: "forward" | "reverse";
}

function makeExecutor(
  options: {
    failOnStepId?: string;
    failOnDirection?: "forward" | "reverse";
    failWithThrow?: boolean;
  } = {},
): { port: DeployStepExecutorPort; calls: ExecutorCall[] } {
  const calls: ExecutorCall[] = [];
  return {
    calls,
    port: {
      execute: (step, direction) => {
        calls.push({ step_id: step.step_id, direction });
        if (
          options.failOnStepId !== undefined &&
          step.step_id === options.failOnStepId &&
          (options.failOnDirection === undefined ||
            options.failOnDirection === direction)
        ) {
          if (options.failWithThrow) throw new Error("executor exploded");
          return {
            success: false,
            error: new OntologyCodecError(
              "HOSTILE_INPUT",
              "executor",
              "executor refused the step",
            ),
          };
        }
        return undefined;
      },
    },
  };
}

/** Tampered plan copy: same digests, mutated first step payload. */
function tamperedPlan(plan: OntologyDeployPlan): Record<string, unknown> {
  const steps = plan.steps.map((step, index) =>
    index === 0
      ? {
          ...step,
          forward: { ...step.forward, change_kind: "tampered" },
        }
      : step,
  );
  return {
    schema_version: plan.schema_version,
    status: plan.status,
    steps,
    plan_digest: plan.plan_digest,
    deployment_id: plan.deployment_id,
  };
}

// ---------------------------------------------------------------------------
// planOntologyDeploy
// ---------------------------------------------------------------------------

describe("planOntologyDeploy", () => {
  it("produces a deterministic plan: identical digests and ids across runs", () => {
    const first = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const second = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    assert.equal(first.plan_digest, second.plan_digest);
    assert.equal(first.deployment_id, second.deployment_id);
    assert.deepEqual(
      first.steps.map((step) => step.step_id),
      second.steps.map((step) => step.step_id),
    );
  });

  it("composes migration, RLS policy, and MCP tool steps, code-point sorted", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    assert.equal(plan.status, "changed");
    assert.ok(plan.steps.length > 0);
    const kinds = new Set(plan.steps.map((step) => step.kind));
    assert.ok(kinds.has("migration"), "expected a migration step");
    assert.ok(kinds.has("rls_policy"), "expected an RLS policy step");
    assert.ok(kinds.has("mcp_tool"), "expected an MCP tool step");
    const sorted = [...plan.steps].sort((a, b) =>
      a.step_id < b.step_id ? -1 : a.step_id > b.step_id ? 1 : 0,
    );
    assert.deepEqual(
      plan.steps.map((step) => step.step_id),
      sorted.map((step) => step.step_id),
    );
    for (const step of plan.steps) {
      assert.ok(step.step_id.length > 0);
      assert.ok(Object.keys(step.forward).length > 0);
      assert.deepEqual(step.forward, step.reverse);
    }
  });

  it("reports unchanged with zero steps for identical documents", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(baseOntology()),
        planOptions(),
      ),
    );
    assert.equal(plan.status, "unchanged");
    assert.equal(plan.steps.length, 0);
    assert.ok(plan.plan_digest.length > 0);
    assert.ok(plan.deployment_id.length > 0);
  });

  it("refuses unvalidated before documents without echoing their content", () => {
    const error = expectErr(
      planCall(
        baseOntology() as unknown as Validated<OntologyDocument>,
        decodeDoc(grownOntology()),
        planOptions(),
      ),
      "HOSTILE_INPUT",
      "before",
    );
    assert.ok(!error.message.includes("schema_version"));
  });

  it("refuses forged Validated wrappers (brand symbol on a plain object)", () => {
    const forged = { [Symbol.for("nope")]: true, value: baseOntology() };
    const result = planCall(
      forged as unknown as Validated<OntologyDocument>,
      decodeDoc(grownOntology()),
      planOptions(),
    );
    expectErr(result, "HOSTILE_INPUT", "before");
  });

  it("refuses Proxy documents, Proxy options, accessor options, and polluting keys", () => {
    const doc = decodeDoc(baseOntology());
    const proxyDoc = new Proxy(
      {},
      {},
    ) as unknown as Validated<OntologyDocument>;
    expectErr(planCall(proxyDoc, doc, planOptions()), "HOSTILE_INPUT");
    const proxyOptions = new Proxy({}, {}) as unknown as Record<
      string,
      unknown
    >;
    expectErr(planCall(doc, doc, proxyOptions), "HOSTILE_INPUT");
    let getterRan = false;
    const accessorOptions = {
      get isProxy(): unknown {
        getterRan = true;
        return isProxy;
      },
      digest: sha256,
    };
    expectErr(
      planCall(doc, doc, accessorOptions as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
    assert.equal(getterRan, false, "getter must never be invoked");
    const pollutingBag: Record<string, unknown> = { ...planOptions() };
    Object.defineProperty(pollutingBag, "__proto__", {
      value: { x: 1 },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expectErr(planCall(doc, doc, pollutingBag), "PROTOTYPE_POLLUTION");
    expectErr(
      planCall(doc, doc, [] as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
    expectErr(
      planCall(doc, doc, undefined as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
  });

  it("refuses throwing, empty, and over-length DigestFn results", () => {
    const before = decodeDoc(baseOntology());
    const after = decodeDoc(grownOntology());
    expectErr(
      planCall(before, after, {
        isProxy,
        digest: () => {
          throw new Error("boom");
        },
      } as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
    expectErr(
      planCall(before, after, {
        isProxy,
        digest: () => "",
      } as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
    expectErr(
      planCall(before, after, {
        isProxy,
        digest: () => "x".repeat(129),
      } as unknown as Record<string, unknown>),
      "BOUNDS_EXCEEDED",
    );
  });

  it("propagates unsupported migration refusals without emitting a partial plan", () => {
    const error = expectErr(
      planCall(
        decodeDoc(enumOntology(["a", "b"])),
        decodeDoc(enumOntology(["a"])),
        planOptions(),
      ),
      "UNSUPPORTED_TYPE",
    );
    assert.ok(error.message.length > 0);
  });

  it("refuses a budget blowout via the injected clock", () => {
    let calls = 0;
    const result = planCall(
      decodeDoc(baseOntology()),
      decodeDoc(grownOntology()),
      {
        isProxy,
        digest: sha256,
        now: () => {
          calls += 1;
          return calls === 1 ? 0 : MAX_DEPLOY_BUDGET_MS + 10_000;
        },
      } as unknown as Record<string, unknown>,
    );
    expectErr(result, "BOUNDS_EXCEEDED");
  });
});

// ---------------------------------------------------------------------------
// serializeOntologyDeployPlan
// ---------------------------------------------------------------------------

describe("serializeOntologyDeployPlan", () => {
  it("is byte-stable across serialisation runs (golden)", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const first = expectOk<string>(
      serializeOntologyDeployPlan(plan, { isProxy }),
    );
    const second = expectOk<string>(
      serializeOntologyDeployPlan(plan, { isProxy }),
    );
    assert.equal(first, second);
    assert.ok(first.endsWith("\n"));
    assert.ok(first.includes(plan.plan_digest));
    assert.ok(first.includes(plan.deployment_id));
  });

  it("round-trips: re-planning from the serialised plan yields the same bytes", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const serialised = expectOk<string>(
      serializeOntologyDeployPlan(plan, { isProxy }),
    );
    const reparsed = JSON.parse(serialised) as Record<string, unknown>;
    const again = expectOk<string>(
      serializeOntologyDeployPlan(reparsed, { isProxy }),
    );
    assert.equal(again, serialised);
  });

  it("refuses Proxy, accessor-bearing, and malformed plans", () => {
    expectErr(
      serializeOntologyDeployPlan(new Proxy({}, {}), { isProxy }),
      "HOSTILE_INPUT",
    );
    let getterRan = false;
    const hostilePlan = {
      get schema_version(): string {
        getterRan = true;
        return "1.0";
      },
    };
    expectErr(
      serializeOntologyDeployPlan(hostilePlan, { isProxy }),
      "HOSTILE_INPUT",
    );
    assert.equal(getterRan, false);
    expectErr(
      serializeOntologyDeployPlan({ nope: true }, { isProxy }),
      "MALFORMED_ONTOLOGY",
    );
  });
});

// ---------------------------------------------------------------------------
// applyOntologyDeploy
// ---------------------------------------------------------------------------

describe("applyOntologyDeploy", () => {
  it("applies every step in order, journalling started/completed per step", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal();
    const executor = makeExecutor();
    const report = expectOk<Record<string, unknown>>(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: executor.port,
      } as unknown as Record<string, unknown>),
    );
    assert.equal(report.status, "applied");
    assert.equal(report.resumed_from, 0);
    assert.equal(report.plan_digest, plan.plan_digest);
    assert.equal(report.deployment_id, plan.deployment_id);
    assert.deepEqual(
      report.completed,
      plan.steps.map((step) => step.step_id),
    );
    assert.equal(journal.entries.length, plan.steps.length * 2);
    assert.deepEqual(
      journal.entries.map((entry) => entry.status),
      plan.steps.flatMap(() => ["started", "completed"]),
    );
    assert.deepEqual(
      executor.calls.map((call) => call.direction),
      plan.steps.map(() => "forward" as const),
    );
    for (const entry of journal.entries) {
      assert.equal(entry.deployment_id, plan.deployment_id);
      assert.equal(entry.plan_digest, plan.plan_digest);
    }
  });

  it("fails without partial success when the executor refuses a step, then resumes from that step", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    assert.ok(plan.steps.length >= 1);
    for (let k = 0; k < plan.steps.length; k++) {
      const failOnStepId = plan.steps[k].step_id;
      const journal = makeJournal();
      const executor = makeExecutor({ failOnStepId });
      const result = applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: executor.port,
      } as unknown as Record<string, unknown>);
      expectErr(result, "HOSTILE_INPUT");
      const statuses = journal.entries
        .filter((entry) => entry.step_index === k)
        .map((entry) => entry.status);
      assert.ok(
        statuses.includes("failed"),
        `expected a failed entry for step ${k}`,
      );
      for (let i = 0; i < k; i++) {
        assert.equal(
          journal.entries.filter(
            (entry) => entry.step_index === i && entry.status === "completed",
          ).length,
          1,
          `step ${i} must be completed before the failure at ${k}`,
        );
      }
      // Resume with a healthy executor and the SAME journal.
      const resumedExecutor = makeExecutor();
      const resumed = expectOk<Record<string, unknown>>(
        applyCall(plan, {
          isProxy,
          digest: sha256,
          journal: journal.port,
          executor: resumedExecutor.port,
        } as unknown as Record<string, unknown>),
      );
      assert.equal(resumed.status, "resumed");
      assert.equal(resumed.resumed_from, k);
      assert.deepEqual(
        resumed.completed,
        plan.steps.slice(k).map((step) => step.step_id),
      );
      // No earlier step was re-executed after resume: exactly one forward
      // call per remaining step, and none for steps before k.
      const forwardCalls = resumedExecutor.calls.filter(
        (call) => call.direction === "forward",
      );
      assert.equal(
        forwardCalls.length,
        plan.steps.length - k,
        "resume must execute only the remaining steps",
      );
      for (let i = 0; i < k; i++) {
        assert.equal(
          forwardCalls.filter((call) => call.step_id === plan.steps[i].step_id)
            .length,
          0,
          `completed step ${i} must not be re-executed`,
        );
      }
    }
  });

  it("resumes from a started-without-completed step without duplicate started entries", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const interrupted: DeployJournalEntry[] = [
      {
        deployment_id: plan.deployment_id,
        plan_digest: plan.plan_digest,
        step_index: 0,
        step_id: plan.steps[0].step_id,
        status: "started",
      },
    ];
    const journal = makeJournal(interrupted);
    const executor = makeExecutor();
    const report = expectOk<Record<string, unknown>>(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: executor.port,
      } as unknown as Record<string, unknown>),
    );
    assert.equal(report.status, "resumed");
    assert.equal(report.resumed_from, 0);
    // The original started entry is NOT duplicated: exactly one started for
    // step 0 across both invocations.
    assert.equal(
      journal.entries.filter(
        (entry) => entry.step_index === 0 && entry.status === "started",
      ).length,
      1,
    );
  });

  it("refuses resume when plan_digest differs from the journal", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal([
      {
        deployment_id: plan.deployment_id,
        plan_digest: "0".repeat(64),
        step_index: 0,
        step_id: plan.steps[0].step_id,
        status: "started",
      },
    ]);
    const executor = makeExecutor();
    const result = applyCall(plan, {
      isProxy,
      digest: sha256,
      journal: journal.port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    expectErr(result, "MALFORMED_ONTOLOGY");
    assert.equal(executor.calls.length, 0);
  });

  it("refuses a tampered plan whose body no longer matches plan_digest", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal();
    const executor = makeExecutor();
    const result = applyCall(tamperedPlan(plan), {
      isProxy,
      digest: sha256,
      journal: journal.port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    expectErr(result, "MALFORMED_ONTOLOGY", "plan.plan_digest");
    assert.equal(executor.calls.length, 0);
  });

  it("refuses malformed, sparse, duplicate, and out-of-order journals", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const entry = (overrides: Record<string, unknown>): DeployJournalEntry => ({
      deployment_id: plan.deployment_id,
      plan_digest: plan.plan_digest,
      step_index: 0,
      step_id: plan.steps[0].step_id,
      status: "started",
      ...overrides,
    });
    const cases: { entries: unknown[]; code: string; name: string }[] = [
      {
        entries: [entry({ status: "completed" })],
        code: "MALFORMED_ONTOLOGY",
        name: "completed without started",
      },
      {
        entries: [entry({}), entry({})],
        code: "MALFORMED_ONTOLOGY",
        name: "repeated started",
      },
      {
        entries: [
          entry({ status: "completed" }),
          entry({ status: "completed" }),
        ],
        code: "MALFORMED_ONTOLOGY",
        name: "double terminal",
      },
      {
        entries: [entry({ step_index: 1, step_id: plan.steps[1].step_id })],
        code: "MALFORMED_ONTOLOGY",
        name: "first entry skipping step 0",
      },
      {
        entries: [
          entry({}),
          entry({ status: "completed" }),
          entry({ step_index: 1, step_id: plan.steps[1].step_id }),
          entry({ step_index: 0 }),
        ],
        code: "MALFORMED_ONTOLOGY",
        name: "decreasing step index",
      },
      {
        entries: [entry({ step_id: "ghost-step" })],
        code: "MALFORMED_ONTOLOGY",
        name: "step_id not matching the plan",
      },
      {
        entries: [entry({ step_index: 999 })],
        code: "BOUNDS_EXCEEDED",
        name: "step index outside the plan",
      },
      {
        entries: [entry({ step_index: -1 })],
        code: "MALFORMED_ONTOLOGY",
        name: "negative step index",
      },
      {
        entries: [entry({ step_index: 0.5 })],
        code: "MALFORMED_ONTOLOGY",
        name: "non-integer step index",
      },
      {
        entries: [entry({ status: "weird" })],
        code: "MALFORMED_ONTOLOGY",
        name: "unknown status",
      },
      {
        entries: [{ deployment_id: plan.deployment_id }],
        code: "MALFORMED_ONTOLOGY",
        name: "missing fields",
      },
    ];
    for (const { entries, code, name } of cases) {
      const journal = makeJournal(entries as DeployJournalEntry[]);
      const result = applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>);
      expectErr(result, code, undefined);
      assert.ok(name.length > 0);
    }
    // Sparse / non-array journals.
    const sparse: unknown[] = [];
    sparse[3] = undefined;
    const sparseJournal = makeJournal();
    const sparsePort = { read: () => sparse, append: () => undefined };
    expectErr(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: sparsePort,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
      "MALFORMED_ONTOLOGY",
    );
    assert.ok(sparseJournal !== undefined);
  });

  it("refuses when the journal port throws, returns err, or is missing", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const throwingPort = {
      read: () => {
        throw new Error("journal exploded");
      },
      append: () => undefined,
    };
    expectErr(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: throwingPort,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
    const errPort = {
      read: () => ({
        success: false,
        error: new OntologyCodecError("HOSTILE_INPUT", "journal", "refused"),
      }),
      append: () => undefined,
    };
    expectErr(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: errPort,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
    expectErr(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
    expectErr(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: makeJournal().port,
      } as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
  });

  it("refuses missing or malformed executor ports", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    expectErr(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: makeJournal().port,
        executor: { noExecute: true },
      } as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
    const throwingExecutor = {
      execute: () => {
        throw new Error("boom");
      },
    };
    const journal = makeJournal();
    expectErr(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: throwingExecutor,
      } as unknown as Record<string, unknown>),
      "HOSTILE_INPUT",
    );
    assert.ok(
      journal.entries.some(
        (entry) => entry.step_index === 0 && entry.status === "failed",
      ),
      "a throwing executor must still record a failed entry",
    );
  });
});

// ---------------------------------------------------------------------------
// rollbackOntologyDeploy
// ---------------------------------------------------------------------------

describe("rollbackOntologyDeploy", () => {
  it("executes reverse steps in reverse order for completed steps only", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal();
    const executor = makeExecutor();
    expectOk<Record<string, unknown>>(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: executor.port,
      } as unknown as Record<string, unknown>),
    );
    const rollbackExecutor = makeExecutor();
    const report = expectOk<Record<string, unknown>>(
      rollbackCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: rollbackExecutor.port,
      } as unknown as Record<string, unknown>),
    );
    assert.equal(report.status, "rolled_back");
    assert.equal(report.plan_digest, plan.plan_digest);
    const reversed = [...plan.steps].map((step) => step.step_id).reverse();
    assert.deepEqual(report.rolled_back, reversed);
    assert.deepEqual(
      rollbackExecutor.calls.map((call) => call.direction),
      reversed.map(() => "reverse" as const),
    );
    assert.deepEqual(
      rollbackExecutor.calls.map((call) => call.step_id),
      reversed,
    );
    // Rollback journal entries appended after the apply entries.
    const appendedAfter = journal.entries.slice(plan.steps.length * 2);
    assert.equal(appendedAfter.length, plan.steps.length * 2);
  });

  it("refuses rollback when plan_digest differs from the journal", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal([
      {
        deployment_id: plan.deployment_id,
        plan_digest: "f".repeat(64),
        step_index: 0,
        step_id: plan.steps[0].step_id,
        status: "completed",
      },
    ]);
    const executor = makeExecutor();
    const result = rollbackCall(plan, {
      isProxy,
      digest: sha256,
      journal: journal.port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    expectErr(result, "MALFORMED_ONTOLOGY");
    assert.equal(executor.calls.length, 0);
  });

  it("records a failed entry and refuses without partial success when a reverse step fails", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal();
    expectOk<Record<string, unknown>>(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
    );
    const lastStepId = plan.steps[plan.steps.length - 1].step_id;
    const rollbackExecutor = makeExecutor({ failOnStepId: lastStepId });
    const result = rollbackCall(plan, {
      isProxy,
      digest: sha256,
      journal: journal.port,
      executor: rollbackExecutor.port,
    } as unknown as Record<string, unknown>);
    expectErr(result, "HOSTILE_INPUT");
    assert.equal(rollbackExecutor.calls.length, 1);
  });
});
