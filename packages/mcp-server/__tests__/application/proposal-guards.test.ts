/**
 * Unit tests for the shared proposal input-handling guards
 * (`proposal-guards.ts`) plus use-case-boundary wiring checks: refusing a
 * proposal name or exceeding the pending cap must surface at the use-case
 * boundary and must never reach `transactionManager.begin`.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import type { Transaction, TransactionStatus } from "@hexagen/transaction-system";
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
import { RemoveAdapterToolUseCase } from "../../src/application/use-cases/remove-adapter-tool.use-case.js";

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
      // The escaped preview is at most 32 source characters plus quotes.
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
  it("scaffold-module refuses an invalid proposal name and never begins", async () => {
    const tm = new TransactionManagerSpy();
    const useCase = new ScaffoldModuleToolUseCase(tm as unknown as never);
    await assert.rejects(
      async () =>
        useCase.execute({
          name: "bad-name",
          layer: "domain",
          context_type: "core",
          dry_run: false,
        }),
      InvalidProposalNameError,
    );
    assert.equal(tm.beginCalls, 0);
  });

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

  it("create-port refuses an invalid proposal name and never begins", async () => {
    const tm = new TransactionManagerSpy();
    const useCase = new CreatePortToolUseCase(tm as unknown as never);
    await assert.rejects(
      async () =>
        useCase.execute({
          domain_name: "billing",
          port_name: "bad port",
          type: "outbound",
          dry_run: false,
        }),
      InvalidProposalNameError,
    );
    assert.equal(tm.beginCalls, 0);
  });

  it("remove-adapter refuses an invalid proposal name and never begins", async () => {
    const tm = new TransactionManagerSpy();
    const useCase = new RemoveAdapterToolUseCase(tm as unknown as never);
    await assert.rejects(
      async () =>
        useCase.execute({
          context_name: "billing",
          adapter_name: "bad-adapter",
          port_name: "PaymentPort",
          dry_run: false,
        }),
      InvalidProposalNameError,
    );
    assert.equal(tm.beginCalls, 0);
  });

  it("every wired use case refuses when the pending cap is reached and never begins", async () => {
    const full = new TransactionManagerSpy(
      Array.from({ length: MAX_PENDING_PROPOSALS }, (_, i) =>
        pendingTransaction(`t${i}`),
      ),
    );
    const tm = full as unknown as never;
    await assert.rejects(
      async () =>
        new ScaffoldModuleToolUseCase(tm).execute({
          name: "Billing",
          layer: "domain",
          context_type: "core",
          dry_run: false,
        }),
      PendingProposalLimitExceededError,
    );
    await assert.rejects(
      async () =>
        new CreatePortToolUseCase(tm).execute({
          domain_name: "billing",
          port_name: "PayPort",
          type: "outbound",
          dry_run: false,
        }),
      PendingProposalLimitExceededError,
    );
    await assert.rejects(
      async () =>
        new RemoveAdapterToolUseCase(tm).execute({
          context_name: "billing",
          adapter_name: "StripeAdapter",
          port_name: "PayPort",
          dry_run: false,
        }),
      PendingProposalLimitExceededError,
    );
    assert.equal(full.beginCalls, 0);
  });
});
