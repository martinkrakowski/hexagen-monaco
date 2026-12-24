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

/**
 * A JSON parse error quotes the text it could not read, so it is replaced.
 * Every other value passes through unchanged.
 */
export function withoutResponseText(error: unknown): Error {
  if (error instanceof SyntaxError) {
    return new Error(UNREADABLE_PROVIDER_RESPONSE);
  }
  return error instanceof Error ? error : new Error(String(error));
}
