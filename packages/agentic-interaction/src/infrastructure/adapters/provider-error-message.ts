import { PROVIDER_TIMEOUT_MESSAGE } from "../../domain/ports/llm-provider.port";

/**
 * Fixed texts for model provider failures. These messages reach clients, so
 * they depend on the HTTP status alone and never on what the provider sent.
 *
 * No text holds three digits in a row: the streaming fallback chain reads the
 * first such run of a message as the HTTP status.
 */

export const UNREADABLE_PROVIDER_RESPONSE =
  "The model provider returned an unreadable response";

const BY_STATUS: Readonly<Record<number, string>> = {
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

export function providerStatusMessage(status: number): string {
  return (
    BY_STATUS[status] ??
    (status >= 500
      ? "The model provider is unavailable"
      : "The model provider could not complete the request")
  );
}

const FAILED_REQUEST = "The request to the model provider failed";

/**
 * A thrown message can quote what was sent or received (a header value, a part
 * of the response), so only the error's name is kept. An abort passes through:
 * the runtime writes it, and callers act on it.
 */
export function providerThrownError(error: unknown): Error {
  if (error instanceof DOMException && error.name === "AbortError") {
    return error;
  }
  const name = error instanceof Error ? error.name : "Error";
  const message =
    name === "SyntaxError"
      ? UNREADABLE_PROVIDER_RESPONSE
      : name === "TimeoutError"
        ? PROVIDER_TIMEOUT_MESSAGE
        : FAILED_REQUEST;
  return Object.assign(new Error(message), { name });
}
