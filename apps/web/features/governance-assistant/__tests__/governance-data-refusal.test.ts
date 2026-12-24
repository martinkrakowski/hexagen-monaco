import { describe, it, vi, afterEach } from "vitest";
import assert from "node:assert/strict";
import { renderHook, act } from "@testing-library/react";
import { useGovernanceData } from "../hooks/useGovernanceData";

const MESSAGE =
  "You've reached the free-tier daily limit of 30 chat messages. It resets at midnight UTC.";

describe("useGovernanceData — a refused suggestion request", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows the message and keeps the violations and status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const refused = url.includes("suggestions");
        const body = refused
          ? { error: MESSAGE }
          : url.includes("violations")
            ? { violations: [{ id: "v1" }] }
            : { status: [{ context: "orders" }] };
        return {
          ok: !refused,
          status: refused ? 429 : 200,
          headers: new Headers(),
          json: async () => body,
          clone() {
            return this;
          },
        };
      }),
    );

    const { result } = renderHook(() => useGovernanceData());
    await act(async () => {
      await result.current.refresh("system: x");
    });

    assert.equal(result.current.error, MESSAGE);
    assert.equal(result.current.data.violations.length, 1);
    assert.equal(result.current.data.portAdapterStatus.length, 1);
    assert.deepEqual(result.current.data.suggestions, []);
  });
});
