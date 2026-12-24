/**
 * The own-key stream against a local server that stands in for the provider.
 */
import { getEventListeners } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FetchProviderProxyAdapter } from "../../../src/infrastructure/adapters/fetch-provider-proxy.adapter.js";

const KEY = "sk-MARKER0key0do0not0show0000";
const MARKER = "MARKER0provider0text";

const chunk = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
const DONE = "data: [DONE]\n\n";

const sent = (content: string) =>
  `data: ${JSON.stringify({ type: "chunk", content })}\n\n`;
const sentError = (message: string) =>
  `data: ${JSON.stringify({ type: "error", message })}\n\n`;
const SENT_DONE = 'data: {"type":"done"}\n\n';

const CUT_OFF = "The answer from the model provider was cut off";
const REPORTED = "The model provider reported an error";
const UNREADABLE = "The model provider returned an unreadable response";
const TOO_LONG = "The answer from the model provider is too long";
const LATE = "The model provider did not respond in time";
const EMPTY = "The model provider returned no text";

const servers: http.Server[] = [];

interface Seen {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  closed: Promise<void>;
}

/** A provider on this machine. `answer` writes the reply to each request. */
async function provider(answer: (res: http.ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const entry: Seen = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: "",
      closed: new Promise((done) => res.on("close", () => done())),
    };
    req.on("data", (data) => (entry.body += String(data)));
    req.on("end", () => {
      seen.push(entry);
      answer(res);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { url, seen };
}

/** A provider that sends one delta and then nothing. */
const hanging = () =>
  provider((res) => {
    res.writeHead(200);
    res.write(chunk("a"));
  });

const events = (body: string | Uint8Array) => (res: http.ServerResponse) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(body);
};

function adapterFor(url: string, timeoutMs?: number) {
  return new FetchProviderProxyAdapter({
    baseUrls: { openai: url },
    timeoutMs,
  });
}

const request = {
  rawKey: KEY,
  provider: "openai" as const,
  payload: { model: "m", messages: [{ role: "user", content: "hi" }] },
};

async function answerOf(url: string, timeoutMs?: number) {
  const result = await adapterFor(url, timeoutMs).streamProxy(request);
  if (!result.success) throw new Error("expected a stream");
  return new Response(result.value).text();
}

/** The same bytes, handed to the adapter in the given pieces. */
async function fromPieces(pieces: Uint8Array[]) {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const piece of pieces) controller.enqueue(piece);
            controller.close();
          },
        }),
      ),
  );
  return answerOf("http://127.0.0.1:9/v1");
}

const bytes = (text: string) => new TextEncoder().encode(text);

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

describe("the request to the provider", () => {
  it("posts to chat/completions with the key as a bearer token", async () => {
    const fake = await provider(events(chunk("a") + DONE));
    await answerOf(fake.url);
    expect(fake.seen).toHaveLength(1);
    const [seen] = fake.seen;
    expect(seen!.method).toBe("POST");
    expect(seen!.url).toBe("/v1/chat/completions");
    expect(seen!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(seen!.body)).toEqual({
      ...request.payload,
      stream: true,
    });
  });

  it.each(["anthropic", "cohere"] as const)(
    "sends nothing for %s",
    async (name) => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      const result = await new FetchProviderProxyAdapter().streamProxy({
        ...request,
        provider: name,
      });
      expect(result.success).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each(["proxy", "streamProxy"] as const)(
    "%s does not follow a redirect",
    async (method) => {
      const elsewhere = await provider(events(chunk("a") + DONE));
      const fake = await provider((res) => {
        res.writeHead(307, { Location: `${elsewhere.url}/chat/completions` });
        res.end(MARKER);
      });
      const result = await adapterFor(fake.url)[method](request);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).not.toContain(MARKER);
      expect(fake.seen).toHaveLength(1);
      expect(elsewhere.seen).toHaveLength(0);
    },
  );
});

describe("the events made from the provider's stream", () => {
  it("turns text deltas into chunk events and the end mark into done", async () => {
    const fake = await provider(
      events(
        `data: {"id":"${MARKER}","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n` +
          chunk("Hel") +
          chunk("lo") +
          `data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"x":"${MARKER}"}\n\n` +
          `data: {"choices":[],"usage":{"total_tokens":3}}\n\nevent: ping\ndata: {"type":"ping"}\n\n` +
          DONE +
          chunk(MARKER),
      ),
    );
    expect(await answerOf(fake.url)).toBe(sent("Hel") + sent("lo") + SENT_DONE);
  });

  // CRLF, CR, comments, other fields, a byte order mark and characters of two,
  // three and four bytes.
  const mixed =
    `\uFEFF: ping\r\n\r\nid: 1\r\nretry: 5\r\n` +
    chunk("é€").replace(/\n/g, "\r\n") +
    `: keep-alive\n\ndata:\n\n` +
    chunk("😀\n\u2028x").replace(/\n/g, "\r") +
    DONE.replace(/\n/g, "\r\n");
  const expected = sent("é€") + sent("😀\n\u2028x") + SENT_DONE;

  /** `text` gives `out` wherever its bytes are split. */
  async function atEverySplit(text: string, out: string) {
    const whole = bytes(text);
    for (let cut = 0; cut <= whole.length; cut++) {
      const read = await fromPieces([whole.slice(0, cut), whole.slice(cut)]);
      expect(read, `split at ${cut}`).toBe(out);
    }
  }

  it("reads the same answer wherever the bytes are split", () =>
    atEverySplit(mixed, expected));

  it("reads the same answer one byte at a time", async () => {
    const pieces = [...bytes(mixed)].map((byte) => Uint8Array.of(byte));
    expect(await fromPieces(pieces)).toBe(expected);
  });

  it("keeps an error event's name across a CRLF that is split", () =>
    atEverySplit(
      'event: error\r\ndata: {"choices":[]}\r\n\r\n',
      sentError(REPORTED),
    ));

  // Each case follows one text delta.
  const then = (data: string) => `data: ${data}\n\n${DONE}`;

  it.each<[string, string, string]>([
    ["no end mark", "", CUT_OFF],
    ["a frame without choices", 'data: {"choices":[]}\n\n', CUT_OFF],
    ["a cut line", 'data: {"choices":[{"del', CUT_OFF],
    ["an end mark without its line end", "data: [DONE]", CUT_OFF],
    ["a frame that is not JSON", then(MARKER), UNREADABLE],
    ["a frame of unknown shape", then(`{"choices":"${MARKER}"}`), UNREADABLE],
    ["a frame that is null", then("null"), UNREADABLE],
    ["a choice that is no object", then('{"choices":[7]}'), UNREADABLE],
    [
      "content that is no text",
      then('{"choices":[{"delta":{"content":[1]}}]}'),
      UNREADABLE,
    ],
    ["an error frame", then(`{"error":{"message":"${MARKER}"}}`), REPORTED],
    ["a typed error", then(`{"type":"error","message":"${MARKER}"}`), REPORTED],
    ["a named error", `event: error\n${then('{"choices":[]}')}`, REPORTED],
  ])("ends with one error event after %s", async (_name, rest, message) => {
    const fake = await provider(events(chunk("a") + rest));
    expect(await answerOf(fake.url)).toBe(sent("a") + sentError(message));
  });

  it("fails an answer that ends without any text", async () => {
    const fake = await provider(events(DONE));
    expect(await answerOf(fake.url)).toBe(sentError(EMPTY));
  });

  it("fails an answer whose bytes are not UTF-8", async () => {
    const [before, after] = chunk("?").split("?");
    const fake = await provider(
      events(
        Buffer.concat([
          Buffer.from(before!),
          Buffer.from([0xff]),
          Buffer.from(after! + DONE),
        ]),
      ),
    );
    expect(await answerOf(fake.url)).toBe(sentError(CUT_OFF));
  });

  it("fails when the connection breaks", async () => {
    const fake = await provider((res) => {
      res.writeHead(200);
      res.write(chunk("a"), () => setTimeout(() => res.destroy(), 20));
    });
    expect(await answerOf(fake.url)).toBe(sent("a") + sentError(CUT_OFF));
  });

  it("stops an answer over 4 MiB and closes the connection", async () => {
    const line = `: ${"x".repeat(64 * 1024)}\n`;
    const fake = await provider((res) => {
      res.writeHead(200);
      for (let i = 0; i < 70; i++) res.write(line);
    });
    expect(await answerOf(fake.url)).toBe(sentError(TOO_LONG));
    await fake.seen[0]!.closed;
  });

  it("takes an answer just under 4 MiB", async () => {
    const line = `: ${"x".repeat(64 * 1024 - 3)}\n`;
    const fake = await provider(events(line.repeat(63) + chunk("a") + DONE));
    expect(await answerOf(fake.url)).toBe(sent("a") + SENT_DONE);
  });

  it("stops an endless line", async () => {
    const fake = await provider((res) => {
      res.writeHead(200);
      res.write(`data: ${"x".repeat(1_100_000)}`);
    });
    expect(await answerOf(fake.url)).toBe(sentError(TOO_LONG));
    await fake.seen[0]!.closed;
  });

  it("ends at the deadline when no headers arrive", async () => {
    const fake = await provider(() => {});
    const result = await adapterFor(fake.url, 200).streamProxy(request);
    expect(result).toMatchObject({ success: false, error: { message: LATE } });
    await fake.seen[0]!.closed;
  });

  it("closes the connection when the provider keeps it open after the end", async () => {
    const fake = await provider((res) => {
      res.writeHead(200);
      res.write(chunk("a") + DONE);
    });
    expect(await answerOf(fake.url)).toBe(sent("a") + SENT_DONE);
    await fake.seen[0]!.closed;
  });

  it("ends the call of a refused request", async () => {
    const fake = await provider((res) => {
      res.writeHead(500);
      res.write(MARKER);
    });
    const spy = vi.spyOn(globalThis, "fetch");
    const result = await adapterFor(fake.url).streamProxy(request);
    expect(result).toMatchObject({
      success: false,
      error: { statusCode: 500 },
    });
    expect(spy.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    spy.mockRestore();
    await fake.seen[0]!.closed;
  });
});

// On Node 22, after a collection, a `fetch` with `redirect: "error"` can stop
// passing its signal to a body being read, so these collect before it fires.
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
async function collect() {
  for (let i = 0; i < 5; i++) {
    await new Promise((done) => setImmediate(done));
    gc();
  }
}

describe("a collection while the answer is running", () => {
  async function started(signal?: AbortSignal, timeoutMs?: number) {
    const fake = await hanging();
    const result = await adapterFor(fake.url, timeoutMs).streamProxy({
      ...request,
      signal,
    });
    if (!result.success) throw new Error("expected a stream");
    const reader = result.value.getReader();
    await reader.read();
    await collect();
    const next = async () =>
      new TextDecoder().decode((await reader.read()).value);
    return { fake, next };
  }

  it("does not lose the deadline", async () => {
    const { fake, next } = await started(undefined, 500);
    expect(await next()).toBe(sentError(LATE));
    await fake.seen[0]!.closed;
  });

  it("does not lose the caller's cancel", async () => {
    const controller = new AbortController();
    const { fake } = await started(controller.signal);
    controller.abort();
    await fake.seen[0]!.closed;
  });
});

describe("cancelling", () => {
  it("cancels the request while it waits for headers", async () => {
    const controller = new AbortController();
    const fake = await provider(() => controller.abort());
    const result = await adapterFor(fake.url).streamProxy({
      ...request,
      signal: controller.signal,
    });
    expect(result.success).toBe(false);
    await fake.seen[0]!.closed;
  });

  it("cancels the request when the reader goes away", async () => {
    const fake = await hanging();
    const result = await adapterFor(fake.url).streamProxy(request);
    if (!result.success) throw new Error("expected a stream");
    const reader = result.value.getReader();
    await reader.read();
    await reader.cancel();
    await fake.seen[0]!.closed;
  });
});

describe("what is left after a call", () => {
  afterEach(() => vi.useRealTimers());

  const listeners = (signal: AbortSignal) =>
    getEventListeners(signal, "abort").length;

  /** A call against a stand-in `fetch`, with timers that can be counted. */
  async function call(respond: () => Response) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const caller = new AbortController();
    let given: AbortSignal | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      given = init.signal!;
      return respond();
    });
    const result = await adapterFor("http://127.0.0.1:9/v1").streamProxy({
      ...request,
      signal: caller.signal,
    });
    const left = () => {
      expect(listeners(caller.signal)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(given!.aborted).toBe(true);
    };
    return { result, left };
  }

  /** A body that sends `text` and stays open; `cancel` sees it let go. */
  const open = (text: string, cancel = () => {}) =>
    new Response(
      new ReadableStream({
        start: (controller) => controller.enqueue(bytes(text)),
        cancel,
      }),
    );

  it.each([
    ["a normal end", chunk("a") + DONE],
    ["an error end", "data: x\n\n"],
  ])("is nothing after %s", async (_name, body) => {
    const { result, left } = await call(() => open(body));
    if (!result.success) throw new Error("expected a stream");
    await new Response(result.value).text();
    left();
  });

  it("is nothing after the reader cancels", async () => {
    const { result, left } = await call(() => open(chunk("a")));
    if (!result.success) throw new Error("expected a stream");
    const reader = result.value.getReader();
    await reader.read();
    await reader.cancel();
    left();
  });

  it.each([
    ["a refused request", () => new Response("no", { status: 500 })],
    [
      "a thrown fetch",
      () => {
        throw new TypeError("no");
      },
    ],
  ])("is nothing after %s", async (_name, respond) => {
    const { result, left } = await call(respond);
    expect(result.success).toBe(false);
    left();
  });

  it("sends nothing for a signal that has already fired", async () => {
    const fake = await provider(events(chunk("a") + DONE));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const caller = AbortSignal.abort();
    const result = await adapterFor(fake.url).streamProxy({
      ...request,
      signal: caller,
    });
    expect(result.success).toBe(false);
    expect(fake.seen).toHaveLength(0);
    expect(listeners(caller)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets the body go once when the signal fires after the headers", async () => {
    const caller = new AbortController();
    const cancel = vi.fn();
    vi.stubGlobal("fetch", async () => {
      caller.abort();
      return open("", cancel);
    });
    const result = await adapterFor("http://127.0.0.1:9/v1").streamProxy({
      ...request,
      signal: caller.signal,
    });
    if (!result.success) throw new Error("expected a stream");
    expect(await new Response(result.value).text()).toBe(sentError(CUT_OFF));
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
