import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ok, err } from "@hexagen/byok";
import type {
  Result,
  ByokError,
  ByokProvider,
  KeyMetadata,
  KeyMetadataStorePort,
  KeyStorePort,
  RevocationStorePort,
} from "@hexagen/byok";
import type { PlatformDb } from "./platform/db";
import { createPgPlatformDb, createPgPool } from "./platform/pg-db";
import { createSqlitePlatformDb } from "./platform/sqlite-db";
import { createKeyStoreOn } from "./byok-key-store";

/**
 * Durable BYOK metadata + revocation store (AUD-007).
 *
 * The in-memory adapters (`InMemoryKeyMetadataAdapter` /
 * `InMemoryRevocationAdapter`) lose all key metadata and — critically — every
 * revocation the moment the web container restarts or redeploys. A key a user
 * revoked would come back "live" after the next deploy. This backs both
 * out-ports with SQLite (better-sqlite3) on the same volume-mounted DB dir as
 * the free-tier quota store, so revocations survive restarts.
 *
 * Native `better-sqlite3` lives here in `apps/web/lib/`, alongside
 * `quota-store.ts`, and is reached only through server-side API routes (via
 * `byok-wire`) — so it never enters a client bundle. The `@hexagen/byok`
 * package itself stays free of native deps and remains client-importable.
 *
 * Single web container ⇒ single process: better-sqlite3 is synchronous, so each
 * write is atomic with no races. WAL + a busy timeout keep it safe even if a
 * second process ever opens the same file.
 */

export interface ByokStore {
  metadata: KeyMetadataStorePort;
  revocation: RevocationStorePort;
  /** The table of encrypted keys. Nothing in the app calls it yet. */
  keys: KeyStorePort;
  close(): Promise<void>;
}

/** Column shape of `byok_key_metadata` rows. */
interface MetadataRow {
  key_id: string;
  user_id: string;
  provider: string;
  key_version: number;
  created_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
  write_seq: number;
}

function rowToMetadata(row: MetadataRow): KeyMetadata {
  return {
    keyId: row.key_id,
    userId: row.user_id,
    provider: row.provider as ByokProvider,
    keyVersion: row.key_version,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by,
  };
}

/** Mirror of the in-memory adapters' catch-arm error. */
function metadataStoreError<T>(
  error: unknown,
  fallback: string,
): Result<T, ByokError> {
  return err({
    kind: "metadata_store_error",
    message: error instanceof Error ? error.message : fallback,
  } satisfies ByokError) as Result<T, ByokError>;
}

/**
 * Adds the key table. `user_version` records that it is there. A current file
 * is left alone without taking the write lock. Otherwise the version is read
 * again inside the lock, so of two processes opening one file only one creates
 * the table and the other finds it done.
 */
function addKeyTable(db: Database.Database): void {
  const added = () =>
    (db.pragma("user_version", { simple: true }) as number) >= 1;
  if (added()) return;
  db.transaction(() => {
    if (added()) return;
    db.exec(`
      CREATE TABLE byok_keys (
        key_id         TEXT    NOT NULL PRIMARY KEY,
        user_id        TEXT    NOT NULL,
        provider       TEXT    NOT NULL,
        ciphertext     TEXT    NOT NULL,
        secret_version INTEGER NOT NULL,
        last_four      TEXT    NOT NULL,
        created_at     TEXT    NOT NULL,
        last_used_at   TEXT,
        revoked_at     TEXT,
        -- A live row holds an encrypted value, a revoked row holds none.
        CONSTRAINT byok_keys_value_only_while_live
          CHECK ((revoked_at IS NULL) = (ciphertext <> ''))
      );
      CREATE UNIQUE INDEX idx_byok_keys_live
        ON byok_keys (user_id, provider) WHERE revoked_at IS NULL;
      -- Revoked rows are read by user too.
      CREATE INDEX idx_byok_keys_user ON byok_keys (user_id);
    `);
    db.pragma("user_version = 1");
  }).immediate();
}

/** Opens (and creates) the SQLite file and returns the raw handle. */
export function openByokDb(dbPath: string): Database.Database {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  // Schema is created once, when a fresh DB file is first opened — this store
  // ships new, so no prior byok.db exists to migrate. `CREATE TABLE IF NOT
  // EXISTS` is a no-op on an already-created table, so any FUTURE column added
  // inline the way `write_seq` was (NOT NULL, no default) would NOT be back-
  // filled onto an existing deployed table and every write would fail; evolve
  // the schema post-deploy via an explicit `ALTER TABLE` / `PRAGMA user_version`
  // migration instead.
  db.exec(`
    CREATE TABLE IF NOT EXISTS byok_key_metadata (
      key_id      TEXT    PRIMARY KEY,
      user_id     TEXT    NOT NULL,
      provider    TEXT    NOT NULL,
      key_version INTEGER NOT NULL,
      created_at  TEXT    NOT NULL,
      revoked_at  TEXT,
      revoked_by  TEXT,
      -- Monotonic per-write counter, strictly increasing on every store()/upsert.
      -- findByUserAndProvider orders by this to pick the genuinely last-written
      -- row. rowid is NOT usable: an in-place upsert on key_id keeps the row's
      -- original rowid, so re-storing an earlier key would look "older" than a
      -- key inserted after it and break last-write-wins.
      write_seq   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_byok_meta_user_provider
      ON byok_key_metadata (user_id, provider);
    CREATE TABLE IF NOT EXISTS byok_revocations (
      user_id    TEXT NOT NULL,
      provider   TEXT NOT NULL,
      key_id     TEXT NOT NULL,
      revoked_at TEXT NOT NULL,
      revoked_by TEXT NOT NULL,
      PRIMARY KEY (user_id, provider)
    );
  `);
  addKeyTable(db);
  return db;
}

/** The two ports over any PlatformDb. */
export function createByokStoreOn(db: PlatformDb): ByokStore {
  // write_seq: MAX+1 on SQLite (one connection serialises writes), nextval on
  // Postgres (a pooled backend has no single connection). A value is taken when
  // the statement runs, not at commit; gaps are possible (rolled-back/failed
  // statements burn a value). For two calls where B starts after A resolved,
  // B > A on both backends; for overlapping calls no caller can tell which
  // "last" — either result is a valid order. The store does NOT hide this.
  const writeSeqValue =
    db.dialect === "postgres"
      ? "nextval('byok_write_seq')"
      : "(SELECT COALESCE(MAX(write_seq), 0) + 1 FROM byok_key_metadata)";
  const writeSeqSet =
    db.dialect === "postgres"
      ? "excluded.write_seq"
      : "(SELECT COALESCE(MAX(write_seq), 0) + 1 FROM byok_key_metadata)";
  const upsertMeta = `
    INSERT INTO byok_key_metadata
      (key_id, user_id, provider, key_version, created_at, revoked_at, revoked_by, write_seq)
    VALUES
      (@key_id, @user_id, @provider, @key_version, @created_at, @revoked_at, @revoked_by,
       ${writeSeqValue})
    ON CONFLICT(key_id) DO UPDATE SET
      user_id     = excluded.user_id,
      provider    = excluded.provider,
      key_version = excluded.key_version,
      created_at  = excluded.created_at,
      revoked_at  = excluded.revoked_at,
      revoked_by  = excluded.revoked_by,
      write_seq   = ${writeSeqSet}
  `;
  // Last-write-wins per (user, provider) mirrors the in-memory `byUserProvider`
  // map: the row with the highest write_seq is the most recently stored one.
  const findByUserProvider = `
    SELECT * FROM byok_key_metadata WHERE user_id = ? AND provider = ?
       ORDER BY write_seq DESC LIMIT 1
  `;
  const findByKeyId = "SELECT * FROM byok_key_metadata WHERE key_id = ?";
  const markRevoked =
    "UPDATE byok_key_metadata SET revoked_at = ?, revoked_by = ? WHERE key_id = ?";
  // hasKeys counts revoked rows too — matches the in-memory adapter, which
  // iterates every stored (user, provider) key without filtering revocation.
  const hasKeys = "SELECT 1 FROM byok_key_metadata WHERE user_id = ? LIMIT 1";

  const upsertRevocation = `
    INSERT INTO byok_revocations (user_id, provider, key_id, revoked_at, revoked_by)
    VALUES (@user_id, @provider, @key_id, @revoked_at, @revoked_by)
    ON CONFLICT(user_id, provider) DO UPDATE SET
      key_id     = excluded.key_id,
      revoked_at = excluded.revoked_at,
      revoked_by = excluded.revoked_by
  `;
  const isRevoked =
    "SELECT 1 FROM byok_revocations WHERE user_id = ? AND provider = ? LIMIT 1";

  const metadata: KeyMetadataStorePort = {
    async store(m) {
      try {
        await db.run(upsertMeta, {
          key_id: m.keyId,
          user_id: m.userId,
          provider: m.provider,
          key_version: m.keyVersion,
          created_at: m.createdAt,
          revoked_at: m.revokedAt,
          revoked_by: m.revokedBy,
        });
        return ok(undefined) as Result<void, ByokError>;
      } catch (error) {
        return metadataStoreError(error, "Failed to store key metadata");
      }
    },
    async findByUserAndProvider(userId, provider) {
      try {
        const row = (await db.get<MetadataRow>(findByUserProvider, [
          userId,
          provider,
        ])) as MetadataRow | undefined;
        return ok(row ? rowToMetadata(row) : null) as Result<
          KeyMetadata | null,
          ByokError
        >;
      } catch (error) {
        return metadataStoreError(
          error,
          "Failed to find key metadata by user and provider",
        );
      }
    },
    async findByKeyId(keyId) {
      try {
        const row = (await db.get<MetadataRow>(findByKeyId, [keyId])) as
          | MetadataRow
          | undefined;
        return ok(row ? rowToMetadata(row) : null) as Result<
          KeyMetadata | null,
          ByokError
        >;
      } catch (error) {
        return metadataStoreError(
          error,
          "Failed to find key metadata by key ID",
        );
      }
    },
    async markRevoked(keyId, revokedBy) {
      try {
        // Single UPDATE: `changes === 0` means no row matched this keyId, i.e.
        // the key metadata does not exist — no separate existence SELECT needed.
        const result = await db.run(markRevoked, [
          new Date().toISOString(),
          revokedBy,
          keyId,
        ]);
        if (result.changes === 0) {
          return err({
            kind: "key_not_found",
            message: `Key metadata not found for keyId: ${keyId}`,
            provider: "unknown",
          } satisfies ByokError);
        }
        return ok(undefined) as Result<void, ByokError>;
      } catch (error) {
        return metadataStoreError(error, "Failed to mark key as revoked");
      }
    },
    async hasKeys(userId) {
      try {
        const found = await db.get(hasKeys, [userId]);
        return ok(found !== undefined) as Result<boolean, ByokError>;
      } catch (error) {
        return metadataStoreError(error, "Failed to check user keys");
      }
    },
  };

  const revocation: RevocationStorePort = {
    async revoke(entry) {
      try {
        await db.run(upsertRevocation, {
          user_id: entry.userId,
          provider: entry.provider,
          key_id: entry.keyId,
          revoked_at: entry.revokedAt,
          revoked_by: entry.revokedBy,
        });
        return ok(undefined) as Result<void, ByokError>;
      } catch (error) {
        return metadataStoreError(error, "Failed to record revocation");
      }
    },
    async isRevoked(userId, provider) {
      try {
        const found = await db.get(isRevoked, [userId, provider]);
        return ok(found !== undefined) as Result<boolean, ByokError>;
      } catch (error) {
        return metadataStoreError(error, "Failed to check revocation status");
      }
    },
  };

  return {
    metadata,
    revocation,
    keys: createKeyStoreOn(db),
    async close() {
      await db.close();
    },
  };
}

/** As before: open the file, wrap it in the SQLite seam, build the store. */
export function createByokStore(dbPath: string): ByokStore {
  return createByokStoreOn(createSqlitePlatformDb(openByokDb(dbPath)));
}

/** The BYOK store on Postgres. A pool opens no connection when created, so
 * this stays synchronous; the pool is contacted on the first statement. */
export function createPgByokStore(databaseUrl: string): ByokStore {
  return createByokStoreOn(
    createPgPlatformDb(createPgPool(databaseUrl, { max: 4 })),
  );
}

/** Where the durable DB lives in prod; in-memory elsewhere so dev/test leave no
 * file behind. Overridable via `BYOK_DB_PATH` (the prod volume mount, shared
 * with the quota DB dir). */
const DEFAULT_DB_PATH =
  process.env.NODE_ENV === "production" ? "/data/byok.db" : ":memory:";

let singleton: ByokStore | null = null;

/** Process-wide store bound to the configured path. `byok-wire` wires this into
 * the use cases; tests call `createByokStore(<path>)` directly for isolation. */
export function getByokStore(): ByokStore {
  if (!singleton) {
    const url = process.env.DATABASE_URL?.trim();
    singleton = url
      ? createPgByokStore(url)
      : createByokStore(process.env.BYOK_DB_PATH ?? DEFAULT_DB_PATH);
  }
  return singleton;
}

/** Close and drop the singleton so the next `getByokStore()` reopens from disk.
 * `clearByokCache()` calls this to simulate a process restart in tests. */
export async function closeByokStore(): Promise<void> {
  if (singleton) {
    const closing = singleton;
    singleton = null;
    await closing.close();
  }
}
