import type { Result, ByokError, ByokProvider } from "../../domain/index.js";
import { ok, err } from "../../domain/index.js";
import type {
  ProviderProxyPort,
  ProviderProxyRequest,
  ProviderProxyResponse,
  ProviderStreamProxyRequest,
} from "../../application/ports/out/provider-proxy-port.port.js";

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

export class FetchProviderProxyAdapter implements ProviderProxyPort {
  async proxy(
    request: ProviderProxyRequest,
  ): Promise<Result<ProviderProxyResponse, ByokError>> {
    try {
      const baseUrl = PROVIDER_BASE_URLS[request.provider];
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
    try {
      const baseUrl = PROVIDER_BASE_URLS[request.provider];
      if (!baseUrl) {
        return err({
          kind: "provider_error",
          message: `Unknown provider: ${request.provider}`,
          statusCode: 400,
        } satisfies ByokError);
      }
      const url = `${baseUrl}/chat/completions`;
      const payload = { ...request.payload, stream: true };
      const response = await fetch(url, {
        method: "POST",
        headers: buildProxyHeaders(request.rawKey, request.provider),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(STREAM_TIMEOUT_MS),
      });
      if (!response.ok) {
        return err(statusError(response.status));
      }
      if (!response.body) {
        return err({
          kind: "provider_error",
          message: "Provider returned empty body for streaming request",
          statusCode: 502,
        } satisfies ByokError);
      }
      return ok(response.body) as Result<ReadableStream<Uint8Array>, ByokError>;
    } catch (error) {
      return err(thrownError(error));
    }
  }
}
