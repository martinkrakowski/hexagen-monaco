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

const FIXED_LINE =
  'data: {"type":"error","message":"The model provider reported an error","error":{"message":"The model provider reported an error","type":"provider_error"}}';
const FIXED_FRAME = `${FIXED_LINE}\n\n`;
const CHUNK = 'data: {"choices":[{"delta":{"content":"an error: é"}}]}\n\n';

/** Streams `parts` through the adapter and returns what the caller reads. */
async function streamed(...parts: Array<string | Uint8Array>) {
  const encoder = new TextEncoder();
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const part of parts) {
              controller.enqueue(
                typeof part === "string" ? encoder.encode(part) : part,
              );
            }
            controller.close();
          },
        }),
      ),
  );
  const result = await adapter.streamProxy(request);
  if (!result.success) throw new Error("expected a stream");
  return new Response(result.value).text();
}

describe("FetchProviderProxyAdapter.streamProxy frames", () => {
  it("passes other frames through unchanged", async () => {
    const body = `: ping\n\n${CHUNK}data: [DONE]\n\n`;
    const bytes = new TextEncoder().encode(body);
    const cut = bytes.indexOf(0xc3) + 1;
    expect(await streamed(bytes.slice(0, cut), bytes.slice(cut))).toBe(body);
  });

  it.each([
    ["a data frame", `data: {"error":{"message":"${MARKER}"}}\n\n`],
    ["CRLF endings", `data: {"error":"${MARKER}"}\r\n\r\n`],
    ["a typed frame", `data: {"type":"error","message":"${MARKER}"}\n\n`],
    ["a named event", `event: error\ndata: ${MARKER}\n\n`],
    ["several data lines", `data: {"error":\ndata: "${MARKER}"}\n\n`],
    ["no final blank line", `data: {"error":"${MARKER}"}`],
    ["a bare JSON body", `{\n  "error": "${MARKER}"\n}\n`],
  ])("replaces an error in %s", async (_name, frame) => {
    expect(await streamed(CHUNK, frame)).toBe(CHUNK + FIXED_FRAME);
  });

  it("replaces an error frame split between reads", async () => {
    expect(await streamed('data: {"err', `or":"${MARKER}"}\n\n`, CHUNK)).toBe(
      FIXED_FRAME + CHUNK,
    );
  });

  it("keeps the frame's other lines", async () => {
    const chunk = CHUNK.trimEnd();
    expect(
      await streamed(`${chunk}\ndata: {"error":"${MARKER}"}\ndata: [DONE]\n\n`),
    ).toBe(`${chunk}\n${FIXED_LINE}\ndata: [DONE]\n\n`);
  });

  it("fails with a fixed message when reading fails", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error(MARKER));
            },
          }),
        ),
    );
    const result = await adapter.streamProxy(request);
    if (!result.success) throw new Error("expected a stream");
    await expect(new Response(result.value).text()).rejects.toThrow(
      "Could not read the model provider response",
    );
  });
});
