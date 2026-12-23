import { describe, it, expect, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { UserSecretVaultPort } from "@hexagen/web-driver";

const fetchWithCsrf = vi.hoisted(() =>
  vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/csrf-fetch", () => ({ fetchWithCsrf }));

import { useCloudLLM } from "../hooks/useCloudLlm";

describe("useCloudLLM request body", () => {
  it("does not include the stored key", async () => {
    fetchWithCsrf.mockResolvedValue(
      new Response(JSON.stringify({ error: "stop here" }), { status: 400 }),
    );
    const vault = {
      retrieve: async () => ({ success: true, value: "stored-value" }),
    } as unknown as UserSecretVaultPort;

    const { result } = renderHook(() => useCloudLLM());
    act(() => result.current.setVault(vault));
    await act(() =>
      result.current.sendMessage("hi", { provider: "openai", model: "m" }),
    );

    expect(fetchWithCsrf).toHaveBeenCalledTimes(1);
    const sent = String(fetchWithCsrf.mock.calls[0][1].body);
    expect(sent).not.toContain("stored-value");
    expect(JSON.parse(sent)).not.toHaveProperty("apiKey");
  });
});
