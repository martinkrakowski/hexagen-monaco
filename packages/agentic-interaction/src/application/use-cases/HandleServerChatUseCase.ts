import type {
  ServerLLMRequestPort,
  ServerLLMRequest,
  ServerLLMUserInfo,
} from "../ports/in/ServerLLMRequestPort";
import {
  PROVIDER_TIMEOUT_MESSAGE,
  type LLMProviderPort,
  type LLMCompletionRequest,
} from "../../domain/ports/llm-provider.port";

/**
 * Some providers — notably the diffusion-based `inception:mercury-*` models on
 * the cloud chat path — intermittently return a *zero-content* completion: the
 * stream finishes cleanly with no chunks and no error (empirically ~1/3 of
 * longer requests, correlated with a multi-second upstream stall). Left
 * unhandled, the route streams only `data: {type:"done"}` and the client renders
 * an empty assistant bubble — the "text is sent but no response comes back" bug.
 *
 * We retry on an empty completion before giving up, mirroring the
 * staged-generation pipeline's `emptyResponse → retry` guard (see
 * `llm-retry.ts`). Retrying is only safe *before* any content reaches the client;
 * once a chunk is streamed we commit to that attempt (the transcript can't be
 * un-sent). Because the empties stall for tens of seconds, the retry count is
 * also bounded by a wall-clock budget so a slow streak can't exceed the prod
 * edge's request timeout (Apache `Timeout 300`).
 */
const DEFAULT_MAX_ATTEMPTS = 5;

/**
 * Stop retrying once this much wall-clock has elapsed, even if attempts remain —
 * each empty attempt stalls ~45s, so an unbounded count could blow the ~300s
 * edge timeout (which would drop the connection before we can emit an error).
 */
const DEFAULT_RETRY_BUDGET_MS = 240_000;

/** How long a whole request may take, retries included; under the edge's 300s. */
export const CHAT_REQUEST_TIMEOUT_MS = 285_000;

export class HandleServerChatUseCase implements ServerLLMRequestPort {
  private readonly maxAttempts: number;
  private readonly retryBudgetMs: number;

  constructor(
    private readonly llmProvider: LLMProviderPort,
    private readonly defaultModel: string,
    maxAttempts: number = DEFAULT_MAX_ATTEMPTS,
    retryBudgetMs: number = DEFAULT_RETRY_BUDGET_MS,
    private readonly requestTimeoutMs: number = CHAT_REQUEST_TIMEOUT_MS,
  ) {
    // Always make at least one attempt; coerce a misconfigured value (NaN,
    // Infinity, fractional, 0/negative) to a finite sane integer rather than
    // silently disabling all attempts — `Math.max(1, NaN)` is `NaN`, which
    // makes `attempt <= maxAttempts` always false (zero attempts).
    this.maxAttempts = Number.isFinite(maxAttempts)
      ? Math.max(1, Math.floor(maxAttempts))
      : DEFAULT_MAX_ATTEMPTS;
    this.retryBudgetMs = Number.isFinite(retryBudgetMs)
      ? Math.max(0, retryBudgetMs)
      : DEFAULT_RETRY_BUDGET_MS;
  }

  async handleRequest(
    request: ServerLLMRequest,
    _userInfo: ServerLLMUserInfo, // userInfo reserved for future fine-grained ACLs / logging via injected LoggerPort
  ): Promise<ReadableStream<Uint8Array>> {
    // Ends the provider calls: the caller's signal, a cancel of the returned
    // stream, or the time limit of the whole request.
    const abort = new AbortController();
    // Set when nobody is left to read: nothing more is sent.
    let gone = false;
    const leave = () => {
      gone = true;
      abort.abort(new DOMException("The request was cancelled", "AbortError"));
    };

    const completionRequest: LLMCompletionRequest = {
      signal: abort.signal,
      model: this.defaultModel,
      messages: request.messages as Array<{
        role: "system" | "user" | "assistant";
        content: string;
      }>,
    };

    const provider = this.llmProvider;
    const maxAttempts = this.maxAttempts;
    const retryBudgetMs = this.retryBudgetMs;
    const requestTimeoutMs = this.requestTimeoutMs;
    const encoder = new TextEncoder();

    const readableStream = new ReadableStream({
      async start(controller) {
        const send = (frame: Record<string, unknown>) => {
          if (gone) return;
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(frame)}\n\n`),
          );
        };
        if (request.signal?.aborted) leave();
        else request.signal?.addEventListener("abort", leave, { once: true });
        const timer = setTimeout(
          () =>
            abort.abort(
              new DOMException("The request timed out", "TimeoutError"),
            ),
          requestTimeoutMs,
        );

        const startedAt = Date.now();

        try {
          // `pendingError` carries the single error frame to emit before `done`:
          // a hard provider error, a trailing mid-stream error, or — after every
          // attempt came back empty — the empty-response message.
          let emittedContent = false;
          let pendingError: string | null = null;

          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (abort.signal.aborted) {
              pendingError = PROVIDER_TIMEOUT_MESSAGE;
              break;
            }
            let attemptEmitted = false;
            let attemptError: string | null = null;

            for await (const result of provider.streamComplete(
              completionRequest,
            )) {
              if (result.success) {
                if (!result.value) continue; // skip empty deltas
                attemptEmitted = true;
                emittedContent = true;
                send({ type: "chunk", content: result.value });
              } else {
                attemptError =
                  result.error instanceof Error
                    ? result.error.message
                    : String(result.error);
                break;
              }
            }

            // Cut by the time limit: not an empty answer and not a whole one.
            if (abort.signal.aborted && (attemptError || !attemptEmitted)) {
              attemptError = PROVIDER_TIMEOUT_MESSAGE;
            }

            if (attemptEmitted) {
              // Content reached the client — commit to this attempt. Surface any
              // trailing mid-stream error (parity with the prior behavior).
              pendingError = attemptError;
              break;
            }
            if (attemptError) {
              // A hard provider error with no content (bad key, quota, policy).
              // Retrying is unlikely to help and would mask the cause — surface
              // it rather than burn attempts on a deterministic failure.
              pendingError = attemptError;
              break;
            }
            // Empty completion (no content, no error): the provider's
            // empty-output mode. Retry if attempts remain; otherwise this message
            // is what the client will show.
            pendingError = `The model returned an empty response after ${attempt} ${
              attempt === 1 ? "attempt" : "attempts"
            }. Please try again.`;

            // Stop early if another (~tens-of-seconds) attempt would risk
            // exceeding the edge timeout — better to emit our error than have the
            // proxy drop the connection mid-retry.
            if (Date.now() - startedAt >= retryBudgetMs) break;
          }

          if (pendingError) send({ type: "error", message: pendingError });
          send({ type: "done" });
        } catch (error) {
          const errorMsg =
            error instanceof Error ? error.message : String(error);
          send({ type: "error", message: errorMsg });
          // Terminate the stream consistently with the normal error paths
          // (every stream ends with `done`).
          send({ type: "done" });
        } finally {
          clearTimeout(timer);
          request.signal?.removeEventListener("abort", leave);
          try {
            controller.close();
          } catch {
            // A cancelled stream is closed already.
          }
        }
      },
      cancel: leave,
    });

    return readableStream;
  }
}
