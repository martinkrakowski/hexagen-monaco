// packages/mcp-server/__tests__/application/list-transactions-tool.test.ts
//
// Unit tests for ListTransactionsToolUseCase: pagination bounds and defaults,
// status forwarding, and typed refusals for non-plain input, invalid filters,
// out-of-range paging, and a missing, throwing, or non-array port.

import { describe, expect, it } from "vitest";
import type { TransactionManagerPort } from "@hexagen/transaction-system";
import type { ListTransactionsToolInput } from "../../src/application/ports/in/list-transactions-tool.port.js";
import {
  ListTransactionsToolUseCase,
  DEFAULT_LIST_LIMIT,
} from "../../src/application/use-cases/list-transactions-tool.use-case.js";
import type { Transaction } from "@hexagen/transaction-system";

function makeManager(
  list: (status?: string) => unknown,
): TransactionManagerPort {
  return { list } as unknown as TransactionManagerPort;
}

const ITEMS: Transaction[] = Array.from({ length: 120 }, (_, i) => ({
  id: `tx-${i}`,
})) as unknown as Transaction[];

describe("ListTransactionsToolUseCase", () => {
  it("applies_default_limit_offset_and_reports_total", async () => {
    const useCase = new ListTransactionsToolUseCase(makeManager(() => ITEMS));
    const result = await useCase.execute({});
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.transactions).toHaveLength(50);
    expect(result.value.count).toBe(50);
    expect(result.value.total).toBe(120);
    expect(result.value.limit).toBe(50);
    expect(result.value.offset).toBe(0);
  });

  it("slices_the_requested_page_within_bounds", async () => {
    const useCase = new ListTransactionsToolUseCase(makeManager(() => ITEMS));
    const result = await useCase.execute({ limit: 10, offset: 115 });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.count).toBe(5);
    expect(result.value.total).toBe(120);
    expect(result.value.limit).toBe(10);
    expect(result.value.offset).toBe(115);
    expect(result.value.transactions).toHaveLength(5);
    expect(
      result.value.transactions.map((transaction) => transaction.id),
    ).toEqual(["tx-115", "tx-116", "tx-117", "tx-118", "tx-119"]);
  });

  it("forwards_the_validated_status_to_the_port", async () => {
    let seen: unknown;
    const useCase = new ListTransactionsToolUseCase(
      makeManager((status) => {
        seen = status;
        return [];
      }),
    );
    const result = await useCase.execute({ status: "pending" });
    expect(result.success).toBe(true);
    expect(seen).toBe("pending");
    expect(result.success && result.value.filtered_by_status).toBe("pending");
  });

  it("ignores_inherited_status_limit_and_offset_values", async () => {
    const useCase = new ListTransactionsToolUseCase(
      makeManager((seenStatus) => {
        expect(seenStatus).toBeUndefined();
        return ITEMS;
      }),
    );
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.status = "pending";
    proto.limit = 10;
    proto.offset = 5;
    try {
      const result = await useCase.execute({} as never);
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.value.limit).toBe(DEFAULT_LIST_LIMIT);
      expect(result.value.offset).toBe(0);
      expect(result.value.filtered_by_status).toBeUndefined();
      expect(result.value.total).toBe(120);
    } finally {
      delete proto.status;
      delete proto.limit;
      delete proto.offset;
    }
  });

  it("refuses_non_plain_object_null_and_throwing_getter_input", async () => {
    const useCase = new ListTransactionsToolUseCase(makeManager(() => []));
    for (const bad of [null, 42, "x", [], { length: 0 }]) {
      const result = await useCase.execute(bad as never);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toBeInstanceOf(Error);
    }
    const accessor = { status: "pending" };
    Object.defineProperty(accessor, "limit", {
      get() {
        throw new Error("getter invoked");
      },
      enumerable: true,
    });
    // Deliberately bypassing the input type: the accessor's throwing getter is
    // what the use case must surface as a typed error, not a type-level failure.
    const result = await useCase.execute(
      accessor as unknown as ListTransactionsToolInput,
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBeInstanceOf(Error);
  });

  it("refuses_non_enumerable_getter_fields_without_invoking_them", async () => {
    const useCase = new ListTransactionsToolUseCase(makeManager(() => []));
    for (const field of ["status", "limit", "offset"] as const) {
      let getterCalls = 0;
      const input: Record<string, unknown> = {};
      Object.defineProperty(input, field, {
        get() {
          getterCalls += 1;
          return field === "status" ? "pending" : 1;
        },
        enumerable: false,
      });
      const result = await useCase.execute(input as never);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toBeInstanceOf(Error);
      expect(getterCalls).toBe(0);
    }
  });

  it("refuses_invalid_status_filter", async () => {
    const useCase = new ListTransactionsToolUseCase(makeManager(() => ITEMS));
    for (const status of ["failed", "unknown", "", 42, null]) {
      const result = await useCase.execute({ status } as never);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toBeInstanceOf(Error);
    }
  });

  it("refuses_out_of_range_or_non_integer_limit", async () => {
    const useCase = new ListTransactionsToolUseCase(makeManager(() => ITEMS));
    for (const limit of [0, -1, 101, 1.5, NaN, Infinity, "10", null]) {
      const result = await useCase.execute({ limit } as never);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toBeInstanceOf(Error);
    }
  });

  it("refuses_out_of_range_or_non_integer_offset", async () => {
    const useCase = new ListTransactionsToolUseCase(makeManager(() => ITEMS));
    for (const offset of [-1, 10001, 0.5, NaN, Infinity, "0", null]) {
      const result = await useCase.execute({ offset } as never);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toBeInstanceOf(Error);
    }
  });

  it("refuses_missing_or_throwing_list_port_method_and_non_array_result", async () => {
    const missing = new ListTransactionsToolUseCase({} as never);
    const missingResult = await missing.execute({});
    expect(missingResult.success).toBe(false);
    if (!missingResult.success) {
      expect(missingResult.error).toBeInstanceOf(Error);
    }

    const throwing = new ListTransactionsToolUseCase(
      makeManager(() => {
        throw "boom";
      }),
    );
    const throwingResult = await throwing.execute({});
    expect(throwingResult.success).toBe(false);
    if (!throwingResult.success) {
      expect(throwingResult.error).toBeInstanceOf(Error);
      const thrown = throwingResult.error as Error;
      expect(thrown.message).toBe("boom");
    }

    const nonArray = new ListTransactionsToolUseCase(makeManager(() => "nope"));
    const nonArrayResult = await nonArray.execute({});
    expect(nonArrayResult.success).toBe(false);
    if (!nonArrayResult.success) {
      expect(nonArrayResult.error).toBeInstanceOf(Error);
    }
  });
});
