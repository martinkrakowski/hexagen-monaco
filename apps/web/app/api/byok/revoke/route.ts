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
import { getRevokeKeyUseCase } from "@/lib/byok-wire.js";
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
    const { provider } = read.body;

    if (typeof provider !== "string" || !isByokProvider(provider)) {
      return byokAnswer(
        {
          error:
            "'provider' is required and must be one of: openai, anthropic, cohere",
        },
        400,
      );
    }

    const result = await getRevokeKeyUseCase().execute({
      userId,
      provider,
      revokedBy: userId,
    });

    if (!result.success) return byokFailure(result.error);

    return byokAnswer({ revoked: true });
  } catch (error) {
    return byokThrown("remove", error);
  }
}
