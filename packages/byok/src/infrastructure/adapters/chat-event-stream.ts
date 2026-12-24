/**
 * Turns the provider's chat completions stream into the three events the web
 * chat reads: `chunk`, `error` and `done`. Only the text of a delta is copied
 * from the provider; every other byte stays here.
 */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const MAX_LINE_CHARS = 1_000_000;

const CUT_OFF = "The answer from the model provider was cut off";
const TOO_LONG = "The answer from the model provider is too long";
const LATE = "The model provider did not respond in time";
const REPORTED = "The model provider reported an error";
const UNREADABLE = "The model provider returned an unreadable response";
const EMPTY = "The model provider returned no text";

type ChatEvent =
  | { type: "chunk"; content: string }
  | { type: "error"; message: string }
  | { type: "done" };

const failure = (message: string): ChatEvent => ({ type: "error", message });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The text of one `chat.completion.chunk`, or why it cannot be taken. */
function textOf(data: string): { text: string } | { error: string } {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return { error: UNREADABLE };
  }
  if (!isObject(value)) return { error: UNREADABLE };
  if (value.error != null || value.type === "error") {
    return { error: REPORTED };
  }
  // The provider may add kinds of frames; the answer is only in `choices`.
  if (value.choices === undefined) return { text: "" };
  if (!Array.isArray(value.choices)) return { error: UNREADABLE };

  let text = "";
  for (const choice of value.choices) {
    if (!isObject(choice)) return { error: UNREADABLE };
    // One answer is asked for, so any other choice is not part of it.
    if (choice.index !== undefined && choice.index !== 0) continue;
    const delta = choice.delta ?? {};
    if (!isObject(delta)) return { error: UNREADABLE };
    const content = delta.content ?? "";
    if (typeof content !== "string") return { error: UNREADABLE };
    text += content;
  }
  return { text };
}

/** Reads the provider's stream line by line, whatever the reads cut. */
function lineReader() {
  let pending = "";
  // A CR ends a line at once; an LF that follows it belongs to the same end.
  let afterCr = false;
  let namedError = false;
  let sawText = false;
  let ended = false;
  let events: ChatEvent[] = [];

  function end(event: ChatEvent) {
    events.push(event);
    ended = true;
  }

  function take(line: string) {
    if (line === "") {
      namedError = false;
      return;
    }
    const colon = line.indexOf(":");
    // A line that starts with a colon is a comment.
    if (colon === 0) return;
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") namedError = value === "error";
    if (field !== "data" || value === "") return;

    if (namedError) return end(failure(REPORTED));
    if (value === "[DONE]") {
      return end(sawText ? { type: "done" } : failure(EMPTY));
    }
    const read = textOf(value);
    if ("error" in read) return end(failure(read.error));
    if (read.text) {
      sawText = true;
      events.push({ type: "chunk", content: read.text });
    }
  }

  /** The events that `text` completes. `ended` says that no more will come. */
  return function feed(text: string): {
    events: ChatEvent[];
    ended: boolean;
  } {
    events = [];
    let start = 0;
    if (afterCr && text) {
      if (text.startsWith("\n")) start = 1;
      afterCr = false;
    }
    const breaks = /\r\n?|\n/g;
    breaks.lastIndex = start;
    let match: RegExpExecArray | null;
    while (!ended && (match = breaks.exec(text))) {
      const line = pending + text.slice(start, match.index);
      pending = "";
      start = breaks.lastIndex;
      afterCr = match[0] === "\r" && start === text.length;
      if (line.length > MAX_LINE_CHARS) end(failure(TOO_LONG));
      else take(line);
    }
    if (!ended) {
      pending += text.slice(start);
      if (pending.length > MAX_LINE_CHARS) end(failure(TOO_LONG));
    }
    return { events, ended };
  };
}

/**
 * `signal` is the one the request was made with: when it fires, the answer is
 * over, and its reason tells a passed deadline from a broken stream. `close`
 * ends the call and is called once this stream needs nothing more from it.
 */
export function toChatEvents(
  source: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  close: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  const feed = lineReader();
  let received = 0;
  let cancelled = false;

  // On Node 22, a `fetch` made with `redirect: "error"` can lose the link from
  // its signal to a body being read, after garbage collection. So the reader
  // is cancelled here.
  const drop = () => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", drop);
  if (signal.aborted) drop();

  function release() {
    signal.removeEventListener("abort", drop);
    drop();
    close();
  }

  async function next(): Promise<{ events: ChatEvent[]; ended: boolean }> {
    const stop = (message: string) => ({
      events: [failure(message)],
      ended: true,
    });
    const broken = () =>
      stop(signal.reason?.name === "TimeoutError" ? LATE : CUT_OFF);
    try {
      const { done, value } = await reader.read();
      // Without the provider's end mark the answer is not whole.
      if (done || signal.aborted) return broken();
      received += value.byteLength;
      if (received > MAX_ANSWER_BYTES) return stop(TOO_LONG);
      return feed(decoder.decode(value, { stream: true }));
    } catch {
      return broken();
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let step = await next();
      while (!step.ended && step.events.length === 0) step = await next();
      if (cancelled) return;
      const out = step.events
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("");
      controller.enqueue(encoder.encode(out));
      if (step.ended) {
        release();
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
      release();
    },
  });
}
