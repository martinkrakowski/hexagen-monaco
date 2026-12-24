import { afterEach, describe, expect, it, vi } from "vitest";
import { FetchProviderProxyAdapter } from "@hexagen/byok";

import { streamCloudChatResponse } from "../hooks/cloud-llm/stream-cloud-chat-response";
import type { CloudLLMState } from "../hooks/useCloudLlm";

const MARKER = "upstream-detail-marker";
const ERROR = `data: {"error":{"message":"${MARKER}"}}`;

/** The provider answers 200 with `body`; returns what the chat shows. */
async function chatState(body: string): Promise<CloudLLMState> {
  vi.stubGlobal("fetch", async () => new Response(body));
  const result = await new FetchProviderProxyAdapter().streamProxy({
    rawKey: "test-key",
    provider: "openai",
    payload: {},
  });
  if (!result.success) throw new Error("expected a stream");

  let state = {
    status: "streaming",
    messages: [{ id: "a", role: "assistant", content: "" }],
  } as unknown as CloudLLMState;
  await streamCloudChatResponse({
    response: new Response(result.value),
    assistantId: "a",
    setState: (next) => {
      state = typeof next === "function" ? next(state) : next;
    },
  });
  return state;
}

afterEach(() => vi.unstubAllGlobals());

const SAID = "The model provider reported an error";
const CUT = "The answer from the model provider was cut off";
const ODD = "The model provider returned an unreadable response";

describe("an error frame in a BYOK stream", () => {
  it.each([
    ["a whole frame", `${ERROR}\n\n`, SAID],
    ["no final newline", ERROR, CUT],
    ["[DONE] after one newline", `${ERROR}\ndata: [DONE]\n\n`, SAID],
    ["a byte order mark", `\uFEFF${ERROR}\n\n`, SAID],
    ["a byte order mark and [DONE]", `\uFEFF${ERROR}\ndata: [DONE]\n\n`, SAID],
    ["a named event", `event: error\ndata: ${MARKER}\ndata: [DONE]\n\n`, SAID],
    [
      "several data lines",
      `data: {"error":\ndata: "x"}\ndata: [DONE]\n\n`,
      ODD,
    ],
  ])("shows a fixed error with %s", async (_name, body, message) => {
    const state = await chatState(body);
    expect(state.status).toBe("error");
    expect(state.errorMessage).toBe(message);
    expect(state.messages).toHaveLength(1);
    expect(JSON.stringify(state)).not.toContain(MARKER);
  });
});

it("shows the text of a provider answer", async () => {
  const state = await chatState(
    'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: [DONE]\n\n',
  );
  expect(state.status).toBe("idle");
  expect(state.messages[0]!.content).toBe("Hello");
});

describe("an answer that says how it ended", () => {
  const delta = (value: object, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ delta: value, finish_reason }] })}\n\n`;

  it.each([
    ["text cut at the limit", delta({ content: "Hello" }, "length"), "Hello"],
    ["a filtered text", delta({ content: "Hi" }, "content_filter"), "Hi"],
    ["a refusal alone", delta({ refusal: "I cannot." }), "I cannot."],
  ])("shows %s as the text", async (_name, frame, text) => {
    const state = await chatState(`${frame}data: [DONE]\n\n`);
    expect(state.status).toBe("idle");
    expect(state.errorMessage).toBeUndefined();
    expect(state.messages[0]!.content).toBe(text);
  });
});
