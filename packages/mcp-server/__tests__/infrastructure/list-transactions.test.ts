// packages/mcp-server/__tests__/infrastructure/list-transactions.test.ts
//
// Unit tests for the hexagen_list_transactions tool handler: handler-level
// argument validation refuses non-plain args, invalid status filters, and
// out-of-range paging without invoking the use case; valid args are forwarded.

import { describe, expect, it, vi } from "vitest";
import { listTransactionsTool } from "../../src/infrastructure/adapters/tools/list-transactions.js";
import type { MCPServerAdapterDependencies } from "../../src/infrastructure/adapters/tools/mcp-server.types.js";

function makeDeps(): {
  deps: MCPServerAdapterDependencies;
  execute: ReturnType<typeof vi.fn>;
} {
  const execute = vi.fn(async () => ({
    success: true as const,
    value: {
      transactions: [],
      count: 0,
      total: 0,
      limit: 50,
      offset: 0,
    },
  }));
  return {
    deps: {
      listTransactionsToolUseCase: { execute },
    } as unknown as MCPServerAdapterDependencies,
    execute,
  };
}

describe("listTransactionsTool.handler", () => {
  it("handler_refuses_non_plain_args_null_and_throwing_getters", async () => {
    for (const bad of [
      null,
      undefined,
      42,
      "x",
      [],
      { length: 0 },
      Object.create({ notPlain: true }) as object,
    ]) {
      const { deps, execute } = makeDeps();
      const response = await listTransactionsTool.handler(bad, deps);
      expect(response.isError).toBe(true);
      expect(response.content[0]?.type).toBe("text");
      expect(typeof response.content[0]?.text).toBe("string");
      expect(execute).not.toHaveBeenCalled();
    }
    const { deps, execute } = makeDeps();
    const accessor = { status: "pending" };
    Object.defineProperty(accessor, "limit", {
      get() {
        throw new Error("getter invoked");
      },
      enumerable: true,
    });
    const response = await listTransactionsTool.handler(accessor, deps);
    expect(response.isError).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it("handler_refuses_non_enumerable_getter_fields_without_invoking_them", async () => {
    for (const field of ["status", "limit", "offset"] as const) {
      const { deps, execute } = makeDeps();
      let getterCalls = 0;
      const args: Record<string, unknown> = {};
      Object.defineProperty(args, field, {
        get() {
          getterCalls += 1;
          return field === "status" ? "pending" : 1;
        },
        enumerable: false,
      });
      const response = await listTransactionsTool.handler(args, deps);
      expect(response.isError).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(getterCalls).toBe(0);
    }
  });

  it("handler_ignores_inherited_status_limit_and_offset_values", async () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.status = "pending";
    proto.limit = 10;
    proto.offset = 5;
    try {
      const { deps, execute } = makeDeps();
      const response = await listTransactionsTool.handler({}, deps);
      expect(response.isError).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledWith({
        status: undefined,
        limit: undefined,
        offset: undefined,
      });
    } finally {
      delete proto.status;
      delete proto.limit;
      delete proto.offset;
    }
  });

  it("handler_refuses_invalid_status_and_pagination_bounds", async () => {
    for (const args of [
      { status: "failed" },
      { status: "unknown" },
      { status: 42 },
      { limit: 0 },
      { limit: 101 },
      { limit: 1.5 },
      { offset: -1 },
      { offset: 10001 },
      { offset: 0.5 },
    ]) {
      const { deps, execute } = makeDeps();
      const response = await listTransactionsTool.handler(args, deps);
      expect(response.isError).toBe(true);
      expect(typeof response.content[0]?.text).toBe("string");
      expect(execute).not.toHaveBeenCalled();
    }
  });

  it("forwards_status_limit_and_offset_to_the_use_case", async () => {
    const { deps, execute } = makeDeps();
    const response = await listTransactionsTool.handler(
      { status: "committed", limit: 10, offset: 20 },
      deps,
    );
    expect(response.isError).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({
      status: "committed",
      limit: 10,
      offset: 20,
    });
  });

  it("forwards_omitted_paging_arguments_unchanged", async () => {
    const { deps, execute } = makeDeps();
    const response = await listTransactionsTool.handler(
      { status: "rolled_back" },
      deps,
    );
    expect(response.isError).toBeUndefined();
    expect(execute).toHaveBeenCalledWith({
      status: "rolled_back",
      limit: undefined,
      offset: undefined,
    });
  });
});
