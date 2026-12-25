import { describe, it, expect, vi, afterEach } from "vitest";
import { HttpByokAdapter } from "./http-byok.adapter";

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = "hexagen-csrf=; max-age=0";
});

const adapterAnswering = (status: number, body: unknown) =>
  new HttpByokAdapter(
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );

const refusal = async (status: number, body: unknown) => {
  const result = await adapterAnswering(status, body).save("openai", "k");
  return result.success ? null : result.error.message;
};

const GENERAL = "Something went wrong with your key. Please try again.";

describe("HttpByokAdapter", () => {
  it.each([
    [404, "no_key", "No key is saved for this provider."],
    [409, "key_unreadable", /can no longer be read/],
    [503, "store_unavailable", /not available right now/],
    [429, "rate_limited", /Too many requests/],
    [422, "provider_unavailable", /not available for this provider yet/],
    [400, "unknown_model", "This model is not available."],
    [400, "invalid_request", "The request was not accepted."],
  ])(
    "answers %i %s with its own sentence, not the server's",
    async (status, error, sentence) => {
      const message = await refusal(status, { error, message: "from server" });
      expect(message).toMatch(sentence);
    },
  );

  it.each(["invalid_key_format", "provider_error"])(
    "shows the server's text for %s",
    async (error) => {
      expect(await refusal(422, { error, message: "from server" })).toBe(
        "from server",
      );
      // population-guard: a refusal always has a sentence; the case above compares it
      expect(await refusal(422, { error })).not.toContain(error);
    },
  );

  it.each([
    [401, { error: "Unauthorized" }, /signed out/],
    [413, { error: "Request body too large" }, /too large/],
    [429, { error: "slow down" }, /Too many requests/],
    [400, { error: "'apiKey' is required" }, /not accepted/],
    [500, { error: "new_code", message: "internal detail" }, GENERAL],
    [500, { error: "constructor" }, GENERAL],
    [403, null, GENERAL],
  ])(
    "answers %i without a known code by its status",
    async (status, body, sentence) => {
      expect(await refusal(status, body)).toMatch(sentence);
    },
  );

  it("fails, without throwing, on a network error and on an unexpected list", async () => {
    const down = new HttpByokAdapter(
      vi.fn(async () => Promise.reject(new TypeError("offline"))),
    );
    expect((await down.status()).success).toBe(false);
    for (const body of [{}, { keys: [{ provider: "other" }] }]) {
      expect((await adapterAnswering(200, body).status()).success).toBe(false);
    }
  });

  it("sends the CSRF header by default and the key in the body only", async () => {
    document.cookie = "hexagen-csrf=token-1";
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await new HttpByokAdapter().save("openai", "typed-value");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/byok/encrypt");
    expect(new Headers(init?.headers).get("x-hexagen-csrf")).toBe("token-1");
    expect(JSON.parse(String(init?.body))).toEqual({
      provider: "openai",
      apiKey: "typed-value",
    });
  });
});
