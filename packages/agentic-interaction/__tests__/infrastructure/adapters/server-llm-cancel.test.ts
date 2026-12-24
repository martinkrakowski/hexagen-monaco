import { afterEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import type { ServerResponse } from "node:http";
import { ServerLLMAdapter } from "../../../src/infrastructure/adapters/server-llm.adapter";
import {
  collectGarbage,
  deafFetch,
  delta,
  startProvider,
  type StubProvider,
} from "./stub-provider";

const TIMED_OUT = "The model provider did not respond in time";

let provider: StubProvider | undefined;

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await provider?.stop();
  provider = undefined;
});

const request = (signal?: AbortSignal) => ({
  model: "m",
  messages: [{ role: "user" as const, content: "hi" }],
  signal,
});

const adapter = (url: string, timeoutMs?: number) =>
  new ServerLLMAdapter("k", url, "m", timeoutMs);

/** The text and the failures of one streamed call, in order. */
async function collect(
  stream: ReturnType<ServerLLMAdapter["streamComplete"]>,
  onResult: () => void = () => {},
): Promise<string[]> {
  const seen: string[] = [];
  for await (const result of stream) {
    seen.push(
      result.success
        ? result.value
        : `${(result.error as Error).name}: ${(result.error as Error).message}`,
    );
    onResult();
  }
  return seen;
}

async function failureOf(call: ReturnType<ServerLLMAdapter["complete"]>) {
  const result = await call;
  assert.equal(result.success, false);
  return (result as { error: Error }).error;
}

const headersOnly = (response: ServerResponse) => response.flushHeaders();

describe("ServerLLMAdapter — a call that is cancelled", () => {
  it.each([
    ["before the headers", () => {}],
    ["while the body stalls", headersOnly],
  ])("closes the connection of complete() %s", async (_when, answer) => {
    provider = await startProvider(answer);
    const caller = new AbortController();
    const failed = failureOf(
      adapter(provider.url).complete(request(caller.signal)),
    );
    await provider.received(1);
    await collectGarbage();

    caller.abort(new Error("a reason of the caller's own"));

    assert.equal((await failed).name, "AbortError");
    await provider.requests[0].closed;
  });

  it("closes the connection of a stream that has fallen silent", async () => {
    provider = await startProvider((response) => response.write(delta("part")));
    const caller = new AbortController();

    const seen = await collect(
      adapter(provider.url).streamComplete(request(caller.signal)),
      () => caller.abort(),
    );

    assert.equal(seen.length, 2);
    assert.equal(seen[0], "part");
    assert.match(seen[1], /^AbortError: /);
    await provider.requests[0].closed;
  });

  it("sends nothing when the signal has aborted already", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const signal = AbortSignal.abort();

    const error = await failureOf(
      adapter("http://x").complete(request(signal)),
    );
    const seen = await collect(
      adapter("http://x").streamComplete(request(signal)),
    );

    assert.equal(error.name, "AbortError");
    assert.match(seen[0], /^AbortError: /);
    assert.equal(fetch.mock.calls.length, 0);
  });

  it("closes the connection when the consumer stops early", async () => {
    provider = await startProvider((response) => response.write(delta("part")));
    const caller = new AbortController();
    const stream = adapter(provider.url).streamComplete(request(caller.signal));
    await stream.next();

    await stream.return(undefined);

    await provider.requests[0].closed;
    assert.equal(getEventListeners(caller.signal, "abort").length, 0);
  });
});

describe("ServerLLMAdapter — a call that runs out of time", () => {
  it.each([
    ["no headers", () => {}],
    ["a stalled body", headersOnly],
  ])("ends complete() and streamComplete() with %s", async (_when, answer) => {
    provider = await startProvider(answer);
    const limited = adapter(provider.url, 200);

    const [error, seen] = await Promise.all([
      failureOf(limited.complete(request())),
      collect(limited.streamComplete(request())),
    ]);

    assert.equal(error.name, "TimeoutError");
    assert.equal(error.message, TIMED_OUT);
    assert.deepEqual(seen, [`TimeoutError: ${TIMED_OUT}`]);
    await Promise.all(provider.requests.map((r) => r.closed));
  });
});

// These do not depend on what the runtime's `fetch` does with a signal.
describe("ServerLLMAdapter — a body that takes no notice of the signal", () => {
  const causes: Array<[string, number | undefined, string]> = [
    ["a cancel", undefined, "AbortError"],
    ["the deadline", 50, "TimeoutError"],
  ];

  describe.each(causes)("ended by %s", (_cause, timeoutMs, name) => {
    const end = (caller: AbortController) => {
      if (timeoutMs === undefined) setTimeout(() => caller.abort(), 20);
    };

    it("cancels the reader of a stream, once", async () => {
      const { fetch, cancel } = deafFetch(delta("part"));
      vi.stubGlobal("fetch", fetch);
      const caller = new AbortController();
      end(caller);

      const seen = await collect(
        adapter("http://x", timeoutMs).streamComplete(request(caller.signal)),
      );

      assert.equal(seen.length, 2);
      assert.ok(seen[1].startsWith(`${name}: `), seen[1]);
      assert.equal(cancel.mock.calls.length, 1);
    });

    it("cancels the reader of complete(), once", async () => {
      // Half a JSON document: it must not be read as the whole one.
      const { fetch, cancel } = deafFetch('{"choices":');
      vi.stubGlobal("fetch", fetch);
      const caller = new AbortController();
      end(caller);

      const error = await failureOf(
        adapter("http://x", timeoutMs).complete(request(caller.signal)),
      );

      assert.equal(error.name, name);
      assert.equal(cancel.mock.calls.length, 1);
    });
  });
});

describe("ServerLLMAdapter — what is left after a call", () => {
  const answers: Array<[string, () => Response]> = [
    ["a normal end", () => new Response(`${delta("a")}data: [DONE]\n`)],
    ["a refusal", () => new Response("no", { status: 401 })],
  ];

  async function leftovers(run: (signal: AbortSignal) => Promise<unknown>) {
    vi.useFakeTimers();
    const caller = new AbortController();
    await run(caller.signal);
    assert.equal(getEventListeners(caller.signal, "abort").length, 0);
    assert.equal(vi.getTimerCount(), 0);
  }

  it.each(answers)(
    "no timer and no listener after %s",
    async (_end, answer) => {
      vi.stubGlobal("fetch", async () => answer());

      await leftovers((signal) =>
        collect(adapter("http://x").streamComplete(request(signal))),
      );
      await leftovers((signal) =>
        adapter("http://x").complete(request(signal)),
      );
    },
  );

  it("no timer and no listener after a cancel", async () => {
    vi.stubGlobal("fetch", deafFetch(delta("part")).fetch);
    vi.useFakeTimers();
    const caller = new AbortController();

    await collect(
      adapter("http://x").streamComplete(request(caller.signal)),
      () => caller.abort(),
    );

    assert.equal(getEventListeners(caller.signal, "abort").length, 0);
    assert.equal(vi.getTimerCount(), 0);
  });
});
