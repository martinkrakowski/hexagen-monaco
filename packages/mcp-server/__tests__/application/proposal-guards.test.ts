/**
 * Unit tests for the shared proposal input-handling guards
 * (`proposal-guards.ts`) plus use-case-boundary wiring checks: refusing a
 * proposal name or exceeding the pending cap must surface at the use-case
 * boundary and must never reach `transactionManager.begin`.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import type {
  Transaction,
  TransactionStatus,
} from "@hexagen/transaction-system";
import {
  MAX_PENDING_PROPOSALS,
  SAFE_PROPOSAL_IDENTIFIER_PATTERN,
  InvalidProposalNameError,
  PendingProposalLimitExceededError,
  ProposalTransactionPortError,
  assertPendingProposalCapacity,
  assertSafeProposalIdentifier,
} from "../../src/application/proposal-guards.js";
import { ScaffoldModuleToolUseCase } from "../../src/application/use-cases/scaffold-module-tool.use-case.js";
import { CreatePortToolUseCase } from "../../src/application/use-cases/create-port-tool.use-case.js";
import { CreateAdapterToolUseCase } from "../../src/application/use-cases/create-adapter-tool.use-case.js";
import { CreateContextToolUseCase } from "../../src/application/use-cases/create-context-tool.use-case.js";
import { RemovePortToolUseCase } from "../../src/application/use-cases/remove-port-tool.use-case.js";
import { RemoveContextToolUseCase } from "../../src/application/use-cases/remove-context-tool.use-case.js";
import { RemoveAdapterToolUseCase } from "../../src/application/use-cases/remove-adapter-tool.use-case.js";
import { RemoveDependencyToolUseCase } from "../../src/application/use-cases/remove-dependency-tool.use-case.js";
import { AddDependencyToolUseCase } from "../../src/application/use-cases/add-dependency-tool.use-case.js";
import type { ManifestWritePort } from "../../src/application/ports/out/manifest-write.port.js";

/** Transaction manager spy that records every `begin` call. */
class TransactionManagerSpy {
  beginCalls = 0;
  private readonly pending: Transaction[];

  constructor(pending: Transaction[] = []) {
    this.pending = pending;
  }

  begin(): Transaction {
    this.beginCalls += 1;
    throw new Error("begin must never be reached by a refusal path");
  }

  list(status?: TransactionStatus): Transaction[] {
    if (status === "pending") return this.pending;
    return [];
  }

  transition(): Transaction | null {
    return null;
  }

  get(): Transaction | null {
    return null;
  }
}

function pendingTransaction(id: string): Transaction {
  return {
    id,
    intentId: `intent:${id}`,
    status: "pending",
    metadata: {},
  } as unknown as Transaction;
}

describe("assertSafeProposalIdentifier", () => {
  it("refuses_invalid_proposal_identifiers_with_InvalidProposalNameError", () => {
    const invalid: Array<[string, string]> = [
      ["empty string", ""],
      ["whitespace only", "   "],
      ["starts with digit", "1alpha"],
      ["starts with underscore", "_alpha"],
      ["contains hyphen", "alpha-context"],
      ["contains slash", "alpha/context"],
      ["contains dot", "alpha.context"],
      ["contains space", "alpha context"],
      ["contains control character", "alpha\ncontext"],
      ["longer than 63 characters", "a".repeat(64)],
    ];
    for (const [title, value] of invalid) {
      assert.throws(
        () => assertSafeProposalIdentifier(value, "name"),
        InvalidProposalNameError,
        `expected refusal for ${title}`,
      );
    }
    assert.equal(
      SAFE_PROPOSAL_IDENTIFIER_PATTERN.test("Alpha_1"),
      true,
      "pattern accepts a safe identifier",
    );
  });

  it("refuses_a_trailing_line_terminator_the_end_anchor_would_tolerate", () => {
    // Without an explicit line-terminator refusal, `^...$` (no `m` flag)
    // still matches before a final line terminator, so these must be
    // refused explicitly.
    for (const value of ["Alpha\n", "Alpha\r", "Alpha\r\n", "Alpha\u2028"]) {
      assert.throws(
        () => assertSafeProposalIdentifier(value, "name"),
        InvalidProposalNameError,
        `expected refusal for trailing line terminator in ${JSON.stringify(value)}`,
      );
    }
  });

  it("refuses_non_string_or_null_proposal_names", () => {
    for (const value of [null, undefined, 42, true, {}, ["a"], Symbol("s")]) {
      assert.throws(
        () => assertSafeProposalIdentifier(value, "name"),
        InvalidProposalNameError,
        `expected refusal for ${typeof value}`,
      );
    }
  });

  it("bounds the echoed preview to 32 characters", () => {
    try {
      assertSafeProposalIdentifier("x".repeat(200), "name");
      assert.fail("expected InvalidProposalNameError");
    } catch (error) {
      assert.ok(error instanceof InvalidProposalNameError);
      // The escaped preview is at most 32 source characters plus quotes:
      // the message must contain the 32-character truncation and never a
      // longer run of the echoed value.
      assert.ok(error.message.includes("x".repeat(32)));
      assert.ok(!error.message.includes("x".repeat(33)));
      assert.ok(error.message.length < 200, "refusal message stays bounded");
    }
  });
});

describe("assertPendingProposalCapacity", () => {
  it("accepts a healthy transaction manager below the cap", () => {
    const tm = new TransactionManagerSpy();
    assertPendingProposalCapacity(tm as unknown as never);
    assertPendingProposalCapacity(
      new TransactionManagerSpy(
        Array.from({ length: MAX_PENDING_PROPOSALS - 1 }, (_, i) =>
          pendingTransaction(`t${i}`),
        ),
      ) as unknown as never,
    );
  });

  it("refuses_new_proposal_when_pending_count_reaches_cap", () => {
    const tm = new TransactionManagerSpy(
      Array.from({ length: MAX_PENDING_PROPOSALS }, (_, i) =>
        pendingTransaction(`t${i}`),
      ),
    );
    assert.throws(
      () => assertPendingProposalCapacity(tm as unknown as never),
      PendingProposalLimitExceededError,
      "exact boundary (=== cap) must be refused",
    );
    assert.equal(tm.beginCalls, 0);
  });

  it("refuses_missing_transaction_manager_or_missing_list_or_begin_method", () => {
    assert.throws(
      () => assertPendingProposalCapacity(null),
      ProposalTransactionPortError,
    );
    assert.throws(
      () => assertPendingProposalCapacity(undefined),
      ProposalTransactionPortError,
    );
    assert.throws(
      () => assertPendingProposalCapacity({} as never),
      ProposalTransactionPortError,
      "missing begin is refused",
    );
    assert.throws(
      () => assertPendingProposalCapacity({ begin: () => ({}) } as never),
      ProposalTransactionPortError,
      "missing list is refused",
    );
    assert.throws(
      () =>
        assertPendingProposalCapacity({
          begin: "not-a-function",
          list: () => [],
        } as never),
      ProposalTransactionPortError,
      "non-function begin is refused",
    );
    assert.throws(
      () =>
        assertPendingProposalCapacity({
          begin: () => ({}),
          list: "not-a-function",
        } as never),
      ProposalTransactionPortError,
      "non-function list is refused",
    );
  });

  it("refuses_non_array_from_transaction_manager_list", () => {
    for (const returned of [null, undefined, {}, 7, "pending"]) {
      const tm = new TransactionManagerSpy();
      (tm as unknown as { list: () => unknown }).list = () => returned;
      assert.throws(
        () => assertPendingProposalCapacity(tm as unknown as never),
        ProposalTransactionPortError,
        `expected refusal for ${String(returned)}`,
      );
      assert.equal(tm.beginCalls, 0);
    }
  });

  it("refuses_when_transaction_manager_list_throws", () => {
    const tm = new TransactionManagerSpy();
    (tm as unknown as { list: () => never }).list = () => {
      throw new Error("list exploded");
    };
    assert.throws(
      () => assertPendingProposalCapacity(tm as unknown as never),
      ProposalTransactionPortError,
    );
    assert.equal(tm.beginCalls, 0);
  });
});

describe("use-case boundary wiring", () => {
  /**
   * Every manifest-mutation use case that wires the proposal guards, with an
   * input its name rule refuses and an input its name rule accepts (which
   * must then reach the pending-cap guard on a full transaction manager).
   * Table-driven: removing the guard wiring from any use case fails both
   * rows' tests.
   */
  const manifestWriteStub = {
    async validateDependency() {
      return { success: true as const, value: { valid: true, errors: [] } };
    },
  } as unknown as ManifestWritePort;

  const WIRED_USE_CASES: Array<{
    title: string;
    make: (tm: never) => { execute: (input: never) => Promise<unknown> };
    invalidInput: Record<string, unknown>;
    invalidError: new (...args: never[]) => Error;
    validInput: Record<string, unknown>;
  }> = [
    {
      title: "scaffold-module",
      make: (tm) => new ScaffoldModuleToolUseCase(tm),
      invalidInput: { name: "bad-name", layer: "domain", context_type: "core" },
      invalidError: InvalidProposalNameError,
      validInput: { name: "Billing", layer: "domain", context_type: "core" },
    },
    {
      title: "create-port",
      make: (tm) => new CreatePortToolUseCase(tm),
      invalidInput: {
        domain_name: "billing",
        port_name: "bad port",
        type: "outbound",
      },
      invalidError: InvalidProposalNameError,
      validInput: {
        domain_name: "billing",
        port_name: "PayPort",
        type: "outbound",
      },
    },
    {
      title: "create-adapter",
      make: (tm) => new CreateAdapterToolUseCase(tm),
      invalidInput: {
        infrastructure_name: "bad name",
        port_name: "PayPort",
      },
      invalidError: InvalidProposalNameError,
      validInput: {
        infrastructure_name: "billing",
        port_name: "PayPort",
      },
    },
    {
      title: "remove-port",
      make: (tm) => new RemovePortToolUseCase(tm),
      invalidInput: {
        context_name: "alpha-context",
        port_name: "bad port",
        direction: "outbound",
      },
      invalidError: InvalidProposalNameError,
      validInput: {
        context_name: "alpha-context",
        port_name: "PayPort",
        direction: "outbound",
      },
    },
    {
      title: "remove-context",
      make: (tm) => new RemoveContextToolUseCase(tm),
      invalidInput: { context_name: "Bad_Name" },
      invalidError: InvalidProposalNameError,
      validInput: { context_name: "alpha-context" },
    },
    {
      title: "add-dependency",
      make: (tm) => new AddDependencyToolUseCase(manifestWriteStub, tm),
      invalidInput: { sourceModule: "bad name", targetModule: "Beta" },
      invalidError: InvalidProposalNameError,
      validInput: { sourceModule: "Alpha", targetModule: "Beta" },
    },
    {
      title: "create-context",
      make: (tm) => new CreateContextToolUseCase(tm),
      invalidInput: { name: "Invalid_Name", type: "core" },
      invalidError: Error,
      validInput: { name: "local-llm", type: "core" },
    },
    {
      title: "remove-dependency",
      make: (tm) => new RemoveDependencyToolUseCase(tm),
      invalidInput: { source_module: "bad name", target_module: "Beta" },
      invalidError: InvalidProposalNameError,
      validInput: { source_module: "Alpha", target_module: "Beta" },
    },
    {
      title: "remove-adapter",
      make: (tm) => new RemoveAdapterToolUseCase(tm),
      invalidInput: {
        context_name: "alpha-context",
        adapter_name: "bad-adapter",
        port_name: "PayPort",
      },
      invalidError: InvalidProposalNameError,
      validInput: {
        context_name: "alpha-context",
        adapter_name: "StripeAdapter",
        port_name: "PayPort",
      },
    },
  ];

  for (const row of WIRED_USE_CASES) {
    it(`${row.title} refuses an invalid proposal name and never begins`, async () => {
      const tm = new TransactionManagerSpy();
      const useCase = row.make(tm as unknown as never);
      await assert.rejects(
        async () =>
          useCase.execute({ ...row.invalidInput, dry_run: false } as never),
        row.invalidError,
      );
      assert.equal(tm.beginCalls, 0);
    });

    it(`${row.title} refuses when the pending cap is reached and never begins`, async () => {
      const full = new TransactionManagerSpy(
        Array.from({ length: MAX_PENDING_PROPOSALS }, (_, i) =>
          pendingTransaction(`t${i}`),
        ),
      );
      const useCase = row.make(full as unknown as never);
      await assert.rejects(
        async () =>
          useCase.execute({ ...row.validInput, dry_run: false } as never),
        PendingProposalLimitExceededError,
      );
      assert.equal(full.beginCalls, 0);
    });
  }

  it("scaffold-module refuses an invalid proposal name even on dry_run", async () => {
    const tm = new TransactionManagerSpy();
    const useCase = new ScaffoldModuleToolUseCase(tm as unknown as never);
    await assert.rejects(
      async () =>
        useCase.execute({
          name: "bad-name",
          layer: "domain",
          context_type: "core",
          dry_run: true,
        }),
      InvalidProposalNameError,
    );
    assert.equal(tm.beginCalls, 0);
  });

  it("remove-context accepts the kebab-case name create-context accepts", async () => {
    const tm = new TransactionManagerSpy();
    let beginCalls = 0;
    (tm as unknown as { begin: () => unknown }).begin = () => {
      beginCalls += 1;
      return { id: `t${beginCalls}` };
    };
    const useCase = new RemoveContextToolUseCase(tm as unknown as never);
    const result = await useCase.execute({
      context_name: "local-llm",
      dry_run: false,
    });
    assert.equal(result.pendingApproval, true);
    assert.equal(beginCalls, 1);
  });
});
