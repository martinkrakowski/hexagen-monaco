import { afterEach, describe, expect, it, vi } from "vitest";
import { FetchProviderProxyAdapter } from "../../../src/infrastructure/adapters/fetch-provider-proxy.adapter.js";

const request = {
  rawKey: "test-key",
  provider: "openai" as const,
  payload: {},
};
const MARKER = "upstream-detail-marker";
const adapter = new FetchProviderProxyAdapter();

async function errorOf(method: "proxy" | "streamProxy") {
  const result = await adapter[method](request);
  if (result.success || result.error.kind !== "provider_error") {
    throw new Error("expected a provider_error");
  }
  return result.error;
}

afterEach(() => vi.unstubAllGlobals());

const byStatus: Array<[number, RegExp]> = [
  [400, /rejected the request/],
  [401, /rejected the API key/],
  [403, /refused access/],
  [404, /not found/],
  [413, /too large/],
  [429, /rate limit/],
  [500, /unavailable/],
  [503, /unavailable/],
  [418, /could not complete/],
];

describe.each(["proxy", "streamProxy"] as const)(
  "FetchProviderProxyAdapter.%s errors",
  (method) => {
    it.each(byStatus)(
      "status %i gives a fixed message and keeps the status",
      async (status, message) => {
        vi.stubGlobal("fetch", async () => new Response(MARKER, { status }));
        const error = await errorOf(method);
        expect(error.statusCode).toBe(status);
        expect(error.message).toMatch(message);
        expect(error.message).not.toContain(MARKER);
      },
    );

    it("gives a fixed message when the provider cannot be reached", async () => {
      vi.stubGlobal("fetch", async () => {
        throw new TypeError(MARKER);
      });
      const error = await errorOf(method);
      expect(error.statusCode).toBe(502);
      expect(error.message).toBe("Could not reach the model provider");
    });

    it("gives a fixed message on a timeout", async () => {
      vi.stubGlobal("fetch", async () => {
        throw new DOMException(MARKER, "TimeoutError");
      });
      const error = await errorOf(method);
      expect(error.statusCode).toBe(502);
      expect(error.message).toBe("The model provider did not respond in time");
    });
  },
);

describe("FetchProviderProxyAdapter.proxy response body", () => {
  it("gives a fixed message when the body is not JSON", async () => {
    vi.stubGlobal("fetch", async () => new Response(MARKER, { status: 200 }));
    const error = await errorOf("proxy");
    expect(error.statusCode).toBe(502);
    expect(error.message).toBe(
      "The model provider returned an unreadable response",
    );
  });
});

describe.each(["proxy", "streamProxy"] as const)(
  "FetchProviderProxyAdapter.%s with a malformed key",
  (method) => {
    it("gives a fixed message without the key", async () => {
      const result = await adapter[method]({
        ...request,
        rawKey: "fake-key-marker\nrest",
      });
      if (result.success) throw new Error("expected a failure");
      expect(result.error.message).toBe("Could not reach the model provider");
    });
  },
);
