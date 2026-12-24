import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatibleAdapter } from "../../../src/infrastructure/adapters/openai-compatible.adapter";
import { ServerLLMAdapter } from "../../../src/infrastructure/adapters/server-llm.adapter";
import { streamStructuredRequest } from "../../../src/infrastructure/adapters/cloud-llm-streaming";

const MARKER = "upstream-detail-marker";
const request = { messages: [{ role: "user" as const, content: "hi" }] };

type Outcome = { success: boolean; error?: unknown };

async function first(stream: AsyncGenerator<Outcome>): Promise<Outcome> {
  const next = await stream.next();
  return next.value as Outcome;
}

function cloudStream(key = "test-key") {
  return streamStructuredRequest(
    {
      secretVault: { getSecret: () => key },
      fallbackChain: {
        primary: {
          providerId: "test",
          baseUrl: "http://provider.invalid",
          apiKeyEnvVar: "TEST_KEY",
          model: "m",
        },
        fallbacks: [],
      },
    } as never,
    fetch,
    { messages: request.messages } as never,
  );
}

const server = () => new ServerLLMAdapter("k", "http://provider.invalid", "m");
const compatible = () =>
  new OpenAICompatibleAdapter("k", "http://provider.invalid", "m");

const calls: Array<[string, () => Promise<Outcome>]> = [
  ["ServerLLMAdapter.complete", () => server().complete(request as never)],
  [
    "ServerLLMAdapter.streamComplete",
    () => first(server().streamComplete(request as never)),
  ],
  [
    "OpenAICompatibleAdapter.complete",
    () => compatible().complete(request as never),
  ],
  [
    "OpenAICompatibleAdapter.streamComplete",
    () => first(compatible().streamComplete(request as never)),
  ],
  ["cloud streaming", () => first(cloudStream())],
];

const message = (outcome: Outcome) => (outcome.error as Error).message;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(calls)("%s error messages", (_name, call) => {
  it.each([
    [400, "LLM API error: 400 The model provider rejected the request"],
    [401, "LLM API error: 401 The model provider rejected the API key"],
    [503, "LLM API error: 503 The model provider is unavailable"],
  ])("status %i gives a fixed message", async (status, expected) => {
    vi.stubGlobal("fetch", async () => new Response(MARKER, { status }));
    expect(message(await call())).toBe(expected);
  });

  it("gives a fixed message when rate limited", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async () => new Response(MARKER, { status: 429 }));
    const pending = call();
    await vi.runAllTimersAsync();
    const text = message(await pending);
    expect(text).toContain("429");
    expect(text).toContain("rate limit");
    expect(text).not.toContain(MARKER);
  });
});

describe.each(calls.filter(([name]) => name.endsWith(".complete")))(
  "%s response body",
  (_name, call) => {
    it("gives a fixed message when the body is not JSON", async () => {
      vi.stubGlobal("fetch", async () => new Response(MARKER, { status: 200 }));
      expect(message(await call())).toBe(
        "The model provider returned an unreadable response",
      );
    });
  },
);

// Real `fetch`: it rejects a header value with a line break, and its message
// quotes the value. Nothing is sent.
const BAD_KEY = "fake-key-marker\nrest";
const URL_ = "http://provider.invalid";
const badServer = () => new ServerLLMAdapter(BAD_KEY, URL_, "m");
const badCompatible = () => new OpenAICompatibleAdapter(BAD_KEY, URL_, "m");

const badCalls: Array<[string, () => Promise<Outcome>]> = [
  ["ServerLLMAdapter.complete", () => badServer().complete(request as never)],
  [
    "ServerLLMAdapter.streamComplete",
    () => first(badServer().streamComplete(request as never)),
  ],
  [
    "OpenAICompatibleAdapter.complete",
    () => badCompatible().complete(request as never),
  ],
  [
    "OpenAICompatibleAdapter.streamComplete",
    () => first(badCompatible().streamComplete(request as never)),
  ],
  ["cloud streaming", () => first(cloudStream(BAD_KEY))],
];

describe.each(badCalls)("%s when fetch throws", (_name, call) => {
  it("gives a fixed message without the key", async () => {
    expect(message(await call())).toBe(
      "The request to the model provider failed",
    );
  });
});

describe.each(calls)("%s when the connection fails", (_name, call) => {
  it("gives a fixed message", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fake-key-marker");
    });
    expect(message(await call())).toBe(
      "The request to the model provider failed",
    );
  });
});
