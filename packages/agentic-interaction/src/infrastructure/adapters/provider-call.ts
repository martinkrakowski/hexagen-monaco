/**
 * One request to a model provider, ended by its caller or by its deadline.
 *
 * Used in the browser bundle too: no `node:` imports.
 */

export interface ProviderCall {
  /** Aborts with an `AbortError` or a `TimeoutError` made here. */
  readonly signal: AbortSignal;
  /** Removes the timer and the listener. Call it on every way out. */
  close(): void;
}

export function openProviderCall(
  caller: AbortSignal | undefined,
  timeoutMs: number,
): ProviderCall {
  const controller = new AbortController();
  // The caller's own reason is not passed on: only the two names below are
  // known to whoever handles the failure.
  const cancel = () =>
    controller.abort(
      new DOMException("The request was cancelled", "AbortError"),
    );
  if (caller?.aborted) cancel();
  else caller?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("The request timed out", "TimeoutError"),
      ),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    close() {
      clearTimeout(timer);
      caller?.removeEventListener("abort", cancel);
    },
  };
}

export interface ProviderBody {
  /**
   * The next chunk. Rejects with the signal's reason once the call is aborted,
   * so a body that was cut short never reads as complete.
   */
  read(): Promise<ReadableStreamReadResult<Uint8Array>>;
  /** Cancels a body that was not read to its end. */
  close(): void;
}

/**
 * Reads a response body under `signal`. The reader is cancelled here rather
 * than left to `fetch`: a waiting read then ends with any body.
 */
export function openProviderBody(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): ProviderBody {
  const reader = stream.getReader();
  let ended = false;
  const cancel = () => {
    // A body that `fetch` has already failed rejects the cancel.
    reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  return {
    async read() {
      try {
        const result = await reader.read();
        signal.throwIfAborted();
        ended = result.done;
        return result;
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      }
    },
    close() {
      signal.removeEventListener("abort", cancel);
      if (!ended) cancel();
    },
  };
}

/** The whole body as text, as `response.text()` gives it. */
export async function readProviderText(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) return "";
  const body = openProviderBody(response.body, signal);
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await body.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    body.close();
  }
}
