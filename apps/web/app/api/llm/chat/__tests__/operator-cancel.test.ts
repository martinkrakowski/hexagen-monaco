// @vitest-environment node
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock(
  "next-auth/jwt",
  async () =>
    (await import("../../../../../test-support/signed-in")).signedInJwt,
);
// Only the session and the own-key store are stood in for. The provider wiring,
// the adapter, the use cases and the daily count are the real ones, and the
// provider is a server on loopback.
vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => null) }));
vi.mock("@/lib/auth.js", () => ({ authOptions: {} }));
vi.mock("@/lib/byok-wire.js", () => ({ getProxyRequestUseCase: vi.fn() }));

import { POST as chat } from "../route";
import { POST as extract } from "../../../plan/extract-decisions/route";
import { handleGovernanceSuggestions } from "../../../../lib/governance/handlers/suggestions.handler";
import { LlmSuggestionAdapter } from "../../../../lib/governance/adapters/llm-suggestion.adapter";
import { getQuotaStore } from "../../../../../lib/quota-store";

interface ProviderRequest {
  headers: IncomingMessage["headers"];
  body: string;
}

type Answer = (response: ServerResponse, index: number) => void;

let server: Server;
let received: ProviderRequest[];
let answer: Answer;

const delta = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

const sse = (response: ServerResponse, text: string) => {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.end(text);
};

beforeEach(async () => {
  received = [];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += part));
    request.on("end", () => {
      received.push({ headers: request.headers, body });
      answer(response, received.length - 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  vi.stubEnv("WEB_LLM_API_KEY", "made-up-key");
  vi.stubEnv("LLM_BASE_URL", `http://127.0.0.1:${port}/v1`);
  vi.stubEnv("LLM_MODEL", "stub-model");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let callers = 0;

/** A request of its own caller, so that the per-minute limit never applies. */
function post(path: string, body: unknown, signal?: AbortSignal): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      host: "localhost",
      "X-Forwarded-For": `10.0.0.${++callers}`,
    },
    body: JSON.stringify(body),
    signal,
  });
}

const chatRequest = (signal?: AbortSignal) =>
  post(
    "/api/llm/chat",
    { messages: [{ role: "user", content: "hi" }] },
    signal,
  );

const DONE = 'data: {"type":"done"}\n\n';
const chunk = (content: string) =>
  `data: {"type":"chunk","content":"${content}"}\n\n`;
const failure = (message: string) =>
  `data: {"type":"error","message":"${message}"}\n\n`;

describe("POST /api/llm/chat on the server key: the bytes of a normal request", () => {
  it("streams an answer, and sends the provider the same request", async () => {
    answer = (response) =>
      sse(response, `${delta("Hello")}${delta(" world")}data: [DONE]\n\n`);

    const response = await chat(chatRequest());

    assert.equal(
      await response.text(),
      `${chunk("Hello")}${chunk(" world")}${DONE}`,
    );
    assert.equal(received.length, 1);
    assert.equal(
      received[0].body,
      '{"model":"stub-model","messages":[{"role":"user","content":"hi"}],"temperature":0.7,"max_tokens":2048,"stream":true}',
    );
    assert.equal(received[0].headers.authorization, "Bearer made-up-key");
    assert.equal(received[0].headers["content-type"], "application/json");
  });

  it("retries two empty answers and streams the third", async () => {
    answer = (response, index) =>
      sse(response, index < 2 ? "data: [DONE]\n\n" : delta("late"));

    const response = await chat(chatRequest());

    assert.equal(await response.text(), `${chunk("late")}${DONE}`);
    assert.equal(received.length, 3);
  });

  it("reports a provider that fails after some text", async () => {
    answer = (response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(delta("part"), () =>
        setTimeout(() => response.destroy(), 50),
      );
    };

    const response = await chat(chatRequest());

    assert.equal(
      await response.text(),
      `${chunk("part")}${failure("The request to the model provider failed")}${DONE}`,
    );
    assert.equal(received.length, 1);
  });

  it("reports a refused key", async () => {
    answer = (response) => response.writeHead(401).end("no");

    const response = await chat(chatRequest());

    assert.equal(
      await response.text(),
      `${failure("LLM API error: 401 The model provider rejected the API key")}${DONE}`,
    );
    assert.equal(received.length, 1);
  });
});

describe("a model call on the server key, cancelled or over time", () => {
  const TIMED_OUT = "The model provider did not respond in time";

  const routes: Array<
    [string, (signal: AbortSignal) => Promise<Response>, string, number]
  > = [
    ["chat", (signal) => chat(chatRequest(signal)), "", 200],
    [
      "extract-decisions",
      (signal) =>
        extract(
          post("/api/plan/extract-decisions", { transcript: "t" }, signal),
        ),
      '{"error":"The request was cancelled"}',
      502,
    ],
    [
      "suggestions",
      (signal) =>
        handleGovernanceSuggestions(
          post(
            "/api/governance/suggestions",
            { manifestYaml: "bounded_contexts: []" },
            signal,
          ),
          { suggestions: new LlmSuggestionAdapter() },
        ),
      '{"suggestions":[],"error":"The request was cancelled"}',
      200,
    ],
  ];

  /** Headers at once, then nothing. Resolves with the connection's end. */
  function stall(): Promise<{ closed: Promise<void> }> {
    return new Promise((arrived) => {
      answer = (response) => {
        response.flushHeaders();
        arrived({
          closed: new Promise((resolve) => response.on("close", resolve)),
        });
      };
    });
  }

  function counts() {
    const store = getQuotaStore();
    return {
      consume: vi.spyOn(store, "consume"),
      refund: vi.spyOn(store, "refund"),
    };
  }

  it.each(routes)(
    "%s: ends the call when the caller leaves, and keeps the count",
    async (_name, call, body, status) => {
      const { consume, refund } = counts();
      const logged = [
        vi.spyOn(console, "log"),
        vi.spyOn(console, "warn"),
        vi.spyOn(console, "error"),
      ];
      const caller = new AbortController();
      const arrived = stall();
      const pending = call(caller.signal);
      const { closed } = await arrived;

      caller.abort();

      await closed;
      const response = await pending;
      assert.equal(response.status, status);
      assert.equal(await response.text(), body);
      assert.equal(received.length, 1);
      assert.equal(consume.mock.calls.length, 1);
      assert.equal(refund.mock.calls.length, 0);
      assert.equal(logged.flatMap((spy) => spy.mock.calls).length, 0);
    },
  );

  const late: Record<string, [string, number]> = {
    chat: [`${failure(TIMED_OUT)}${DONE}`, 200],
    "extract-decisions": [`{"error":"${TIMED_OUT}"}`, 502],
    suggestions: [`{"suggestions":[],"error":"${TIMED_OUT}"}`, 200],
  };

  it.each(routes)(
    "%s: ends the call at its deadline, and keeps the count",
    async (name, call) => {
      const { consume, refund } = counts();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const arrived = stall();
        const pending = call(new AbortController().signal).then(
          async (response) => [await response.text(), response.status],
        );
        const { closed } = await arrived;

        await vi.advanceTimersByTimeAsync(120_000);

        await closed;
        assert.deepEqual(await pending, late[name]);
        assert.equal(received.length, 1);
        assert.equal(consume.mock.calls.length, 1);
        assert.equal(refund.mock.calls.length, 0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
