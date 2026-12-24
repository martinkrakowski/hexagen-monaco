import type { Result, ByokError, ByokProvider } from "../../domain/index.js";
import { ok, err } from "../../domain/index.js";
import type {
  ProviderProxyPort,
  ProviderProxyRequest,
  ProviderProxyResponse,
  ProviderStreamProxyRequest,
} from "../../application/ports/out/provider-proxy-port.port.js";
import { toChatEvents } from "./chat-event-stream.js";

const PROVIDER_BASE_URLS: Record<ByokProvider, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  cohere: "https://api.cohere.ai/v1",
};

const STREAM_TIMEOUT_MS = 120_000;

function buildProxyHeaders(
  rawKey: string,
  provider: ByokProvider,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${rawKey}`,
  };
  if (provider === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
  }
  return headers;
}

// These messages reach the client, so they depend only on the class of the
// failure and never on what the provider or the runtime reported.
const STATUS_MESSAGES: Readonly<Record<number, string>> = {
  400: "The model provider rejected the request",
  401: "The model provider rejected the API key",
  403: "The model provider refused access",
  404: "The model or endpoint was not found",
  408: "The model provider did not respond in time",
  413: "The request is too large for the model provider",
  422: "The model provider rejected the request",
  429: "The model provider rate limit was reached",
  504: "The model provider did not respond in time",
};

function statusError(status: number): ByokError {
  return {
    kind: "provider_error",
    message:
      STATUS_MESSAGES[status] ??
      (status >= 500
        ? "The model provider is unavailable"
        : "The model provider could not complete the request"),
    statusCode: status,
  };
}

function thrownError(error: unknown): ByokError {
  const name = error instanceof Error ? error.name : "";
  return {
    kind: "provider_error",
    message:
      name === "TimeoutError"
        ? "The model provider did not respond in time"
        : name === "SyntaxError"
          ? "The model provider returned an unreadable response"
          : "Could not reach the model provider",
    statusCode: 502,
  };
}

/**
 * One call to a provider. It ends at the deadline, when the caller's signal
 * fires, or on `close`, which also lets go of the timer and the listener.
 */
function openCall(timeoutMs: number, caller: AbortSignal | undefined) {
  const call = new AbortController();
  const leave = () => call.abort(caller?.reason);
  const timer = setTimeout(
    () => call.abort(new DOMException("deadline", "TimeoutError")),
    timeoutMs,
  );
  caller?.addEventListener("abort", leave);
  if (caller?.aborted) leave();
  const close = () => {
    clearTimeout(timer);
    caller?.removeEventListener("abort", leave);
    call.abort();
  };
  return { call, close };
}

export interface FetchProviderProxyOptions {
  /** Where each provider is reached. For tests against a local server. */
  readonly baseUrls?: Partial<Record<ByokProvider, string>>;
  /** The deadline of one streamed call, headers and body together. */
  readonly timeoutMs?: number;
}

export class FetchProviderProxyAdapter implements ProviderProxyPort {
  private readonly baseUrls: Record<ByokProvider, string>;
  private readonly timeoutMs: number;

  constructor(options: FetchProviderProxyOptions = {}) {
    this.baseUrls = { ...PROVIDER_BASE_URLS, ...options.baseUrls };
    this.timeoutMs = options.timeoutMs ?? STREAM_TIMEOUT_MS;
  }

  async proxy(
    request: ProviderProxyRequest,
  ): Promise<Result<ProviderProxyResponse, ByokError>> {
    try {
      const baseUrl = this.baseUrls[request.provider];
      if (!baseUrl) {
        return err({
          kind: "provider_error",
          message: `Unknown provider: ${request.provider}`,
          statusCode: 400,
        } satisfies ByokError);
      }
      const url = `${baseUrl}/chat/completions`;
      const response = await fetch(url, {
        method: "POST",
        headers: buildProxyHeaders(request.rawKey, request.provider),
        body: JSON.stringify(request.payload),
        // A redirect would carry the key and the prompt somewhere else.
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        return err(statusError(response.status));
      }
      const data = (await response.json()) as Record<string, unknown>;
      return ok({ data, statusCode: response.status }) as Result<
        ProviderProxyResponse,
        ByokError
      >;
    } catch (error) {
      return err(thrownError(error));
    }
  }

  async streamProxy(
    request: ProviderStreamProxyRequest,
  ): Promise<Result<ReadableStream<Uint8Array>, ByokError>> {
    // The stream reader knows one provider's frames only.
    if (request.provider !== "openai") {
      return err({
        kind: "provider_error",
        message: "Streaming is not available for this provider",
        statusCode: 400,
      } satisfies ByokError);
    }
    const { call, close } = openCall(this.timeoutMs, request.signal);
    const { signal } = call;
    try {
      const url = `${this.baseUrls[request.provider]}/chat/completions`;
      const payload = { ...request.payload, stream: true };
      const response = await fetch(url, {
        method: "POST",
        headers: buildProxyHeaders(request.rawKey, request.provider),
        body: JSON.stringify(payload),
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        close();
        return err(statusError(response.status));
      }
      if (!response.body) {
        close();
        return err({
          kind: "provider_error",
          message: "Provider returned empty body for streaming request",
          statusCode: 502,
        } satisfies ByokError);
      }
      return ok(toChatEvents(response.body, signal, close)) as Result<
        ReadableStream<Uint8Array>,
        ByokError
      >;
    } catch (error) {
      close();
      return err(thrownError(error));
    }
  }
}
