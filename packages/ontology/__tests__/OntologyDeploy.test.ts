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
  MAX_JOURNAL_ENTRIES,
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

function twoEntityOntology(): Record<string, unknown> {
  return {
    schema_version: "1.0",
    access: { roles: { operator: ["general"] } },
    entities: [
      {
        name: "Alpha",
        bounded_context: "intake",
        sensitivity_group: "general",
        identity_keys: ["id"],
        provenance: ["alpha-connector"],
        properties: {
          id: { type: "uuid" },
          nickname: { type: "string" },
        },
      },
      {
        name: "Beta",
        bounded_context: "intake",
        sensitivity_group: "general",
        identity_keys: ["id"],
        provenance: ["beta-connector"],
        properties: {
          id: { type: "uuid" },
          note: { type: "string" },
        },
      },
    ],
    links: [],
    kinetic_actions: [],
  };
}

/** Alpha keeps only its identity field; Beta is removed entirely. */
function prunedOntology(): Record<string, unknown> {
  return {
    schema_version: "1.0",
    access: { roles: { operator: ["general"] } },
    entities: [
      {
        name: "Alpha",
        bounded_context: "intake",
        sensitivity_group: "general",
        identity_keys: ["id"],
        provenance: ["alpha-connector"],
        properties: {
          id: { type: "uuid" },
        },
      },
    ],
    links: [],
    kinetic_actions: [],
  };
}

/** A document with `count` distinct entities (for step-bound tests). */
function manyEntityOntology(count: number): Record<string, unknown> {
  const entities: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i++) {
    entities.push({
      name: `Bulk${String(i).padStart(3, "0")}`,
      bounded_context: "bulk",
      sensitivity_group: "general",
      identity_keys: ["id"],
      provenance: ["bulk-connector"],
      properties: { id: { type: "uuid" } },
    });
  }
  return {
    schema_version: "1.0",
    access: { roles: { operator: ["general"] } },
    entities,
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
      assert.ok(Object.keys(step.reverse).length > 0);
    }
  });

  it("builds kind-specific reverse payloads that restore the prior state", () => {
    const before = twoEntityOntology();
    const after = prunedOntology();
    const plan = expectOk<OntologyDeployPlan>(
      planCall(decodeDoc(before), decodeDoc(after), planOptions()),
    );
    // The dropped field's reverse payload carries its prior definition and
    // the inverse kind.
    const dropField = plan.steps.find(
      (step) =>
        step.kind === "migration" && step.forward.change_kind === "drop_field",
    );
    assert.ok(dropField !== undefined, "expected a drop_field step");
    assert.equal(dropField.reverse.change_kind, "add_field");
    assert.equal(dropField.reverse.field, "nickname");
    assert.deepEqual(dropField.reverse.prior_field, { type: "string" });
    // The dropped entity's reverse payload carries its prior definition.
    const dropEntity = plan.steps.find(
      (step) =>
        step.kind === "migration" && step.forward.change_kind === "drop_entity",
    );
    assert.ok(dropEntity !== undefined, "expected a drop_entity step");
    assert.equal(dropEntity.reverse.change_kind, "add_entity");
    assert.deepEqual(
      dropEntity.reverse.prior_entity,
      (before.entities as Record<string, unknown>[])[1],
    );
    // RLS and MCP removals invert their kind and carry the prior definition.
    const rlsRemoved = plan.steps.find(
      (step) =>
        step.kind === "rls_policy" && step.forward.change_kind === "removed",
    );
    assert.ok(rlsRemoved !== undefined, "expected a removed RLS policy step");
    assert.equal(rlsRemoved.reverse.change_kind, "added");
    assert.ok(rlsRemoved.reverse.prior_entity !== undefined);
    const mcpRemoved = plan.steps.find(
      (step) =>
        step.kind === "mcp_tool" && step.forward.change_kind === "removed",
    );
    assert.ok(mcpRemoved !== undefined, "expected a removed MCP tool step");
    assert.equal(mcpRemoved.reverse.change_kind, "added");
    assert.ok(mcpRemoved.reverse.prior_definition !== undefined);
  });

  it("replays reverse payloads to reconstruct the original ontology state", () => {
    const before = twoEntityOntology();
    const after = prunedOntology();
    const plan = expectOk<OntologyDeployPlan>(
      planCall(decodeDoc(before), decodeDoc(after), planOptions()),
    );
    // Minimal executor-side interpreter for migration steps: forward applies
    // the change, reverse restores the prior state from the payload.
    const state = new Map<string, Set<string>>();
    for (const entity of before.entities as Record<string, unknown>[]) {
      state.set(
        entity.name as string,
        new Set(Object.keys(entity.properties as Record<string, unknown>)),
      );
    }
    const applyFieldChange = (
      target: Map<string, Set<string>>,
      payload: Record<string, unknown>,
      fallbackKind: unknown,
    ): void => {
      const kind = payload.change_kind ?? fallbackKind;
      const entityName = payload.entity as string;
      const fieldName = payload.field as string;
      if (kind === "add_entity") {
        const prior = payload.prior_entity as
          | { properties: Record<string, unknown> }
          | undefined;
        target.set(
          entityName,
          new Set(prior ? Object.keys(prior.properties) : []),
        );
      } else if (kind === "drop_entity") {
        target.delete(entityName);
      } else if (kind === "add_field") {
        target.get(entityName)?.add(fieldName);
      } else if (kind === "drop_field") {
        target.get(entityName)?.delete(fieldName);
      }
    };
    for (const step of plan.steps) {
      if (step.kind === "migration")
        applyFieldChange(state, step.forward, undefined);
    }
    const afterState = new Map(state);
    assert.ok(
      !afterState.has("Beta"),
      "Beta must be dropped by the forward apply",
    );
    assert.ok(
      afterState.get("Alpha")?.has("nickname") === false,
      "nickname must be dropped by the forward apply",
    );
    for (const step of [...plan.steps].reverse()) {
      if (step.kind === "migration")
        applyFieldChange(state, step.reverse, undefined);
    }
    const expected = new Map<string, Set<string>>();
    for (const entity of before.entities as Record<string, unknown>[]) {
      expected.set(
        entity.name as string,
        new Set(Object.keys(entity.properties as Record<string, unknown>)),
      );
    }
    assert.deepEqual(
      [...state.entries()].sort(),
      [...expected.entries()].sort(),
      "reverse payloads must restore the original state",
    );
  });

  it("refuses planning more steps than MAX_DEPLOY_STEPS with BOUNDS_EXCEEDED", () => {
    const after = manyEntityOntology(50);
    const result = planCall(
      decodeDoc(baseOntology()),
      decodeDoc(after),
      planOptions(),
    );
    const error = expectErr(result, "BOUNDS_EXCEEDED", "steps");
    assert.ok(error.message.includes("MAX_DEPLOY_STEPS"));
  });

  it("gates a hostile options Proxy before any polluting-key descriptor probe", () => {
    const doc = decodeDoc(baseOntology());
    let nonIsProxyDescriptorProbes = 0;
    let ownKeysRan = false;
    const hostile = new Proxy(
      {},
      {
        ownKeys(target) {
          ownKeysRan = true;
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(_target, key) {
          if (key === "isProxy") {
            return {
              value: isProxy,
              writable: true,
              enumerable: true,
              configurable: true,
            };
          }
          nonIsProxyDescriptorProbes += 1;
          throw new Error("descriptor trap");
        },
      },
    );
    expectErr(planCall(doc, doc, hostile), "HOSTILE_INPUT");
    assert.equal(
      ownKeysRan,
      false,
      "the polluting-key scan must never reach a hostile Proxy",
    );
    assert.equal(
      nonIsProxyDescriptorProbes,
      0,
      "no descriptor probe other than isProxy may run before the Proxy gate",
    );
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

  it("never echoes a port-provided error message in port refusals", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const secret = "SECRET-SAMPLE-VALUE-9f8e7d";
    const leakingExecutor = {
      execute: () => ({
        success: false,
        error: new OntologyCodecError(
          "HOSTILE_INPUT",
          "executor",
          `refused step for value ${secret}`,
        ),
      }),
    };
    const journal = makeJournal();
    const result = applyCall(plan, {
      isProxy,
      digest: sha256,
      journal: journal.port,
      executor: leakingExecutor,
    } as unknown as Record<string, unknown>);
    const error = expectErr(result, "HOSTILE_INPUT");
    assert.ok(
      !error.message.includes(secret),
      "the port-provided message must not leak into the refusal",
    );
    assert.match(error.message, /executor port refused/);
    const leakingJournal = makeJournal();
    const leakingRead = {
      read: () => ({
        success: false,
        error: new OntologyCodecError(
          "HOSTILE_INPUT",
          "journal",
          `journal failure for value ${secret}`,
        ),
      }),
      append: () => undefined,
    };
    const readResult = applyCall(plan, {
      isProxy,
      digest: sha256,
      journal: leakingRead,
      executor: makeExecutor().port,
    } as unknown as Record<string, unknown>);
    const readError = expectErr(readResult, "HOSTILE_INPUT");
    assert.ok(!readError.message.includes(secret));
    assert.ok(leakingJournal !== undefined);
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
    // The failed ROLLBACK step is journaled with the reverse phase, so a
    // later invocation can retry exactly that step.
    const failedEntry = journal.entries.find(
      (entry) =>
        entry.status === "failed" &&
        entry.step_id === lastStepId &&
        entry.phase === "reverse",
    );
    assert.ok(
      failedEntry !== undefined,
      "a failed reverse step must be recorded as a reverse-phase failed entry",
    );
  });

  it("retries a failed rollback step on the next invocation without skipping it", () => {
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
    const failing = makeExecutor({
      failOnStepId: lastStepId,
      failOnDirection: "reverse",
    });
    const first = rollbackCall(plan, {
      isProxy,
      digest: sha256,
      journal: journal.port,
      executor: failing.port,
    } as unknown as Record<string, unknown>);
    expectErr(first, "HOSTILE_INPUT");
    // Retry with a healthy executor and the SAME journal: the previously
    // failed step is retried (not skipped) and every step is rolled back.
    const retryExecutor = makeExecutor();
    const retry = expectOk<Record<string, unknown>>(
      rollbackCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: retryExecutor.port,
      } as unknown as Record<string, unknown>),
    );
    assert.deepEqual(
      retry.rolled_back,
      [...plan.steps.map((step) => step.step_id)].reverse(),
      "the failed rollback step must be retried, not skipped",
    );
    assert.ok(
      retryExecutor.calls.some(
        (call) => call.step_id === lastStepId && call.direction === "reverse",
      ),
      "the failed step must actually be re-executed",
    );
    // The journal stays analysable: a further rollback is a clean no-op.
    const again = expectOk<Record<string, unknown>>(
      rollbackCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
    );
    assert.deepEqual(again.rolled_back, []);
  });

  it("resumes an interrupted rollback without duplicating started entries", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const lastIndex = plan.steps.length - 1;
    // Journal: the full forward apply, plus an interrupted rollback that
    // recorded `started` for the LAST step but no terminal status.
    const interrupted: DeployJournalEntry[] = [
      ...plan.steps.flatMap((step, index) => [
        {
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: index,
          step_id: step.step_id,
          status: "started" as const,
          phase: "forward" as const,
        },
        {
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: index,
          step_id: step.step_id,
          status: "completed" as const,
          phase: "forward" as const,
        },
      ]),
      {
        deployment_id: plan.deployment_id,
        plan_digest: plan.plan_digest,
        step_index: lastIndex,
        step_id: plan.steps[lastIndex].step_id,
        status: "started" as const,
        phase: "reverse" as const,
      },
    ];
    const journal = makeJournal(interrupted);
    const executor = makeExecutor();
    const report = expectOk<Record<string, unknown>>(
      rollbackCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: executor.port,
      } as unknown as Record<string, unknown>),
    );
    assert.deepEqual(
      report.rolled_back,
      [...plan.steps.map((step) => step.step_id)].reverse(),
    );
    // Exactly ONE reverse-phase started entry for the interrupted step.
    assert.equal(
      journal.entries.filter(
        (entry) =>
          entry.step_index === lastIndex &&
          entry.phase === "reverse" &&
          entry.status === "started",
      ).length,
      1,
      "the in-flight reverse started entry must not be duplicated",
    );
    // The journal remains analysable: a second rollback is a clean no-op
    // (successful rollbacks are distinguishable from forward completions).
    const second = expectOk<Record<string, unknown>>(
      rollbackCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
    );
    assert.deepEqual(second.rolled_back, []);
  });

  it("refuses rollback journal entries in the wrong phase sequence", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const executor = makeExecutor();
    // A reverse entry for a step with no completed forward entry.
    const journal = makeJournal([
      {
        deployment_id: plan.deployment_id,
        plan_digest: plan.plan_digest,
        step_index: 0,
        step_id: plan.steps[0].step_id,
        status: "started",
        phase: "reverse",
      },
    ]);
    const result = rollbackCall(plan, {
      isProxy,
      digest: sha256,
      journal: journal.port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    expectErr(result, "MALFORMED_ONTOLOGY");
    assert.equal(executor.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Fix round 2 regressions (HXO34 reviewer findings)
// ---------------------------------------------------------------------------

describe("OntologyDeploy fix round 2", () => {
  it("carries the normalised target definitions in migration forward payloads", () => {
    // add_entity: the forward payload must carry the target entity.
    const addEntityPlan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const addEntity = addEntityPlan.steps.find(
      (step) =>
        step.kind === "migration" && step.forward.change_kind === "add_entity",
    );
    assert.ok(addEntity !== undefined, "expected an add_entity step");
    assert.deepEqual(
      addEntity.forward.target_entity,
      (grownOntology().entities as Record<string, unknown>[])[1],
      "the add_entity forward payload must carry the target entity definition",
    );
    // add_field: the forward payload must carry the target property.
    const withoutNickname = twoEntityOntology();
    const alphaProperties = (
      withoutNickname.entities as Record<string, unknown>[]
    )[0].properties as Record<string, unknown>;
    delete alphaProperties.nickname;
    const addFieldPlan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(withoutNickname),
        decodeDoc(twoEntityOntology()),
        planOptions(),
      ),
    );
    const addField = addFieldPlan.steps.find(
      (step) =>
        step.kind === "migration" && step.forward.change_kind === "add_field",
    );
    assert.ok(addField !== undefined, "expected an add_field step");
    assert.deepEqual(
      addField.forward.target_field,
      { type: "string" },
      "the add_field forward payload must carry the target field definition",
    );
    // add_enum_value: the forward payload must carry the target enum values.
    const enumPlan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(enumOntology(["draft"])),
        decodeDoc(enumOntology(["draft", "live"])),
        planOptions(),
      ),
    );
    const addEnumValue = enumPlan.steps.find(
      (step) =>
        step.kind === "migration" &&
        step.forward.change_kind === "add_enum_value",
    );
    assert.ok(addEnumValue !== undefined, "expected an add_enum_value step");
    assert.deepEqual(
      addEnumValue.forward.target_enum_values,
      ["draft", "live"],
      "the add_enum_value forward payload must carry the target enum values",
    );
  });

  it("refuses a forward started entry for an already completed step", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const executor = makeExecutor();
    const result = applyCall(plan, {
      isProxy,
      digest: sha256,
      journal: makeJournal([
        {
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: 0,
          step_id: plan.steps[0].step_id,
          status: "started",
          phase: "forward",
        },
        {
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: 0,
          step_id: plan.steps[0].step_id,
          status: "completed",
          phase: "forward",
        },
        {
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: 0,
          step_id: plan.steps[0].step_id,
          status: "started",
          phase: "forward",
        },
      ]).port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    const error = expectErr(result, "MALFORMED_ONTOLOGY", "journal[2].status");
    assert.match(error.message, /already completed/);
    assert.equal(executor.calls.length, 0, "step 0 must not re-execute");
  });

  it("refuses journals that skip indexes or advance past an incomplete step", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(manyEntityOntology(4)),
        planOptions(),
      ),
    );
    assert.ok(plan.steps.length > 2, "fixture must have at least 3 steps");
    const entry = (index: number, status: DeployJournalEntry["status"]) => ({
      deployment_id: plan.deployment_id,
      plan_digest: plan.plan_digest,
      step_index: index,
      step_id: plan.steps[index].step_id,
      status,
      phase: "forward" as const,
    });
    const executor = makeExecutor();
    // Skipped index: entries for steps 0 and 2 with no step-1 entries.
    const skipped = applyCall(plan, {
      isProxy,
      digest: sha256,
      journal: makeJournal([
        entry(0, "started"),
        entry(0, "completed"),
        entry(2, "started"),
      ] as DeployJournalEntry[]).port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    expectErr(skipped, "MALFORMED_ONTOLOGY", "journal[2].step_index");
    // Premature advance: step 1 entries while step 0 is only `started`.
    const premature = applyCall(plan, {
      isProxy,
      digest: sha256,
      journal: makeJournal([
        entry(0, "started"),
        entry(1, "started"),
      ] as DeployJournalEntry[]).port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    expectErr(premature, "MALFORMED_ONTOLOGY", "journal[1].step_index");
    assert.equal(executor.calls.length, 0);
  });

  it("supports a complete apply-and-rollback lifecycle within the journal bound", () => {
    // A plan whose complete lifecycle (2 entries per step on apply plus 2
    // per step on rollback) exceeds the OLD 256-entry bound must still leave
    // the journal READABLE afterwards; the bound is now 4 entries per step
    // and enforced before every append.
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(manyEntityOntology(30)),
        planOptions(),
      ),
    );
    assert.ok(
      plan.steps.length * 4 > 256,
      "fixture must exceed the old 256-entry bound",
    );
    const journal = makeJournal();
    const applyReport = expectOk<Record<string, unknown>>(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
    );
    assert.equal(applyReport.status, "applied");
    const rollbackReport = expectOk<Record<string, unknown>>(
      rollbackCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
    );
    assert.equal(rollbackReport.status, "rolled_back");
    assert.equal(journal.entries.length, plan.steps.length * 4);
    assert.ok(journal.entries.length <= MAX_JOURNAL_ENTRIES);
    // The journal must still be readable: a further rollback is a clean
    // no-op (this refused with a BOUNDS_EXCEEDED read failure before the
    // bound was resized and enforced).
    const again = expectOk<Record<string, unknown>>(
      rollbackCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: makeExecutor().port,
      } as unknown as Record<string, unknown>),
    );
    assert.deepEqual(again.rolled_back, []);
  });
});

// ---------------------------------------------------------------------------
// Fix round 3 regressions (HXO34 reviewer findings)
// ---------------------------------------------------------------------------

describe("OntologyDeploy fix round 3", () => {
  it("carries the compiled target RLS statement in forward payloads and the prior compiled statement in reverse payloads", () => {
    // The role-read policy is modified by a DOCUMENT-LEVEL access change
    // (a new role gaining the sensitivity group) with NO entity edit: the
    // prior policy can only be restored from the compiled prior statement,
    // which bakes in the document-level roles.
    const before = baseOntology();
    const after = baseOntology();
    (after.access as Record<string, unknown>).roles = {
      operator: ["general"],
      auditor: ["general"],
    };
    const plan = expectOk<OntologyDeployPlan>(
      planCall(decodeDoc(before), decodeDoc(after), planOptions()),
    );
    const modified = plan.steps.find(
      (step) =>
        step.kind === "rls_policy" && step.forward.change_kind === "modified",
    );
    assert.ok(modified !== undefined, "expected a modified RLS policy step");
    assert.equal(modified.forward.policy_name, "customer_role_read");
    const targetSql = modified.forward.target_sql;
    assert.equal(
      typeof targetSql,
      "string",
      "the forward payload must carry the complete generated target artefact",
    );
    assert.ok(
      String(targetSql).includes('CREATE POLICY "customer_role_read"'),
      "the target artefact must be the compiled CREATE POLICY statement",
    );
    assert.equal(modified.reverse.change_kind, "modified");
    const priorSql = modified.reverse.prior_sql;
    assert.equal(
      typeof priorSql,
      "string",
      "the reverse payload must carry the complete prior artefact (document-level context)",
    );
    assert.ok(String(priorSql).includes("'operator'"));
    assert.ok(
      !String(priorSql).includes("'auditor'"),
      "the prior statement must reflect the PRIOR document-level roles",
    );
    // Removals restore the full prior statement too.
    const removalPlan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(twoEntityOntology()),
        decodeDoc(prunedOntology()),
        planOptions(),
      ),
    );
    const removedRls = removalPlan.steps.find(
      (step) =>
        step.kind === "rls_policy" && step.forward.change_kind === "removed",
    );
    assert.ok(removedRls !== undefined, "expected a removed RLS policy step");
    assert.equal(removedRls.reverse.change_kind, "added");
    assert.ok(
      String(removedRls.reverse.prior_sql).includes(
        'CREATE POLICY "beta_role_read"',
      ),
      "a removed policy's reverse payload must carry the prior compiled statement",
    );
  });

  it("carries the compiled target tool descriptor in MCP forward payloads and the prior descriptor in reverse payloads", () => {
    // Added tool: the forward payload must carry the full compiled descriptor.
    const addedPlan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const addedTool = addedPlan.steps.find(
      (step) =>
        step.kind === "mcp_tool" && step.forward.change_kind === "added",
    );
    assert.ok(addedTool !== undefined, "expected an added MCP tool step");
    assert.equal(addedTool.forward.name, "read_order");
    const targetTool = addedTool.forward.target_tool as
      | { name: string }
      | undefined;
    assert.ok(
      typeof targetTool === "object" && targetTool !== null,
      "the forward payload must carry the complete generated target artefact",
    );
    assert.equal(targetTool?.name, "read_order");
    // Removed tool: the reverse payload must carry the full prior descriptor.
    const removalPlan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(twoEntityOntology()),
        decodeDoc(prunedOntology()),
        planOptions(),
      ),
    );
    const removedTool = removalPlan.steps.find(
      (step) =>
        step.kind === "mcp_tool" && step.forward.change_kind === "removed",
    );
    assert.ok(removedTool !== undefined, "expected a removed MCP tool step");
    assert.equal(removedTool.reverse.change_kind, "added");
    const priorTool = removedTool.reverse.prior_tool as
      | { name: string }
      | undefined;
    assert.ok(
      typeof priorTool === "object" && priorTool !== null,
      "the reverse payload must carry the complete prior artefact",
    );
    assert.equal(priorTool?.name, "read_beta");
  });

  it("refuses step payloads exceeding the aggregate node budget before decoding completes", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    // 1 wrapper + 1 array + 256 inner arrays + 256*64 empty arrays = 16,642
    // nodes (above MAX_STEP_DECODE_NODES) yet under MAX_STEP_CONTENT_BYTES —
    // only the aggregate node budget can refuse it.
    const hostile = Array.from({ length: 256 }, () =>
      Array.from({ length: 64 }, () => []),
    );
    const hostilePlan = JSON.parse(JSON.stringify(plan)) as Record<
      string,
      unknown
    >;
    (hostilePlan.steps as Record<string, unknown>[])[0].forward = {
      a: hostile,
    };
    const executor = makeExecutor();
    const result = applyCall(hostilePlan, {
      isProxy,
      digest: sha256,
      journal: makeJournal().port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    const error = expectErr(result, "BOUNDS_EXCEEDED");
    assert.match(error.message, /node budget/);
    assert.equal(executor.calls.length, 0);
  });

  it("refuses step payloads exceeding the aggregate byte budget during decode", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    // 256 bounded strings x 258 serialised characters overruns the byte
    // budget DURING decode, long before the serialised-size check.
    const hostile = Array.from({ length: 256 }, () => "x".repeat(256));
    const hostilePlan = JSON.parse(JSON.stringify(plan)) as Record<
      string,
      unknown
    >;
    (hostilePlan.steps as Record<string, unknown>[])[0].forward = {
      a: hostile,
    };
    const executor = makeExecutor();
    const result = applyCall(hostilePlan, {
      isProxy,
      digest: sha256,
      journal: makeJournal().port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    const error = expectErr(result, "BOUNDS_EXCEEDED");
    assert.match(error.message, /aggregate byte budget/);
    assert.equal(executor.calls.length, 0);
  });

  it("refuses an oversized sparse journal before walking its descriptors", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    // A dense MAX_JOURNAL_ENTRIES prefix extended past the bound: the holes
    // used to be found by the unbounded sparse scan first (MALFORMED_ONTOLOGY)
    // — the length bound must be enforced BEFORE the scan (BOUNDS_EXCEEDED).
    const entry: DeployJournalEntry = {
      deployment_id: plan.deployment_id,
      plan_digest: plan.plan_digest,
      step_index: 0,
      step_id: plan.steps[0].step_id,
      status: "started",
    };
    const oversized: unknown[] = Array.from(
      { length: MAX_JOURNAL_ENTRIES },
      () => entry,
    );
    oversized.length = MAX_JOURNAL_ENTRIES + 2;
    const executor = makeExecutor();
    const result = applyCall(plan, {
      isProxy,
      digest: sha256,
      journal: { read: () => oversized, append: () => undefined },
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    const error = expectErr(result, "BOUNDS_EXCEEDED");
    assert.match(error.message, /MAX_JOURNAL_ENTRIES/);
    assert.equal(executor.calls.length, 0);
  });

  it("refuses a reverse entry that does not start at the highest completed step", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    assert.ok(plan.steps.length >= 2, "fixture must have at least 2 steps");
    // Full forward apply, then a rollback `started` for step 0: even though
    // later steps are completed, the rollback must start at the HIGHEST
    // completed step — otherwise rollback would append higher indexes after
    // step 0 and leave a journal a later invocation rejects as out of order.
    const journalEntries: DeployJournalEntry[] = [
      ...plan.steps.flatMap((step, index) => [
        {
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: index,
          step_id: step.step_id,
          status: "started" as const,
          phase: "forward" as const,
        },
        {
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: index,
          step_id: step.step_id,
          status: "completed" as const,
          phase: "forward" as const,
        },
      ]),
      {
        deployment_id: plan.deployment_id,
        plan_digest: plan.plan_digest,
        step_index: 0,
        step_id: plan.steps[0].step_id,
        status: "started" as const,
        phase: "reverse" as const,
      },
    ];
    const executor = makeExecutor();
    const result = rollbackCall(plan, {
      isProxy,
      digest: sha256,
      journal: makeJournal(journalEntries).port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    const error = expectErr(result, "MALFORMED_ONTOLOGY");
    assert.match(error.message, /highest completed step/);
    assert.equal(executor.calls.length, 0);
  });

  it("refuses rollback journals that skip an index between completed reverse steps", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    assert.ok(plan.steps.length >= 3, "fixture must have at least 3 steps");
    const lastIndex = plan.steps.length - 1;
    const reverseEntry = (
      index: number,
      status: DeployJournalEntry["status"],
    ): DeployJournalEntry => ({
      deployment_id: plan.deployment_id,
      plan_digest: plan.plan_digest,
      step_index: index,
      step_id: plan.steps[index].step_id,
      status,
      phase: "reverse",
    });
    const journalEntries: DeployJournalEntry[] = [
      ...plan.steps.flatMap((step, index) => [
        {
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: index,
          step_id: step.step_id,
          status: "started" as const,
          phase: "forward" as const,
        },
        {
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: index,
          step_id: step.step_id,
          status: "completed" as const,
          phase: "forward" as const,
        },
      ]),
      reverseEntry(lastIndex, "started"),
      reverseEntry(lastIndex, "completed"),
      // Skips lastIndex - 1 entirely.
      reverseEntry(0, "started"),
    ];
    const executor = makeExecutor();
    const result = rollbackCall(plan, {
      isProxy,
      digest: sha256,
      journal: makeJournal(journalEntries).port,
      executor: executor.port,
    } as unknown as Record<string, unknown>);
    const error = expectErr(result, "MALFORMED_ONTOLOGY");
    assert.match(error.message, /contiguously downward/);
    assert.equal(executor.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// HXO34b: dependency order, rolled-back journals, bounds, enum inverse
// ---------------------------------------------------------------------------

describe("OntologyDeploy HXO34b", () => {
  const opts = (
    journal: DeployJournalPort,
    executor: DeployStepExecutorPort,
  ): Record<string, unknown> => ({
    isProxy,
    digest: sha256,
    journal,
    executor,
  });

  it("orders a prune so policy removals precede the table drop and rollback recreates the table before its policy", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(twoEntityOntology()),
        decodeDoc(prunedOntology()),
        planOptions(),
      ),
    );
    const dropEntity = plan.steps.findIndex(
      (s) => s.forward.change_kind === "drop_entity",
    );
    const policyRemovals = plan.steps
      .map((s, i) => ({ s, i }))
      .filter(
        ({ s }) => s.kind === "rls_policy" && /:removed$/.test(s.step_id),
      );
    assert.ok(dropEntity >= 0 && policyRemovals.length > 0);
    for (const { i } of policyRemovals) {
      assert.ok(
        i < dropEntity,
        "policy removal must run before the table drop",
      );
    }
    const journal = makeJournal();
    const forward = makeExecutor();
    expectOk(applyCall(plan, opts(journal.port, forward.port)));
    const back = makeExecutor();
    expectOk(rollbackCall(plan, opts(journal.port, back.port)));
    const order = back.calls.map((c) => c.step_id);
    const recreate = order.indexOf(plan.steps[dropEntity].step_id);
    for (const { s } of policyRemovals) {
      assert.ok(
        recreate < order.indexOf(s.step_id),
        "rollback must recreate the table before restoring its policies",
      );
    }
  });

  it("refuses apply once rollback entries exist and executes nothing", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal();
    expectOk(applyCall(plan, opts(journal.port, makeExecutor().port)));
    expectOk(rollbackCall(plan, opts(journal.port, makeExecutor().port)));
    const length = journal.entries.length;
    const again = makeExecutor();
    const result = applyCall(plan, opts(journal.port, again.port));
    const error = expectErr(result, "MALFORMED_ONTOLOGY");
    assert.match(error.message, /rollback entries/);
    assert.equal(again.calls.length, 0);
    assert.equal(journal.entries.length, length);
  });

  it("rolls back a step left at started, in reverse, and does not skip it", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal();
    const entry = (
      i: number,
      status: "started" | "completed",
    ): DeployJournalEntry => ({
      deployment_id: plan.deployment_id,
      plan_digest: plan.plan_digest,
      step_index: i,
      step_id: plan.steps[i].step_id,
      status,
      phase: "forward",
    });
    journal.entries.push(entry(0, "started"));
    const back = makeExecutor();
    const report = expectOk<Record<string, unknown>>(
      rollbackCall(plan, opts(journal.port, back.port)),
    );
    assert.deepEqual(report.rolled_back, [plan.steps[0].step_id]);
    assert.deepEqual(back.calls, [
      { step_id: plan.steps[0].step_id, direction: "reverse" },
    ]);
  });

  it("accepts a journal longer than 512 entries when a step was retried many times", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal();
    for (let n = 0; n < 300; n++) {
      for (const status of ["started", "failed"] as const) {
        journal.entries.push({
          deployment_id: plan.deployment_id,
          plan_digest: plan.plan_digest,
          step_index: 0,
          step_id: plan.steps[0].step_id,
          status,
          phase: "forward",
        });
      }
    }
    assert.ok(journal.entries.length > 512);
    assert.ok(journal.entries.length < MAX_JOURNAL_ENTRIES);
    const exec = makeExecutor();
    expectOk(applyCall(plan, opts(journal.port, exec.port)));
    assert.equal(exec.calls.length, plan.steps.length);
    assert.ok(journal.entries.length <= MAX_JOURNAL_ENTRIES);
  });

  it("refuses rollback before appending when the journal cannot hold the step's started and terminal entries", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(grownOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal();
    const forward = (status: "started" | "failed"): DeployJournalEntry => ({
      deployment_id: plan.deployment_id,
      plan_digest: plan.plan_digest,
      step_index: 0,
      step_id: plan.steps[0].step_id,
      status,
      phase: "forward",
    });
    for (let n = 0; n < (MAX_JOURNAL_ENTRIES - 2) / 2; n++) {
      journal.entries.push(forward("started"), forward("failed"));
    }
    journal.entries.push(forward("started"));
    assert.equal(journal.entries.length, MAX_JOURNAL_ENTRIES - 1);
    const back = makeExecutor();
    const result = rollbackCall(plan, opts(journal.port, back.port));
    expectErr(result, "BOUNDS_EXCEEDED");
    assert.equal(back.calls.length, 0);
    assert.equal(journal.entries.length, MAX_JOURNAL_ENTRIES - 1);
  });

  it("inverts add_enum_value as restore_enum_values carrying the prior values", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(enumOntology(["draft"])),
        decodeDoc(enumOntology(["draft", "live"])),
        planOptions(),
      ),
    );
    const step = plan.steps.find(
      (s) => s.forward.change_kind === "add_enum_value",
    );
    assert.ok(step !== undefined);
    assert.equal(step.reverse.change_kind, "restore_enum_values");
    assert.deepEqual(step.reverse.prior_enum_values, ["draft"]);
  });
});

// ---------------------------------------------------------------------------
// Order of a table's two row-level policies
// ---------------------------------------------------------------------------

describe("ontology deploy — order of a table's row-level policies", () => {
  const rlsIds = (plan: OntologyDeployPlan, change: string): string[] =>
    plan.steps
      .filter(
        (step) =>
          step.kind === "rls_policy" && step.forward.change_kind === change,
      )
      .map((step) => step.step_id);
  const positionOf = (ids: string[], needle: string): number =>
    ids.findIndex((id) => id.includes(`:${needle}:`));

  it("plans the tenant policy before the read policy of every added table", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(twoEntityOntology()),
        planOptions(),
      ),
    );
    const ids = rlsIds(plan, "added");
    for (const table of ["alpha", "beta"]) {
      const tenant = positionOf(ids, `${table}_tenant_isolation`);
      const role = positionOf(ids, `${table}_role_read`);
      assert.ok(tenant >= 0 && role >= 0, `both policies of ${table} planned`);
      assert.ok(tenant < role, `${table}: tenant policy before read policy`);
    }
  });

  it("plans the read policy before the tenant policy of every removed table", () => {
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(twoEntityOntology()),
        decodeDoc(baseOntology()),
        planOptions(),
      ),
    );
    const ids = rlsIds(plan, "removed");
    for (const table of ["alpha", "beta"]) {
      const tenant = positionOf(ids, `${table}_tenant_isolation`);
      const role = positionOf(ids, `${table}_role_read`);
      assert.ok(tenant >= 0 && role >= 0, `both policies of ${table} planned`);
      assert.ok(role < tenant, `${table}: read policy before tenant policy`);
    }
  });

  it("rolls back through the real path: read policy before tenant policy for added tables, tenant policy before read policy for dropped ones", () => {
    // Customer is dropped; Alpha and Beta are added.
    const plan = expectOk<OntologyDeployPlan>(
      planCall(
        decodeDoc(baseOntology()),
        decodeDoc(twoEntityOntology()),
        planOptions(),
      ),
    );
    const journal = makeJournal();
    expectOk(
      applyCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: makeExecutor().port,
      }),
    );
    const back = makeExecutor();
    const report = expectOk<{ rolled_back: string[] }>(
      rollbackCall(plan, {
        isProxy,
        digest: sha256,
        journal: journal.port,
        executor: back.port,
      }),
    );
    const order = back.calls.map((call) => call.step_id);
    assert.deepEqual(report.rolled_back, order);
    assert.ok(back.calls.every((call) => call.direction === "reverse"));
    const at = (name: string): number =>
      order.findIndex((id) => id.includes(`:rls_policy:${name}:`));
    for (const table of ["alpha", "beta"]) {
      const role = at(`${table}_role_read`);
      const tenant = at(`${table}_tenant_isolation`);
      assert.ok(role >= 0 && tenant >= 0, `${table}: both policies reversed`);
      assert.ok(role < tenant, `${table}: added read policy undone first`);
      const step = plan.steps.find((s) => s.step_id === order[role]);
      assert.equal(step?.reverse.change_kind, "removed");
    }
    const customerTenant = at("customer_tenant_isolation");
    const customerRole = at("customer_role_read");
    assert.ok(customerTenant >= 0 && customerRole >= 0);
    assert.ok(
      customerTenant < customerRole,
      "dropped table: tenant policy recreated before its read policy",
    );
    const recreated = plan.steps.find(
      (s) => s.step_id === order[customerTenant],
    );
    assert.equal(recreated?.reverse.change_kind, "added");
  });

  it("orders the two policies of one table when both are modified", () => {
    const before = baseOntology();
    const after = baseOntology();
    after.access = {
      roles: { operator: ["general"] },
      claim_mapping: { tenant_claim: "org_id", role_claim: "user_role" },
    };
    const plan = expectOk<OntologyDeployPlan>(
      planCall(decodeDoc(before), decodeDoc(after), planOptions()),
    );
    const ids = rlsIds(plan, "modified");
    assert.equal(ids.length, 2);
    const tenant = positionOf(ids, "customer_tenant_isolation");
    const role = positionOf(ids, "customer_role_read");
    assert.ok(tenant >= 0 && role >= 0);
    assert.ok(tenant < role, "modified: tenant policy before read policy");
  });

  it("keeps the plan digest stable across runs", () => {
    const run = (): string =>
      expectOk<OntologyDeployPlan>(
        planCall(
          decodeDoc(baseOntology()),
          decodeDoc(twoEntityOntology()),
          planOptions(),
        ),
      ).plan_digest;
    assert.equal(run(), run());
  });
});
