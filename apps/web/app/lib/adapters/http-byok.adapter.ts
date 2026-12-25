import type { Result } from "@hexagen/shared";
import type { ByokProvider } from "@hexagen/byok";
import { fetchWithCsrf } from "../csrf-fetch";

/**
 * Client gateway for a user's own provider keys. It never throws, sends a key
 * only in the body of the save request, and turns a refusal into a fixed
 * sentence, so what a server or a provider said is not shown as it is.
 */

/** What the server tells about a saved key. */
export interface SavedKey {
  provider: ByokProvider;
  lastFour: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface ByokGatewayError {
  /** HTTP status, or 0 when no usable answer arrived. */
  status: number;
  /** Ready to show. */
  message: string;
}

export const PROVIDER_NAMES: Record<ByokProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  cohere: "Cohere",
};

const GENERAL = "Something went wrong with your key. Please try again.";

const CODE_SENTENCES: Readonly<Record<string, string>> = {
  no_key: "No key is saved for this provider.",
  key_unreadable: "The saved key can no longer be read. Please save it again.",
  store_unavailable:
    "Saved keys are not available right now. Please try again in a moment.",
  rate_limited: "Too many requests. Please try again in a minute.",
  provider_unavailable:
    "Chat with your own key is not available for this provider yet.",
  unknown_model: "This model is not available.",
  invalid_request: "The request was not accepted.",
  invalid_key_format:
    "This does not have the form of a key for the selected provider.",
  provider_error: "The model provider could not complete the request.",
};

/** For these codes the server picks its text from its own fixed list. */
const SERVER_TEXT_CODES = new Set(["invalid_key_format", "provider_error"]);

/** For an answer that carries no code this client knows. */
const STATUS_SENTENCES: Readonly<Record<number, string>> = {
  400: "The request was not accepted.",
  401: "You are signed out. Sign in again to manage your key.",
  413: "The request was too large.",
  429: "Too many requests. Please try again in a minute.",
};

function sentenceFor(status: number, body: unknown): string {
  const { error, message } = (body ?? {}) as Record<string, unknown>;
  if (typeof error === "string" && Object.hasOwn(CODE_SENTENCES, error)) {
    return SERVER_TEXT_CODES.has(error) && typeof message === "string"
      ? message
      : CODE_SENTENCES[error];
  }
  return STATUS_SENTENCES[status] ?? GENERAL;
}

function isSavedKey(value: unknown): value is SavedKey {
  const key = value as Partial<SavedKey> | null;
  return (
    typeof key?.provider === "string" &&
    Object.hasOwn(PROVIDER_NAMES, key.provider) &&
    typeof key.lastFour === "string" &&
    typeof key.createdAt === "string" &&
    (key.lastUsedAt === null || typeof key.lastUsedAt === "string")
  );
}

export class HttpByokAdapter {
  constructor(private readonly fetchImpl: typeof fetch = fetchWithCsrf) {}

  private async request(
    url: string,
    init?: RequestInit,
  ): Promise<Result<unknown, ByokGatewayError>> {
    let status = 0;
    try {
      const response = await this.fetchImpl(url, init);
      status = response.status;
      const body: unknown = await response.json().catch(() => null);
      if (response.ok && body !== null) {
        return { success: true, value: body };
      }
      return {
        success: false,
        error: { status, message: sentenceFor(status, body) },
      };
    } catch {
      return {
        success: false,
        error: {
          status,
          message: "Could not reach the server. Please try again.",
        },
      };
    }
  }

  private post(url: string, body: Record<string, string>) {
    return this.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async status(): Promise<Result<SavedKey[], ByokGatewayError>> {
    const result = await this.request("/api/byok/status", {
      cache: "no-store",
    });
    if (!result.success) return result;
    const keys = (result.value as { keys?: unknown }).keys;
    if (!Array.isArray(keys) || !keys.every(isSavedKey)) {
      return { success: false, error: { status: 200, message: GENERAL } };
    }
    return { success: true, value: keys };
  }

  async save(
    provider: ByokProvider,
    apiKey: string,
  ): Promise<Result<void, ByokGatewayError>> {
    const result = await this.post("/api/byok/encrypt", { provider, apiKey });
    return result.success ? { success: true, value: undefined } : result;
  }

  async remove(
    provider: ByokProvider,
  ): Promise<Result<void, ByokGatewayError>> {
    const result = await this.post("/api/byok/revoke", { provider });
    return result.success ? { success: true, value: undefined } : result;
  }
}
