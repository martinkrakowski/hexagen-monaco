import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth.js";
import { HandleServerChatUseCase } from "@hexagen/agentic-interaction";
import { createLLMProvider, resolveWebLlmApiKey } from "@/lib/wire.shared";
import {
  byokFailure,
  byokThrown,
  errorName,
  ownKeyChatOptions,
  readJsonObject,
} from "@/lib/byok-http.js";
import { getProxyRequestUseCase } from "@/lib/byok-wire.js";
import { SSE_HEADERS } from "@/lib/sse-helpers";
import { enforceDailyQuota } from "../../../../lib/enforce-quota";
import { checkRateLimit } from "../../../../lib/rate-limiter";
import { checkChatMessages } from "../../../../lib/chat-request-limits";
import type { ChatMessage } from "@hexagen/local-llm";
import type { ByokProvider } from "@hexagen/byok";

// getProxyRequestUseCase (byok-wire) transitively imports SQLite (better-sqlite3)
// for the key store — must run on the Node runtime, not edge.
export const runtime = "nodejs";

interface ByokChatBody {
  messages: unknown[];
  byokProvider?: string;
  provider?: string;
  model?: unknown;
  temperature?: unknown;
  maxTokens?: unknown;
}

const VALID_BYOK_PROVIDERS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "cohere",
]);

// Above the message limits in chat-request-limits, in any script.
const MAX_CHAT_BODY_BYTES = 2 * 1024 * 1024;

const FAILED = "The request could not be completed.";

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);

  // Fixed-window limit via the shared limiter, namespaced to "chat" so this
  // budget stays independent of the extract-decisions and mutation limiters
  // that share the same map. Chats with the operator's key and with a user's own
  // key share this one on purpose; it is not the daily limit. Pass the authenticated principal (`sub`, or
  // undefined when anonymous) as the identifier — NOT the `userId` above: its
  // `"anon"` terminal would collapse every header-less anonymous caller into ONE
  // shared bucket, letting a single such caller exhaust the window for all of
  // them. Handing the limiter `undefined` instead lets it derive its own
  // per-caller key (client IP, else a User-Agent/Accept-Language fingerprint).
  // The durable daily limit is enforced below.
  if (
    !checkRateLimit(request, 10, 60 * 1000, session?.user?.sub, "chat").allowed
  ) {
    return NextResponse.json(
      { error: "Too many requests. Please try again in a minute." },
      { status: 429 },
    );
  }

  // The body is read only for a caller within the limit.
  const read = await readJsonObject(request, MAX_CHAT_BODY_BYTES);
  if (!read.ok) return read.response;
  const body = read.body as unknown as ByokChatBody;

  // The stored key is loaded by the server, so the provider alone selects the
  // own-key path. A `byokCiphertext` still sent by a client is ignored.
  const isByokRequest = typeof body.byokProvider === "string";

  // BYOK always requires authentication.
  // ENV LLM (server-key path) allows unauthenticated access when a web LLM key
  // (WEB_LLM_API_KEY, falling back to LLM_API_KEY) is configured — the
  // operator has implicitly opted in by setting the key.
  if (!session?.user?.sub && (isByokRequest || !resolveWebLlmApiKey())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userId =
    session?.user?.sub ??
    request.headers.get("x-forwarded-for")?.split(",")[0].trim() ??
    request.headers.get("x-real-ip") ??
    "anon";

  if (
    !body.messages ||
    !Array.isArray(body.messages) ||
    body.messages.length === 0
  ) {
    return NextResponse.json(
      { error: "'messages' must be a non-empty array." },
      { status: 400 },
    );
  }

  const checked = checkChatMessages(body.messages);
  if (!checked.ok) {
    return NextResponse.json({ error: checked.error }, { status: 400 });
  }

  if (isByokRequest) {
    if (!VALID_BYOK_PROVIDERS.has(body.byokProvider!)) {
      return NextResponse.json(
        { error: "Unsupported BYOK provider" },
        { status: 400 },
      );
    }

    // From here on only the user's stored key is used. Every outcome returns,
    // so none of them reaches the operator's key or the daily limit.
    const provider = body.byokProvider as ByokProvider;
    const options = ownKeyChatOptions(body, provider);
    if (!options.ok) return options.response;

    try {
      const byokPort = getProxyRequestUseCase();
      const result = await byokPort.streamExecute({
        provider,
        payload: {
          messages: checked.messages,
          model: options.model,
          stream: true,
          ...(options.maxTokens !== undefined && {
            max_completion_tokens: options.maxTokens,
          }),
        },
        userId,
        signal: request.signal,
      });

      if (!result.success) return byokFailure(result.error);

      return new Response(result.value.stream, {
        headers: { ...SSE_HEADERS, "Cache-Control": "no-store" },
      });
    } catch (error) {
      return byokThrown("chat", error);
    }
  }

  // Every server-key message counts against the account's daily limit and the
  // total; BYOK returned above.
  const quota = await enforceDailyQuota(request, "chat");
  if (!quota.ok) return quota.response;

  try {
    const port = new HandleServerChatUseCase(
      createLLMProvider(),
      process.env.LLM_MODEL || "gpt-4o-mini",
    );
    const stream = await port.handleRequest(
      {
        messages: checked.messages as ChatMessage[],
        signal: request.signal,
      },
      { id: userId },
    );

    return new Response(stream, { headers: SSE_HEADERS });
  } catch (error) {
    // eslint-disable-next-line no-console -- intentional: route-level fallback diagnostic before returning 500
    console.error("[Server Chat] Error handling request:", errorName(error));
    return NextResponse.json({ error: FAILED }, { status: 500 });
  }
}
