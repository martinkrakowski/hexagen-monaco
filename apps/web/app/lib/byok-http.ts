/**
 * What the routes for users' own keys read and answer. A failure is answered
 * with a code and a fixed text, never with what a store, a provider or an
 * exception said.
 */
import { NextRequest, NextResponse } from "next/server";
import type { ByokError, ByokProvider } from "@hexagen/byok";
import { BYOK_CHAT_MODELS } from "./byok-models";
import { readCappedBody } from "./capped-body";
import { guardMutation } from "./request-guards";

export const MAX_KEY_BODY_BYTES = 8 * 1024;

const MESSAGES = {
  no_key: "No key is saved for this provider.",
  key_unreadable: "The saved key can no longer be read. Please save it again.",
  store_unavailable:
    "Saved keys are not available right now. Please try again in a moment.",
  rate_limited: "Too many requests. Please try again in a minute.",
} as const;

/** A JSON answer that no cache may keep. */
export function byokAnswer(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { ...headers, "Cache-Control": "no-store" },
  });
}

function coded(
  error: keyof typeof MESSAGES,
  status: number,
  headers?: Record<string, string>,
): NextResponse {
  return byokAnswer({ error, message: MESSAGES[error] }, status, headers);
}

export function byokFailure(error: ByokError): NextResponse {
  switch (error.kind) {
    case "invalid_key_format":
      // The format check's own text names no part of the key.
      return byokAnswer({ error: error.kind, message: error.message }, 422);
    case "provider_error":
      // The provider adapter picks this text from its own list.
      return byokAnswer({ error: error.kind, message: error.message }, 502);
    case "key_not_found":
    case "key_revoked":
      return coded("no_key", 404);
    case "invalid_ciphertext":
    case "decryption_failed":
      return coded("key_unreadable", 409);
    case "rate_limit_exceeded":
      return coded("rate_limited", 429);
    default:
      return coded("store_unavailable", 503);
  }
}

/** Only the name of a thrown value is safe to log. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * What the own-key routes log about a thrown value: its name, a code that is a
 * plain constant name, and the stack frames. Never the message.
 */
function describeThrown(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const { code } = error as { code?: unknown };
  const named =
    typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)
      ? `${error.name} ${code}`
      : error.name;
  // A stack starts with the message, which may itself look like a frame, so
  // only what follows it is read.
  const stack = error.stack ?? "";
  const at = stack.indexOf(error.message);
  const frames = (at < 0 ? "" : stack.slice(at + error.message.length))
    .split("\n")
    .filter((line) => /^\s+at .*:\d+:\d+\)?$/.test(line));
  return [named, ...frames].join("\n");
}

/** For something thrown while saving, removing, listing or using keys. */
export function byokThrown(action: string, error: unknown): NextResponse {
  // eslint-disable-next-line no-console -- the only trace of the failure
  console.error(`[byok] ${action} failed:`, describeThrown(error));
  return coded("store_unavailable", 503);
}

/**
 * The limit for saving and removing keys: ten a minute for each user, shared
 * by both. The count is held in this process.
 */
export function guardKeyChange(
  request: NextRequest,
  userId: string,
): NextResponse | null {
  const gate = guardMutation(request, {
    maxRequests: 10,
    windowMs: 60_000,
    keyPrefix: "byok",
    identifier: userId,
  });
  if (!gate) return null;
  if (gate.status === 429) {
    return coded("rate_limited", 429, {
      "Retry-After": gate.headers.get("Retry-After") ?? "60",
    });
  }
  gate.headers.set("Cache-Control", "no-store");
  return gate;
}

/** The most output tokens a caller may ask for. */
const MAX_ANSWER_TOKENS = 8192;
/** The limit sent when a caller asks for none: the user pays for each token. */
const DEFAULT_ANSWER_TOKENS = 8192;

const unsetOrWithin = (
  value: unknown,
  min: number,
  max: number,
): value is number | undefined =>
  value === undefined ||
  (typeof value === "number" && value >= min && value <= max);

/** The model and settings of an own-key chat, or the refusal. */
export function ownKeyChatOptions(
  body: { model?: unknown; temperature?: unknown; maxTokens?: unknown },
  provider: ByokProvider,
):
  | { ok: true; model: string; maxTokens: number }
  | { ok: false; response: NextResponse } {
  const refuse = (error: string, message: string, status = 400) => ({
    ok: false as const,
    response: byokAnswer({ error, message }, status),
  });

  const listed = BYOK_CHAT_MODELS[provider];
  if (!listed) {
    return refuse(
      "provider_unavailable",
      "Chat with your own key is not available for this provider yet.",
      422,
    );
  }
  const model = body.model === undefined ? listed.defaultModel : body.model;
  if (typeof model !== "string" || !listed.models.includes(model)) {
    return refuse("unknown_model", "This model is not available.");
  }
  // The temperature is checked and not sent: the listed models reason by
  // default, and a provider may refuse a temperature while a model reasons.
  const { temperature, maxTokens } = body;
  if (!unsetOrWithin(temperature, 0, 2)) {
    return refuse("invalid_request", "'temperature' must be from 0 to 2.");
  }
  if (
    !unsetOrWithin(maxTokens, 1, MAX_ANSWER_TOKENS) ||
    (maxTokens !== undefined && !Number.isInteger(maxTokens))
  ) {
    return refuse(
      "invalid_request",
      `'maxTokens' must be a whole number from 1 to ${MAX_ANSWER_TOKENS}.`,
    );
  }
  return { ok: true, model, maxTokens: maxTokens ?? DEFAULT_ANSWER_TOKENS };
}

/** A body that is a JSON object of at most `maxBytes`, or the refusal. */
export async function readJsonObject(
  request: Request,
  maxBytes: number,
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: NextResponse }
> {
  const refuse = (error: string, status = 400) => ({
    ok: false as const,
    response: byokAnswer({ error }, status),
  });

  const read = await readCappedBody(request, maxBytes);
  if (read.kind === "too-large") return refuse("Request body too large", 413);
  if (read.kind !== "ok") return refuse("Invalid JSON in request body");

  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return refuse("Invalid JSON in request body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return refuse("Request body must be a JSON object");
  }
  return { ok: true, body: body as Record<string, unknown> };
}
