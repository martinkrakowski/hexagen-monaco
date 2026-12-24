import { ok, err } from "@hexagen/byok";
import type {
  Result,
  ByokError,
  ByokProvider,
  KeyRecord,
  KeyStorePort,
  KeySummary,
  LiveKey,
} from "@hexagen/byok";
import type { PlatformDb } from "./platform/db";
import { logger } from "./structured-logger";

interface KeyRow {
  key_id: string;
  user_id: string;
  provider: string;
  ciphertext: string;
  secret_version: number;
  last_four: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

// The encrypted value is left out of every read that does not need it.
const SUMMARY_COLUMNS =
  "key_id, provider, last_four, created_at, last_used_at, revoked_at";

function toSummary(row: KeyRow): KeySummary {
  return {
    keyId: row.key_id,
    provider: row.provider as ByokProvider,
    lastFour: row.last_four,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

/**
 * Runs a store call. A failure is answered with a fixed message: a driver
 * error may quote the statement or its values.
 * Only the message and the error code are logged.
 */
async function attempt<T>(
  message: string,
  work: () => Promise<T>,
): Promise<Result<T, ByokError>> {
  try {
    return ok(await work()) as Result<T, ByokError>;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    logger.error(`[byok] ${message}`, { code });
    return err({
      kind: "metadata_store_error",
      message,
    } satisfies ByokError) as Result<T, ByokError>;
  }
}

/** The key table over any PlatformDb. */
export function createKeyStoreOn(db: PlatformDb): KeyStorePort {
  return {
    saveKey(key) {
      const replace = () =>
        db.transaction(async (tx) => {
          const old = await tx.get<{ key_id: string }>(
            "SELECT key_id FROM byok_keys WHERE user_id = ? AND provider = ? AND revoked_at IS NULL",
            [key.userId, key.provider],
          );
          await tx.run(
            "UPDATE byok_keys SET revoked_at = ?, ciphertext = '' WHERE user_id = ? AND provider = ? AND revoked_at IS NULL",
            [new Date().toISOString(), key.userId, key.provider],
          );
          await tx.run(
            "INSERT INTO byok_keys (key_id, user_id, provider, ciphertext, secret_version, last_four, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [
              key.keyId,
              key.userId,
              key.provider,
              key.ciphertext,
              key.secretVersion,
              key.lastFour,
              key.createdAt,
            ],
          );
          return { replacedKeyId: old?.key_id ?? null };
        });
      return attempt("Failed to store the key", async () => {
        try {
          return await replace();
        } catch (error) {
          // On Postgres another save can insert its row between the two
          // statements. The second run sees that row and replaces it.
          if (!db.isUniqueViolation(error)) throw error;
          return replace();
        }
      });
    },

    findLiveKey(userId, provider) {
      return attempt("Failed to read the key", async () => {
        const row = await db.get<KeyRow>(
          "SELECT * FROM byok_keys WHERE user_id = ? AND provider = ? AND revoked_at IS NULL",
          [userId, provider],
        );
        if (!row) return null;
        return {
          ...toSummary(row),
          userId: row.user_id,
          ciphertext: row.ciphertext,
          secretVersion: row.secret_version,
        } satisfies LiveKey;
      });
    },

    listLiveKeys(userId) {
      return attempt("Failed to list the live keys", async () => {
        const rows = await db.all<KeyRow>(
          `SELECT ${SUMMARY_COLUMNS} FROM byok_keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at, key_id`,
          [userId],
        );
        return rows.map(toSummary);
      });
    },

    listKeys(userId) {
      return attempt("Failed to list the keys", async () => {
        const rows = await db.all<KeyRow>(
          `SELECT ${SUMMARY_COLUMNS} FROM byok_keys WHERE user_id = ? ORDER BY created_at, key_id`,
          [userId],
        );
        return rows.map(
          (row): KeyRecord => ({
            ...toSummary(row),
            revokedAt: row.revoked_at,
          }),
        );
      });
    },

    markUsed(userId, keyId) {
      return attempt("Failed to record the use of the key", async () => {
        await db.run(
          "UPDATE byok_keys SET last_used_at = ? WHERE key_id = ? AND user_id = ? AND revoked_at IS NULL",
          [new Date().toISOString(), keyId, userId],
        );
      });
    },

    replaceEncryptedValue(userId, keyId, value) {
      return attempt("Failed to update the key", async () => {
        const { changes } = await db.run(
          "UPDATE byok_keys SET ciphertext = ?, secret_version = ? WHERE key_id = ? AND user_id = ? AND revoked_at IS NULL",
          [value.ciphertext, value.secretVersion, keyId, userId],
        );
        return changes === 1;
      });
    },

    revokeKey(userId, keyId) {
      return attempt("Failed to revoke the key", async () => {
        const { changes } = await db.run(
          "UPDATE byok_keys SET revoked_at = ?, ciphertext = '' WHERE key_id = ? AND user_id = ? AND revoked_at IS NULL",
          [new Date().toISOString(), keyId, userId],
        );
        return changes === 1;
      });
    },
  };
}
