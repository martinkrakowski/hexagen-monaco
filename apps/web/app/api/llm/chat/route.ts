import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth.js";
import { HandleServerChatUseCase } from "@hexagen/agentic-interaction";
import { createLLMProvider, resolveWebLlmApiKey } from "@/lib/wire.shared";
import { getProxyRequestUseCase } from "@/lib/byok-wire.js";
import { SSE_HEADERS } from "@/lib/sse-helpers";
import { enforceDailyQuota } from "../../../../lib/enforce-quota";
import { checkRateLimit } from "../../../../lib/rate-limiter";
import { checkChatMessages } from "../../../../lib/chat-request-limits";
import type { ChatMessage } from "@hexagen/local-llm";
import type { ByokProvider } from "@hexagen/byok";

// getProxyRequestUseCase (byok-wire) transitively imports SQLite (better-sqlite3)
// for the durable revocation/metadata store — must run on the Node runtime, not
// edge.
export const runtime = "nodejs";

interface ByokChatBody {
  messages: unknown[];
  byokCiphertext?: string;
  byokProvider?: string;
  provider?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
}

const VALID_BYOK_PROVIDERS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "cohere",
]);

export async function POST(request: NextRequest) {
  // Parse body early so we can distinguish BYOK vs ENV LLM requests before auth decisions.
  let body: ByokChatBody;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON in request body" },
      { status: 400 },
    );
  }

  const isByokRequest =
    typeof body.byokCiphertext === "string" &&
    typeof body.byokProvider === "string";

  const session = await getServerSession(authOptions);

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

  // Fixed-window limit via the shared limiter, namespaced to "chat" so this
  // budget stays independent of the extract-decisions and mutation limiters
  // that share the same map. Pass the authenticated principal (`sub`, or
  // undefined when anonymous) as the identifier — NOT the `userId` above: its
  // `"anon"` terminal would collapse every header-less anonymous caller into ONE
  // shared bucket, letting a single such caller exhaust the window for all of
  // them. Handing the limiter `undefined` instead lets it derive its own
  // per-caller key (client IP, else a User-Agent/Accept-Language fingerprint).
  // The durable free-tier daily cap (the real abuse backstop) is enforced below.
  if (
    !checkRateLimit(request, 10, 60 * 1000, session?.user?.sub, "chat").allowed
  ) {
    return NextResponse.json(
      { error: "Too many requests. Please try again in a minute." },
      { status: 429 },
    );
  }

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
        { error: `Unsupported BYOK provider: ${body.byokProvider}` },
        { status: 400 },
      );
    }

    try {
      const byokPort = getProxyRequestUseCase();
      const result = await byokPort.streamExecute({
        ciphertext: body.byokCiphertext!,
        provider: body.byokProvider! as ByokProvider,
        payload: {
          messages: checked.messages,
          model: body.model ?? "gpt-4o-mini",
          stream: true,
          ...(body.temperature !== undefined && {
            temperature: body.temperature,
          }),
          ...(body.maxTokens !== undefined && { max_tokens: body.maxTokens }),
        },
        userId,
      });

      if (!result.success) {
        const status =
          result.error.kind === "key_revoked"
            ? 403
            : result.error.kind === "invalid_ciphertext"
              ? 400
              : 502;
        return NextResponse.json({ error: result.error.message }, { status });
      }

      return new Response(result.value.stream, {
        headers: {
          ...SSE_HEADERS,
          ...(result.value.rotatedCiphertext && {
            "X-Byok-Rotated-Ciphertext": result.value.rotatedCiphertext,
          }),
        },
      });
    } catch (error) {
      const errorMessage =
        error instanceof Error
          ? error.message
          : "An unexpected error occurred.";
      // eslint-disable-next-line no-console -- intentional: route-level fallback diagnostic before returning 500
      console.error("[Server Chat] BYOK streaming error:", error);
      return NextResponse.json({ error: errorMessage }, { status: 500 });
    }
  }

  // Free-tier (unauthenticated) chat: enforce the daily chat quota per anonymous
  // session. Signed-in users aren't on the free tier; BYOK returned above.
  let quotaHeaders: Record<string, string> = {};
  if (!session?.user?.sub) {
    const quota = enforceDailyQuota(request, "chat");
    if (!quota.ok) return quota.response;
    quotaHeaders = quota.headers;
  }

  try {
    const port = new HandleServerChatUseCase(
      createLLMProvider(),
      process.env.LLM_MODEL || "gpt-4o-mini",
    );
    const stream = await port.handleRequest(
      { messages: checked.messages as ChatMessage[] },
      { id: userId },
    );

    return new Response(stream, {
      headers: { ...SSE_HEADERS, ...quotaHeaders },
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "An unexpected error occurred.";
    // eslint-disable-next-line no-console -- intentional: route-level fallback diagnostic before returning 500
    console.error("[Server Chat] Error handling request:", error);
    return NextResponse.json(
      { error: errorMessage },
      { status: 500, headers: quotaHeaders },
    );
  }
}
