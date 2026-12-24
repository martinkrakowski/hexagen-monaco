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

describe("an error frame in a BYOK stream", () => {
  it.each([
    ["a whole frame", `${ERROR}\n\n`],
    ["no final newline", ERROR],
    ["[DONE] after one newline", `${ERROR}\ndata: [DONE]\n\n`],
    ["a byte order mark", `\uFEFF${ERROR}\n\n`],
    ["a byte order mark and [DONE]", `\uFEFF${ERROR}\ndata: [DONE]\n\n`],
    ["a named event", `event: error\ndata: ${MARKER}\ndata: [DONE]\n\n`],
    ["several data lines", `data: {"error":\ndata: "x"}\ndata: [DONE]\n\n`],
  ])("shows a fixed error with %s", async (_name, body) => {
    const state = await chatState(body);
    expect(state.status).toBe("error");
    expect(state.errorMessage).toBe("The model provider reported an error");
    expect(JSON.stringify(state).length).toBeGreaterThan(0);
    expect(JSON.stringify(state)).not.toContain(MARKER);
  });
});
