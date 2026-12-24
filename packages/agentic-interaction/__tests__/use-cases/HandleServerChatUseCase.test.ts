import { afterEach, beforeEach, describe, it, test, vi } from "vitest";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import type { ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { ok, err, type Result } from "@hexagen/shared";
import { HandleServerChatUseCase } from "../../src/application/use-cases/HandleServerChatUseCase";
import type { LLMProviderPort } from "../../src/domain/ports/llm-provider.port";
import { ServerLLMAdapter } from "../../src/infrastructure/adapters/server-llm.adapter";
import {
  collectGarbage,
  deafFetch,
  delta,
  startProvider,
  type StubProvider,
} from "../infrastructure/adapters/stub-provider";

interface Frame {
  type: string;
  content?: string;
  message?: string;
}

/**
 * A scripted LLM provider. `scripts[i]` is the sequence of `Result` chunks the
 * i-th `streamComplete` call yields, so a `[]` script models the provider's
 * empty-output mode (no chunks, no error). Extra calls reuse the last script.
 */
function fakeProvider(scripts: Array<Array<Result<string>>>) {
  let calls = 0;
  const provider: LLMProviderPort = {
    complete: async () => {
      throw new Error("complete() is not used by the streaming chat path");
    },
    async *streamComplete() {
      const script = scripts[Math.min(calls, scripts.length - 1)] ?? [];
      calls += 1;
      for (const chunk of script) yield chunk;
    },
  };
  return { provider, callCount: () => calls };
}

async function readFrames(
  stream: ReadableStream<Uint8Array>,
): Promise<Frame[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data: "))
    .map((block) => JSON.parse(block.slice(6)) as Frame);
}

const chunks = (frames: Frame[]) =>
  frames.filter((f) => f.type === "chunk").map((f) => f.content);

test("streams content on the first attempt without retrying", async () => {
  const { provider, callCount } = fakeProvider([[ok("Hello"), ok(" world")]]);
  const useCase = new HandleServerChatUseCase(provider, "test-model");

  const frames = await readFrames(
    await useCase.handleRequest({ messages: [] }, { id: "u1" }),
  );

  assert.deepEqual(chunks(frames), ["Hello", " world"]);
  assert.equal(frames.at(-1)?.type, "done");
  assert.ok(
    !frames.some((f) => f.type === "error"),
    "no error frame on a clean completion",
  );
  assert.equal(callCount(), 1, "a successful first attempt is not retried");
});

test("retries on an empty completion and streams the retry's content", async () => {
  // First attempt: empty (no chunks, no error) → the mercury empty-output mode.
  // Second attempt: real content.
  const { provider, callCount } = fakeProvider([[], [ok("recovered answer")]]);
  const useCase = new HandleServerChatUseCase(provider, "test-model");

  const frames = await readFrames(
    await useCase.handleRequest({ messages: [] }, { id: "u1" }),
  );

  assert.deepEqual(chunks(frames), ["recovered answer"]);
  assert.ok(
    !frames.some((f) => f.type === "error"),
    "a successful retry surfaces no error",
  );
  assert.equal(frames.at(-1)?.type, "done");
  assert.equal(callCount(), 2, "the empty first attempt was retried once");
});

test("surfaces an explicit error after every attempt returns empty", async () => {
  const { provider, callCount } = fakeProvider([[], [], []]);
  const useCase = new HandleServerChatUseCase(provider, "test-model", 3);

  const frames = await readFrames(
    await useCase.handleRequest({ messages: [] }, { id: "u1" }),
  );

  assert.equal(chunks(frames).length, 0, "no content was streamed");
  const error = frames.find((f) => f.type === "error");
  assert.ok(
    error,
    "an error frame is emitted instead of a silent empty stream",
  );
  assert.match(error!.message!, /empty response after 3 attempts/i);
  assert.equal(frames.at(-1)?.type, "done");
  assert.equal(callCount(), 3, "all configured attempts were used");
});

test("stops retrying once the wall-clock budget is exhausted", async () => {
  // A zero budget means even one empty attempt exhausts it: we must not keep
  // retrying toward maxAttempts and risk blowing the edge timeout.
  const { provider, callCount } = fakeProvider([[], [], [], [], []]);
  const useCase = new HandleServerChatUseCase(provider, "test-model", 5, 0);

  const frames = await readFrames(
    await useCase.handleRequest({ messages: [] }, { id: "u1" }),
  );

  const error = frames.find((f) => f.type === "error");
  assert.match(error!.message!, /empty response after 1 attempt\b/i);
  assert.equal(frames.at(-1)?.type, "done");
  assert.equal(callCount(), 1, "the budget halted retries after one attempt");
});

test("does not retry a hard provider error (surfaces it immediately)", async () => {
  const { provider, callCount } = fakeProvider([
    [err(new Error("LLM API error: 401 invalid key"))],
    [ok("should never be reached")],
  ]);
  const useCase = new HandleServerChatUseCase(provider, "test-model", 3);

  const frames = await readFrames(
    await useCase.handleRequest({ messages: [] }, { id: "u1" }),
  );

  assert.equal(chunks(frames).length, 0);
  const error = frames.find((f) => f.type === "error");
  assert.match(error!.message!, /401 invalid key/);
  assert.equal(frames.at(-1)?.type, "done");
  assert.equal(callCount(), 1, "a hard error is not retried");
});

test("commits to an attempt once content streams, surfacing a trailing error", async () => {
  // Content then a mid-stream error: we must not retry (the chunk already
  // reached the client) and must still surface the error before done.
  const { provider, callCount } = fakeProvider([
    [ok("partial "), err(new Error("connection reset"))],
    [ok("unreached")],
  ]);
  const useCase = new HandleServerChatUseCase(provider, "test-model", 3);

  const frames = await readFrames(
    await useCase.handleRequest({ messages: [] }, { id: "u1" }),
  );

  assert.deepEqual(chunks(frames), ["partial "]);
  const error = frames.find((f) => f.type === "error");
  assert.match(error!.message!, /connection reset/);
  assert.equal(frames.at(-1)?.type, "done");
  assert.equal(callCount(), 1, "a streamed attempt is never retried");
});

test("emits error then done when the provider throws", async () => {
  // A provider whose stream throws on iteration (vs. yielding an err Result):
  // the use-case's outer catch must still emit error + done.
  const provider: LLMProviderPort = {
    complete: async () => {
      throw new Error("complete() is not used by the streaming chat path");
    },
    streamComplete: () => {
      throw new Error("network exploded");
    },
  };
  const useCase = new HandleServerChatUseCase(provider, "test-model");

  const frames = await readFrames(
    await useCase.handleRequest({ messages: [] }, { id: "u1" }),
  );

  const error = frames.find((f) => f.type === "error");
  assert.match(error!.message!, /network exploded/);
  assert.equal(
    frames.at(-1)?.type,
    "done",
    "a thrown exception still terminates the stream with done",
  );
});

test("coerces a non-finite maxAttempts to the default instead of disabling retries", async () => {
  // NaN must not silently disable every attempt (Math.max(1, NaN) === NaN).
  const { provider, callCount } = fakeProvider([[], [ok("recovered")]]);
  const useCase = new HandleServerChatUseCase(
    provider,
    "test-model",
    Number.NaN,
  );

  const frames = await readFrames(
    await useCase.handleRequest({ messages: [] }, { id: "u1" }),
  );

  assert.deepEqual(chunks(frames), ["recovered"]);
  assert.equal(
    callCount(),
    2,
    "NaN falls back to the default, so the empty first attempt was retried",
  );
});

describe("a request whose caller leaves, or whose time is over", () => {
  const TIMED_OUT = "The model provider did not respond in time";
  let stub: StubProvider | undefined;
  let logged: ReturnType<typeof vi.spyOn>[];
  let unhandled: unknown[];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    unhandled = [];
    process.on("unhandledRejection", onUnhandled);
    logged = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name),
    );
  });

  afterEach(async () => {
    await stub?.stop();
    stub = undefined;
    process.off("unhandledRejection", onUnhandled);
    assert.deepEqual(unhandled, []);
    assert.equal(logged.flatMap((spy) => spy.mock.calls).length, 0);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function start(
    answer?: (response: ServerResponse, index: number) => void,
    options: {
      signal?: AbortSignal;
      callTimeoutMs?: number;
      requestTimeoutMs?: number;
    } = {},
  ) {
    stub = await startProvider(answer);
    const useCase = new HandleServerChatUseCase(
      new ServerLLMAdapter("k", stub.url, "m", options.callTimeoutMs),
      "m",
      undefined,
      undefined,
      options.requestTimeoutMs,
    );
    const stream = await useCase.handleRequest(
      { messages: [], signal: options.signal },
      { id: "u1" },
    );
    return { stub, stream };
  }

  const summary = (frames: Frame[]) =>
    frames.map((f) => f.content ?? f.message ?? f.type);

  it("ends the call when the caller leaves before the headers", async () => {
    const caller = new AbortController();
    const { stub, stream } = await start(undefined, { signal: caller.signal });
    await stub.received(1);

    caller.abort();

    await stub.requests[0].closed;
    assert.deepEqual(await readFrames(stream), []);
    assert.equal(stub.requests.length, 1);
    assert.equal(getEventListeners(caller.signal, "abort").length, 0);
  });

  it.each([
    ["", async () => {}],
    [", after a garbage collection", collectGarbage],
  ])("ends a silent call after the first text%s", async (_name, pause) => {
    const caller = new AbortController();
    const { stub, stream } = await start(
      (response) => response.write(delta("part")),
      { signal: caller.signal },
    );
    const reader = stream.getReader();
    await reader.read();
    await pause();

    caller.abort();

    await stub.requests[0].closed;
    assert.equal((await reader.read()).done, true);
  });

  it("asks no second time when the caller leaves before an empty answer", async () => {
    const caller = new AbortController();
    const { stub, stream } = await start(
      (response) => setTimeout(() => response.end("data: [DONE]\n"), 100),
      { signal: caller.signal },
    );
    await stub.received(1);

    caller.abort();
    await sleep(250);

    assert.equal(stub.requests.length, 1);
    assert.deepEqual(await readFrames(stream), []);
  });

  it("ends the call on a cancel of the stream, with no signal at all", async () => {
    const { stub, stream } = await start((response) => response.flushHeaders());
    await stub.received(1);

    await stream.cancel();

    await stub.requests[0].closed;
    await sleep(50);
    assert.equal(stub.requests.length, 1);
  });

  it("ends the call on the signal although nobody reads the stream", async () => {
    const caller = new AbortController();
    const { stub } = await start((response) => response.flushHeaders(), {
      signal: caller.signal,
    });
    await stub.received(1);

    caller.abort();

    await stub.requests[0].closed;
  });

  it("sends nothing for a signal that aborted before the start", async () => {
    const { stub, stream } = await start(undefined, {
      signal: AbortSignal.abort(),
    });

    assert.deepEqual(await readFrames(stream), []);
    await sleep(50);
    assert.equal(stub.requests.length, 0);
  });

  const limits = [
    ["the call's deadline", { callTimeoutMs: 200 }],
    ["the request's time limit", { requestTimeoutMs: 200 }],
  ] as const;

  describe.each(limits)("at %s", (_name, options) => {
    it("says so after partial text, and asks no second time", async () => {
      const { stub, stream } = await start(
        (response) => response.write(delta("part")),
        options,
      );

      assert.deepEqual(summary(await readFrames(stream)), [
        "part",
        TIMED_OUT,
        "done",
      ]);
      await stub.requests[0].closed;
      assert.equal(stub.requests.length, 1);
    });

    it("says so for a body that stalls, not that the answer is empty", async () => {
      const { stub, stream } = await start(
        (response) => response.flushHeaders(),
        options,
      );

      assert.deepEqual(summary(await readFrames(stream)), [TIMED_OUT, "done"]);
      await stub.requests[0].closed;
      assert.equal(stub.requests.length, 1);
    });
  });

  it("asks no second time when a body that ignores the signal is cut", async () => {
    const { fetch } = deafFetch();
    vi.stubGlobal("fetch", fetch);
    const useCase = new HandleServerChatUseCase(
      new ServerLLMAdapter("k", "http://x", "m", 50),
      "m",
    );

    const frames = await readFrames(
      await useCase.handleRequest({ messages: [] }, { id: "u1" }),
    );
    vi.unstubAllGlobals();

    assert.deepEqual(summary(frames), [TIMED_OUT, "done"]);
    assert.equal(fetch.mock.calls.length, 1);
  });

  it("counts the retries into the request's time limit", async () => {
    const { stub, stream } = await start(
      (response) => setTimeout(() => response.end("data: [DONE]\n"), 150),
      { requestTimeoutMs: 220 },
    );

    assert.deepEqual(summary(await readFrames(stream)), [TIMED_OUT, "done"]);
    assert.equal(stub.requests.length, 2);
  });

  it("leaves no timer and no listener behind", async () => {
    const run = async (
      script: Array<Result<string>>,
      end: (stream: ReadableStream<Uint8Array>) => Promise<unknown>,
    ) => {
      vi.useFakeTimers();
      const caller = new AbortController();
      const { provider } = fakeProvider([script]);
      const useCase = new HandleServerChatUseCase(provider, "m");
      await end(
        await useCase.handleRequest(
          { messages: [], signal: caller.signal },
          { id: "u1" },
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(getEventListeners(caller.signal, "abort").length, 0);
      assert.equal(vi.getTimerCount(), 0);
    };

    await run([ok("a")], readFrames);
    await run([err(new Error("refused"))], readFrames);
    await run([ok("a")], (stream) => stream.cancel());
  });
});
