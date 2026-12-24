import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth.js";
import { getProxyRequestUseCase } from "@/lib/byok-wire.js";
import { isByokProvider } from "@hexagen/byok";

// Reaches SQLite (better-sqlite3, via byok-wire) — must run on the Node runtime,
// not edge.
export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session || !session.user?.sub) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    provider?: string;
    payload?: Record<string, unknown>;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON in request body" },
      { status: 400 },
    );
  }

  if (!body.provider || !isByokProvider(body.provider)) {
    return NextResponse.json(
      {
        error:
          "'provider' is required and must be one of: openai, anthropic, cohere",
      },
      { status: 400 },
    );
  }

  if (!body.payload || typeof body.payload !== "object") {
    return NextResponse.json(
      { error: "'payload' is required and must be an object" },
      { status: 400 },
    );
  }

  const useCase = getProxyRequestUseCase();
  const result = await useCase.execute({
    provider: body.provider,
    payload: body.payload,
    userId: session.user.sub,
  });

  if (!result.success) {
    const errorKind = result.error.kind;
    const status =
      errorKind === "key_not_found"
        ? 404
        : errorKind === "invalid_ciphertext" ||
            errorKind === "decryption_failed"
          ? 400
          : errorKind === "provider_error"
            ? (result.error.statusCode ?? 502)
            : 500;
    return NextResponse.json({ error: result.error.message }, { status });
  }

  return NextResponse.json({ data: result.value.data });
}
