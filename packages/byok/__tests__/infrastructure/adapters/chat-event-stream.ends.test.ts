/**
 * How an own-key answer ends, what a refusal becomes, and which lines and
 * choices of the provider's stream are read.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FetchProviderProxyAdapter } from "../../../src/infrastructure/adapters/fetch-provider-proxy.adapter.js";

const MARKER = "MARKER0provider0text";

const frame = (choice: Record<string, unknown>) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`;
const chunk = (content: string) => frame({ delta: { content } });
const reason = (finish_reason: unknown) => frame({ delta: {}, finish_reason });
const refuse = (refusal: unknown) => frame({ delta: { refusal } });
const DONE = "data: [DONE]\n\n";

const sent = (content: string) =>
  `data: ${JSON.stringify({ type: "chunk", content })}\n\n`;
const sentError = (message: string) =>
  `data: ${JSON.stringify({ type: "error", message })}\n\n`;
const SENT_DONE = 'data: {"type":"done"}\n\n';
const sentCut = (cut: string) => `data: {"type":"done","cut":"${cut}"}\n\n`;

const CUT_OFF = "The answer from the model provider was cut off";
const UNREADABLE = "The model provider returned an unreadable response";
const TOO_LONG = "The answer from the model provider is too long";
const EMPTY = "The model provider returned no text";
const NO_ROOM = "The answer limit was used up before any text was written";
const WITHHELD = "The model provider withheld the answer";

/** What the chat is sent for a provider body that arrives in one piece. */
async function answerTo(body: string) {
  vi.stubGlobal("fetch", async () => new Response(body));
  const result = await new FetchProviderProxyAdapter().streamProxy({
    rawKey: "test-key",
    provider: "openai",
    payload: {},
  });
  if (!result.success) throw new Error("expected a stream");
  return new Response(result.value).text();
}

afterEach(() => vi.unstubAllGlobals());

describe("how an answer ends", () => {
  it.each(["length", "content_filter"])(
    "says that the text was cut for %s",
    async (cut) => {
      expect(await answerTo(chunk("a") + reason(cut) + DONE)).toBe(
        sent("a") + sentCut(cut),
      );
    },
  );

  it.each(["stop", "tool_calls", "function_call", MARKER, null, 7])(
    "ends with a plain done for the reason %s",
    async (value) => {
      expect(await answerTo(chunk("a") + reason(value) + DONE)).toBe(
        sent("a") + SENT_DONE,
      );
    },
  );

  it.each([
    ["length", NO_ROOM],
    ["content_filter", WITHHELD],
    ["stop", EMPTY],
  ])("says why there is no text for %s", async (value, message) => {
    expect(await answerTo(reason(value) + DONE)).toBe(sentError(message));
  });

  it.each([
    [
      "another choice's",
      frame({ index: 1, finish_reason: "length" }) + reason("stop"),
    ],
    ["a later", reason("stop") + reason("length")],
  ])("does not take %s reason", async (_name, frames) => {
    expect(await answerTo(chunk("a") + frames + DONE)).toBe(
      sent("a") + SENT_DONE,
    );
  });

  it("is cut off when a reason is not followed by the end mark", async () => {
    expect(await answerTo(chunk("a") + reason("length"))).toBe(
      sent("a") + sentError(CUT_OFF),
    );
  });

  it("keeps the reason past a later frame without choices", async () => {
    const usage = 'data: {"choices":[],"usage":{"total_tokens":3}}\n\n';
    expect(await answerTo(chunk("a") + reason("length") + usage + DONE)).toBe(
      sent("a") + sentCut("length"),
    );
  });
});

describe("a refusal", () => {
  it("is the answer when it stands alone", async () => {
    expect(await answerTo(refuse("No") + refuse(", thanks") + DONE)).toBe(
      sent("No") + sent(", thanks") + SENT_DONE,
    );
  });

  it("starts a new paragraph, once, after text", async () => {
    expect(await answerTo(chunk("a") + refuse("No") + refuse(".") + DONE)).toBe(
      sent("a") + sent("\n\nNo") + sent(".") + SENT_DONE,
    );
  });

  it("follows the text of the same frame", async () => {
    const both = frame({ delta: { refusal: "No", content: "a" } });
    expect(await answerTo(both + DONE)).toBe(sent("a\n\nNo") + SENT_DONE);
  });

  it("is absent when the field is null or empty", async () => {
    const usual = frame({ delta: { content: "a", refusal: null } });
    expect(await answerTo(usual + refuse("") + usual + DONE)).toBe(
      sent("a") + sent("a") + SENT_DONE,
    );
  });

  it("makes a frame unreadable when it is not text", async () => {
    expect(await answerTo(chunk("a") + refuse(7) + DONE)).toBe(
      sent("a") + sentError(UNREADABLE),
    );
  });

  it("is not taken from another choice", async () => {
    const other = frame({ index: 1, delta: { refusal: MARKER } });
    expect(await answerTo(chunk("a") + other + DONE)).toBe(
      sent("a") + SENT_DONE,
    );
  });

  it("can be cut like any text", async () => {
    expect(await answerTo(refuse("No") + reason("content_filter") + DONE)).toBe(
      sent("No") + sentCut("content_filter"),
    );
  });
});

describe("the lines and choices that are read", () => {
  /** A comment line of `length` characters, before an answer. */
  const after = (length: number) =>
    `:${"x".repeat(length - 1)}\n${chunk("a")}${DONE}`;

  it("takes a line of 1,000,000 characters and no longer one", async () => {
    expect(await answerTo(after(1_000_000))).toBe(sent("a") + SENT_DONE);
    expect(await answerTo(after(1_000_001))).toBe(sentError(TOO_LONG));
  });

  it.each([
    ["an empty line", "event: error\n\n"],
    ["another event's name", "event: error\nevent: ping\n"],
  ])("forgets an error event's name after %s", async (_name, lines) => {
    expect(await answerTo(lines + chunk("a") + DONE)).toBe(
      sent("a") + SENT_DONE,
    );
  });

  it("takes the text of the first choice only", async () => {
    const two = JSON.stringify({
      choices: [
        { index: 1, delta: { content: MARKER } },
        { index: 0, delta: { content: "a" } },
      ],
    });
    expect(await answerTo(`data: ${two}\n\n${DONE}`)).toBe(
      sent("a") + SENT_DONE,
    );
  });
});
