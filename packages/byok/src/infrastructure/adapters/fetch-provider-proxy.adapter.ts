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

const MAX_FRAME_CHARS = 1_000_000;
const FRAME_END = /\r\n\r\n|\n\n|\r\r/;
const REPORTED = "The model provider reported an error";
// The web chat reads the top-level `type` and `message`; `error` is the shape
// of the provider APIs.
const ERROR_LINE = `data: ${JSON.stringify({
  type: "error",
  message: REPORTED,
  error: { message: REPORTED, type: "provider_error" },
})}`;
const ERROR_FRAME = `${ERROR_LINE}\n\n`;

function isErrorJson(text: string): boolean {
  try {
    const value = JSON.parse(text) as {
      error?: unknown;
      type?: unknown;
    } | null;
    return Boolean(value?.error) || value?.type === "error";
  } catch {
    return false;
  }
}

// Readers take the stream line by line and trim each line, which also drops a
// byte order mark, so the lines are checked the same way.
function dataOf(line: string): string | undefined {
  const trimmed = line.trim();
  return trimmed.startsWith("data:") ? trimmed.slice(5).trim() : undefined;
}

/** The frame as it may be passed on, its end included. */
function checkedFrame(frame: string, end: string): string {
  // Lines at even places, their endings at odd ones.
  const parts = frame.split(/(\r\n|\n|\r)/);
  if (parts.some((part) => /^event: ?error$/.test(part.trim()))) {
    return ERROR_FRAME;
  }
  let replaced = false;
  const kept = parts.map((part) => {
    const data = dataOf(part);
    if (data === undefined || !isErrorJson(data)) return part;
    replaced = true;
    return ERROR_LINE;
  });
  // A reader may drop a line that nothing ends, so the frame is always closed.
  if (replaced) return `${kept.join("")}\n\n`;
  // One value over several data lines, or a bare JSON body in place of events.
  const data = parts
    .map(dataOf)
    .filter((value) => value !== undefined && value !== "[DONE]")
    .join("\n");
  return isErrorJson(data || frame.trim()) ? ERROR_FRAME : frame + end;
}

// A successful status does not end the provider's chance to report a failure:
// it can arrive as a frame of the stream. Each whole frame is checked, and an
// error frame is replaced. All other frames pass through as they were.
function withFixedErrorFrames(
  source: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const encoder = new TextEncoder();
  let pending = "";

  function takeWholeFrames(): string {
    let out = "";
    let match: RegExpExecArray | null;
    while ((match = FRAME_END.exec(pending))) {
      out += checkedFrame(pending.slice(0, match.index), match[0]);
      pending = pending.slice(match.index + match[0].length);
    }
    return out;
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        let out = "";
        while (!out) {
          const { done, value } = await reader.read();
          if (done) {
            pending += decoder.decode();
            if (pending)
              controller.enqueue(encoder.encode(checkedFrame(pending, "")));
            controller.close();
            return;
          }
          pending += decoder.decode(value, { stream: true });
          out = takeWholeFrames();
          if (pending.length > MAX_FRAME_CHARS) throw new Error("frame limit");
        }
        controller.enqueue(encoder.encode(out));
      } catch {
        reader.cancel().catch(() => {});
        controller.error(
          new Error("Could not read the model provider response"),
        );
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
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
      return ok(withFixedErrorFrames(response.body)) as Result<
        ReadableStream<Uint8Array>,
        ByokError
      >;
    } catch (error) {
      return err(thrownError(error));
    }
  }
}
