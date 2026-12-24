import { afterEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import type { LLMRequest } from "@hexagen/local-llm/client";
import { CloudLLMPipelineAdapter } from "../../../src/infrastructure/adapters/cloud-llm-pipeline.adapter";
import type { ProviderFallbackChain } from "../../../src/domain/provider-config";
import { LARGE_OUTPUT_STAGE_TIMEOUT_MS } from "../../../src/application/use-cases/staged-generation/stage-timeout";

const PROVIDER_LIMIT_MS = 60_000;
const BODY_LIMIT_MS = 2 * LARGE_OUTPUT_STAGE_TIMEOUT_MS;
/** Stands for the provider's answer text: it must reach no failure. */
const MARKER = "marker-from-the-provider";
const API_KEY = "sk-test-key-of-the-provider";

function provider(
  providerId: "openai" | "mistral",
  baseUrl: string,
): ProviderFallbackChain["primary"] {
  return {
    providerId,
    baseUrl,
    model: "gpt-4o-mini",
    apiKeyEnvVar: "UNUSED",
    temperature: 0.4,
    maxTokens: 4096,
    timeoutMs: PROVIDER_LIMIT_MS,
  };
}

/** A provider with a fallback, so that a second call would show. */
function adapterFor(
  fetchFn: typeof fetch,
  baseUrl = "https://primary.example.com/v1",
): CloudLLMPipelineAdapter {
  return new CloudLLMPipelineAdapter({
    fallbackChain: {
      primary: provider("openai", baseUrl),
      fallbacks: [provider("mistral", "https://backup.example.com/v1")],
    },
    secretVault: { getSecret: () => API_KEY },
    fetchFn,
  });
}

function request(signal?: AbortSignal): LLMRequest {
  return {
    id: "llm-req-abort-test",
    modelId: "gpt-4o-mini" as never,
    messages: [{ role: "user", content: "test" }],
    schema: z.string(),
    ...(signal ? { signal } : {}),
  };
}

const completion = () =>
  new Response(
    JSON.stringify({
      model: "gpt-4o-mini",
      choices: [{ message: { content: "answer" }, finish_reason: "stop" }],
    }),
  );

const status = (code: number) => new Response(MARKER, { status: code });

/** A response of which the headers arrive and the body never ends. */
function stalledBody(signal: AbortSignal): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"choices":'));
        signal.addEventListener("abort", () => controller.error(signal.reason));
      },
    }),
  );
}

/** Never answers; rejects when the signal aborts, as `fetch` does. */
function noAnswer(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });
}

type Answer = (signal: AbortSignal) => Response | Promise<Response>;

/** Gives one answer per call, in order. */
function fetchOf(...answers: Answer[]) {
  let calls = 0;
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal);
    signal.throwIfAborted();
    const answer = answers[calls++];
    assert.ok(answer, "unexpected call");
    return answer(signal);
  });
}

type Failure = Error & { statusCode?: number };

async function failureOf(
  sent: ReturnType<CloudLLMPipelineAdapter["sendRequest"]>,
): Promise<Failure> {
  const result = await sent;
  assert.ok(!result.success, "the request should fail");
  assert.ok(result.error instanceof Error);
  return result.error;
}

const listeners = (signal: AbortSignal) =>
  getEventListeners(signal, "abort").length;

afterEach(() => {
  vi.useRealTimers();
});

describe("cloud-llm-pipeline — a cancelled request", () => {
  it("sends nothing when the signal has aborted already", async () => {
    const fetchMock = fetchOf();
    const failure = await failureOf(
      adapterFor(fetchMock).sendRequest(request(AbortSignal.abort())),
    );
    assert.equal(failure.name, "AbortError");
    assert.equal(fetchMock.mock.calls.length, 0);
  });

  it.each([
    ["during the fetch", noAnswer],
    ["during the body", stalledBody],
  ])("ends %s with one failure and no other provider", async (_, answer) => {
    const abort = new AbortController();
    const fetchMock = fetchOf(answer, completion);
    const sent = adapterFor(fetchMock).sendRequest(request(abort.signal));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(listeners(abort.signal), 1);
    abort.abort();
    assert.equal((await failureOf(sent)).name, "AbortError");
    assert.equal(fetchMock.mock.calls.length, 1);
    assert.equal(listeners(abort.signal), 0);
  });

  it("reports a cancel at the last provider as a cancel", async () => {
    const abort = new AbortController();
    const fetchMock = fetchOf(() => status(500), noAnswer);
    const sent = adapterFor(fetchMock).sendRequest(request(abort.signal));
    await vi.waitFor(() => assert.equal(fetchMock.mock.calls.length, 2));
    abort.abort();
    assert.equal((await failureOf(sent)).name, "AbortError");
  });

  it.each([
    [
      "a failed status",
      () => {
        return status(500);
      },
    ],
    [
      "a thrown call",
      () => {
        throw new TypeError(MARKER);
      },
    ],
  ])("asks no other provider when it came with %s", async (_, answer) => {
    const abort = new AbortController();
    const fetchMock = fetchOf(() => {
      abort.abort();
      return answer();
    }, completion);
    const failure = await failureOf(
      adapterFor(fetchMock).sendRequest(request(abort.signal)),
    );
    assert.equal(failure.name, "AbortError");
    assert.equal(fetchMock.mock.calls.length, 1);
  });

  it("keeps a complete answer when the cancel comes after it", async () => {
    const abort = new AbortController();
    const result = await adapterFor(fetchOf(completion)).sendRequest({
      ...request(abort.signal),
      // Called once the body has been read.
      onModelResolved: () => abort.abort(),
    });
    assert.ok(result.success);
    assert.equal(result.value.content, "answer");
  });

  it("closes the connection of a real response", async () => {
    let closed: () => void;
    const connectionClosed = new Promise<void>((resolve) => {
      closed = resolve;
    });
    let answered: () => void;
    const headersSent = new Promise<void>((resolve) => {
      answered = resolve;
    });
    const server = createServer((_request, response) => {
      response.on("close", () => closed());
      response.write('{"choices":', () => answered());
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const abort = new AbortController();
      const fetchMock = vi.fn(fetch);
      const sent = adapterFor(
        fetchMock,
        `http://127.0.0.1:${port}`,
      ).sendRequest(request(abort.signal));
      await headersSent;
      await vi.waitFor(() =>
        assert.equal(fetchMock.mock.settledResults[0]?.type, "fulfilled"),
      );
      abort.abort();
      assert.equal((await failureOf(sent)).name, "AbortError");
      assert.equal(fetchMock.mock.calls.length, 1);
      await connectionClosed;
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("cloud-llm-pipeline — time limits", () => {
  it("asks the next provider when one does not answer in time", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const fetchMock = fetchOf(noAnswer, completion);
    const sent = adapterFor(fetchMock).sendRequest(request(abort.signal));
    await vi.advanceTimersByTimeAsync(PROVIDER_LIMIT_MS);
    const result = await sent;
    assert.ok(result.success);
    assert.equal(fetchMock.mock.calls.length, 2);
    assert.equal(listeners(abort.signal), 0);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("asks the next provider when headers still come after the limit", async () => {
    vi.useFakeTimers();
    // Like a wrapped `fetch` that settles although its signal has aborted.
    const late: Answer = (signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () =>
          resolve(
            new Response(
              new ReadableStream({
                start: (controller) => controller.error(signal.reason),
              }),
            ),
          ),
        );
      });
    const fetchMock = fetchOf(late, completion);
    const sent = adapterFor(fetchMock).sendRequest(request());
    await vi.advanceTimersByTimeAsync(PROVIDER_LIMIT_MS);
    assert.ok((await sent).success);
    assert.equal(fetchMock.mock.calls.length, 2);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("reports the time limit when no provider answers in time", async () => {
    vi.useFakeTimers();
    const sent = adapterFor(fetchOf(noAnswer, noAnswer)).sendRequest(request());
    await vi.advanceTimersByTimeAsync(2 * PROVIDER_LIMIT_MS);
    const failure = await failureOf(sent);
    assert.equal(
      failure.message,
      "LLM request timed out (provider mistral, no response)",
    );
    assert.equal(failure.statusCode, undefined);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("does not limit a slow body of a request with a signal", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const fetchMock = fetchOf(stalledBody, completion);
    let done = false;
    const sent = adapterFor(fetchMock).sendRequest(request(abort.signal));
    void sent.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(2 * BODY_LIMIT_MS);
    assert.equal(done, false);
    assert.equal(vi.getTimerCount(), 0);
    abort.abort();
    assert.equal((await failureOf(sent)).name, "AbortError");
    assert.equal(fetchMock.mock.calls.length, 1);
  });

  it("ends a body without a signal at the upper limit, not before", async () => {
    vi.useFakeTimers();
    const fetchMock = fetchOf(stalledBody, completion);
    let done = false;
    const sent = adapterFor(fetchMock).sendRequest(request());
    void sent.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(BODY_LIMIT_MS - 1);
    assert.equal(done, false);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(done, true);
    assert.equal(
      (await failureOf(sent)).message,
      "LLM request timed out (provider openai, status 200)",
    );
    assert.equal(fetchMock.mock.calls.length, 1);
    assert.equal(vi.getTimerCount(), 0);
  });
});

describe("cloud-llm-pipeline — failures", () => {
  it.each([
    ["success", [completion]],
    ["a failed status", [() => status(400)]],
    ["all providers failing", [() => status(500), () => status(500)]],
  ])("leaves no listener or timer after %s", async (_, answers) => {
    vi.useFakeTimers();
    const abort = new AbortController();
    await adapterFor(fetchOf(...answers)).sendRequest(request(abort.signal));
    assert.equal(listeners(abort.signal), 0);
    assert.equal(vi.getTimerCount(), 0);
  });

  it.each([
    ["success", [completion]],
    [
      "a call that throws",
      [
        () => Promise.reject(new TypeError()),
        () => Promise.reject(new TypeError()),
      ],
    ],
  ])("leaves no timer after %s without a signal", async (_, answers) => {
    vi.useFakeTimers();
    await adapterFor(fetchOf(...answers)).sendRequest(request());
    assert.equal(vi.getTimerCount(), 0);
  });

  it("carries the status of the last failure", async () => {
    const failure = await failureOf(
      adapterFor(
        fetchOf(
          () => status(429),
          () => status(503),
        ),
      ).sendRequest(request()),
    );
    assert.equal(failure.statusCode, 503);
    assert.equal(failure.message, "LLM API error: 503 (provider mistral)");
  });

  it("releases the body of a failed status without reading it", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const failure = await failureOf(
      adapterFor(
        fetchOf(() => new Response(body, { status: 401 })),
      ).sendRequest(request()),
    );
    assert.equal(failure.statusCode, 401);
    assert.equal(cancel.mock.calls.length, 1);
  });

  it("takes a failing release of an error body quietly", async () => {
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", note);
    try {
      // Cancelling a stream that has failed already rejects.
      const broken = () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.error(new Error(MARKER)),
          }),
          { status: 401 },
        );
      const failure = await failureOf(
        adapterFor(fetchOf(broken)).sendRequest(request()),
      );
      assert.equal(failure.statusCode, 401);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", note);
    }
  });

  const thrown: Answer = () => {
    throw new TypeError(`fetch failed: ${MARKER}`);
  };
  // What `fetch` says of a header value it refuses quotes the value.
  const quotesKey: Answer = () => {
    throw new TypeError(`"Bearer ${API_KEY}" is an invalid header value`);
  };
  const notJson: Answer = () => new Response(MARKER);
  const brokenBody: Answer = () =>
    new Response(
      new ReadableStream({
        start: (controller) => controller.error(new Error(MARKER)),
      }),
    );

  // A refused request ends at the first provider; the rest ask the next one.
  it.each<[string, Answer, string, "openai" | "mistral", number]>([
    ["a refused request", () => status(400), "Error", "openai", 1],
    ["a server error", () => status(500), "Error", "mistral", 2],
    ["a thrown call", thrown, "TypeError", "mistral", 2],
    ["a call that quotes the key", quotesKey, "TypeError", "mistral", 2],
    ["an answer that is not JSON", notJson, "SyntaxError", "mistral", 2],
    ["a broken body", brokenBody, "Error", "mistral", 2],
  ])(
    "keeps the provider's text and the key out of the failure for %s",
    async (_, answer, name, last, calls) => {
      const fetchMock = fetchOf(answer, answer);
      const failure = await failureOf(
        adapterFor(fetchMock).sendRequest(request()),
      );
      assert.equal(fetchMock.mock.calls.length, calls);
      const text = `${failure.stack}${JSON.stringify(failure)}${String(failure.cause)}`;
      assert.doesNotMatch(text, new RegExp(`${MARKER}|${API_KEY}`));
      assert.match(failure.message, new RegExp(`provider ${last}`));
      // The telemetry span records the class name.
      assert.equal(failure.name, name);
    },
  );

  it("still falls back after a server error", async () => {
    const fetchMock = fetchOf(() => status(500), completion);
    const result = await adapterFor(fetchMock).sendRequest(request());
    assert.ok(result.success);
    assert.equal(result.value.content, "answer");
    assert.equal(fetchMock.mock.calls.length, 2);
  });
});
