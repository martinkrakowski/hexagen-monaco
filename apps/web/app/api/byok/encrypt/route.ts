import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth.js";
import {
  byokAnswer,
  byokFailure,
  byokThrown,
  guardKeyChange,
  MAX_KEY_BODY_BYTES,
  readJsonObject,
} from "@/lib/byok-http.js";
import { getEncryptKeyUseCase } from "@/lib/byok-wire.js";
import { isByokProvider } from "@hexagen/byok";

// Reaches SQLite (better-sqlite3, via byok-wire) — must run on the Node runtime,
// not edge.
export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const userId = session?.user?.sub;
    if (!userId) {
      return byokAnswer({ error: "Unauthorized" }, 401);
    }

    const refused = guardKeyChange(request, userId);
    if (refused) return refused;

    const read = await readJsonObject(request, MAX_KEY_BODY_BYTES);
    if (!read.ok) return read.response;
    const { apiKey, provider } = read.body;

    if (!apiKey || typeof apiKey !== "string") {
      return byokAnswer(
        { error: "'apiKey' is required and must be a string" },
        400,
      );
    }

    if (typeof provider !== "string" || !isByokProvider(provider)) {
      return byokAnswer(
        {
          error:
            "'provider' is required and must be one of: openai, anthropic, cohere",
        },
        400,
      );
    }

    const result = await getEncryptKeyUseCase().execute({
      apiKey,
      provider,
      userId,
    });

    if (!result.success) return byokFailure(result.error);

    return byokAnswer(
      {
        provider: result.value.provider,
        keyId: result.value.keyId,
        lastFour: result.value.lastFour,
        createdAt: result.value.createdAt,
      },
      201,
    );
  } catch (error) {
    return byokThrown("save", error);
  }
}
