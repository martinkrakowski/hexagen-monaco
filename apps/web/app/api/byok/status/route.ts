import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth.js";
import { byokAnswer, byokFailure, byokThrown } from "@/lib/byok-http.js";
import { getKeyStore } from "@/lib/byok-wire.js";

// Reaches SQLite (better-sqlite3, via byok-wire) — must run on the Node runtime,
// not edge.
export const runtime = "nodejs";

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    const userId = session?.user?.sub;
    if (!userId) {
      return byokAnswer({ error: "Unauthorized" }, 401);
    }

    const result = await getKeyStore().listLiveKeys(userId);
    if (!result.success) return byokFailure(result.error);

    // Field by field: nothing else about a stored key is answered.
    const keys = result.value.map(
      ({ provider, lastFour, createdAt, lastUsedAt }) => ({
        provider,
        lastFour,
        createdAt,
        lastUsedAt,
      }),
    );
    return byokAnswer({ hasKeys: keys.length > 0, keys });
  } catch (error) {
    return byokThrown("list", error);
  }
}
