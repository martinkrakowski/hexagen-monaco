// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AesGcmEncryptionAdapter,
  constructAAD,
  type NewKey,
} from "@hexagen/byok";
import { openByokDb } from "../byok-store";
import { openPlatformDb } from "../platform/platform-db";
import { createKeyStoreOn } from "../byok-key-store";
import { logger } from "../structured-logger";
import type { PlatformDb, PlatformDbSession } from "../platform/db";
import {
  BACKENDS,
  openByokBackend,
  type ByokBackend,
} from "../../test-support/byok-backends";

const PARALLEL_ROUNDS = 50;
let counter = 0;

function newKey(over: Partial<NewKey> = {}): NewKey {
  counter += 1;
  return {
    keyId: `key-${counter}`,
    userId: "user-1",
    provider: "openai",
    ciphertext: `made-up-encrypted-value-${counter}`,
    secretVersion: 1,
    lastFour: "wxyz",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function must<T>(
  result: { success: true; value: T } | { success: false; error: unknown },
): T {
  if (!result.success) {
    throw new Error(
      `expected success, got error: ${JSON.stringify(result.error)}`,
    );
  }
  return result.value;
}

interface Row {
  key_id: string;
  ciphertext: string;
  secret_version: number;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** Skips the "revoke the old row" statement in the first `times` attempts, so
 * the insert that follows breaks the one-live-row index in the database. */
function skipRevoke(db: PlatformDb, times: number) {
  const seen = { attempts: 0 };
  const wrapped: PlatformDb = {
    ...db,
    transaction: <T>(fn: (tx: PlatformDbSession) => Promise<T>) =>
      db.transaction((tx) => {
        seen.attempts += 1;
        const skip = seen.attempts <= times;
        return fn({
          get: (sql, params) => tx.get(sql, params),
          all: (sql, params) => tx.all(sql, params),
          run: async (sql, params) =>
            skip && sql.trimStart().startsWith("UPDATE")
              ? { changes: 0 }
              : tx.run(sql, params),
        });
      }),
  };
  return { db: wrapped, seen };
}

describe.each(BACKENDS)("byok key table (%s)", (kind) => {
  let backend: ByokBackend;
  beforeEach(async () => {
    backend = await openByokBackend(kind, { pgMax: 4 });
  });
  afterEach(async () => {
    await backend.close();
  });

  const rows = (userId = "user-1") =>
    backend.db.all<Row>(
      "SELECT key_id, ciphertext, secret_version, last_used_at, revoked_at FROM byok_keys WHERE user_id = ? ORDER BY key_id",
      [userId],
    );
  const liveRows = async (userId = "user-1") =>
    (await rows(userId)).filter((r) => r.revoked_at === null);

  it("saves a key and reads the live row back", async () => {
    const key = newKey();
    must(await backend.store.keys.saveKey(key));

    expect(
      must(await backend.store.keys.findLiveKey("user-1", "openai")),
    ).toEqual({ ...key, lastUsedAt: null });
    expect(
      must(await backend.store.keys.findLiveKey("user-1", "cohere")),
    ).toBeNull();
  });

  it("a new key for a provider works after the old one was revoked", async () => {
    const first = newKey();
    must(await backend.store.keys.saveKey(first));
    expect(
      must(await backend.store.keys.revokeKey("user-1", first.keyId)),
    ).toBe(true);
    expect(
      must(await backend.store.keys.findLiveKey("user-1", "openai")),
    ).toBeNull();

    const second = newKey();
    must(await backend.store.keys.saveKey(second));

    expect(
      must(await backend.store.keys.findLiveKey("user-1", "openai"))?.keyId,
    ).toBe(second.keyId);
  });

  it("saving a second key leaves exactly one live row", async () => {
    const first = newKey();
    const other = newKey({ provider: "anthropic" });
    const second = newKey();
    must(await backend.store.keys.saveKey(first));
    must(await backend.store.keys.saveKey(other));
    must(await backend.store.keys.saveKey(second));

    expect((await liveRows()).map((r) => r.key_id).sort()).toEqual(
      [other.keyId, second.keyId].sort(),
    );
    expect(await rows()).toHaveLength(3);
  });

  it("a revoked row holds no encrypted value", async () => {
    const replaced = newKey();
    const revoked = newKey();
    must(await backend.store.keys.saveKey(replaced));
    must(await backend.store.keys.saveKey(revoked));
    must(await backend.store.keys.revokeKey("user-1", revoked.keyId));

    const all = await rows();
    expect(all).toHaveLength(2);
    for (const row of all) {
      expect(row.revoked_at).not.toBeNull();
      expect(row.ciphertext).toBe("");
    }
  });

  // These write past the store: the database itself keeps the two states apart.
  const insert = (ciphertext: string, revokedAt: string | null) =>
    backend.db.run(
      "INSERT INTO byok_keys (key_id, user_id, provider, ciphertext, secret_version, last_four, created_at, revoked_at) VALUES (?, 'user-1', 'openai', ?, 1, 'wxyz', ?, ?)",
      ["direct", ciphertext, "2026-01-01T00:00:00.000Z", revokedAt],
    );

  it("the database refuses a revoked row that holds an encrypted value", async () => {
    await expect(
      insert("made-up-value", "2026-02-01T00:00:00.000Z"),
    ).rejects.toThrow(/byok_keys_value_only_while_live/);
    must(await backend.store.keys.saveKey(newKey()));
    await expect(
      backend.db.run("UPDATE byok_keys SET revoked_at = ?", [
        "2026-02-01T00:00:00.000Z",
      ]),
    ).rejects.toThrow(/byok_keys_value_only_while_live/);
  });

  it("the database refuses a live row without an encrypted value", async () => {
    await expect(insert("", null)).rejects.toThrow(
      /byok_keys_value_only_while_live/,
    );
    must(await backend.store.keys.saveKey(newKey()));
    await expect(
      backend.db.run("UPDATE byok_keys SET ciphertext = ''"),
    ).rejects.toThrow(/byok_keys_value_only_while_live/);
  });

  it("says which live key a save replaced", async () => {
    const first = newKey();
    const second = newKey();
    expect(must(await backend.store.keys.saveKey(first))).toEqual({
      replacedKeyId: null,
    });
    expect(must(await backend.store.keys.saveKey(second))).toEqual({
      replacedKeyId: first.keyId,
    });
    must(await backend.store.keys.revokeKey("user-1", second.keyId));
    expect(must(await backend.store.keys.saveKey(newKey()))).toEqual({
      replacedKeyId: null,
    });
  });

  it("the database refuses a row without a key id", async () => {
    await expect(
      backend.db.run(
        "INSERT INTO byok_keys (key_id, user_id, provider, ciphertext, secret_version, last_four, created_at) VALUES (NULL, 'user-1', 'openai', 'made-up', 1, 'wxyz', ?)",
        ["2026-01-01T00:00:00.000Z"],
      ),
    ).rejects.toThrow(/null/i);
  });

  it("names only this user's key for this provider as replaced", async () => {
    // Saved first, so a lookup that drops a condition would find one of these.
    must(await backend.store.keys.saveKey(newKey({ provider: "cohere" })));
    must(await backend.store.keys.saveKey(newKey({ userId: "user-2" })));
    const first = newKey();

    expect(must(await backend.store.keys.saveKey(first))).toEqual({
      replacedKeyId: null,
    });
    expect(must(await backend.store.keys.saveKey(newKey()))).toEqual({
      replacedKeyId: first.keyId,
    });
  });

  it("finds all rows of one user by index, revoked ones included", async () => {
    await backend.db.run(
      "INSERT INTO byok_keys (key_id, user_id, provider, ciphertext, secret_version, last_four, created_at, revoked_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) SELECT 'bulk-' || i, 'bulk-user-' || (i % 100), 'openai', '', 1, 'wxyz', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM n",
    );
    await backend.db.run("ANALYZE byok_keys");
    const explain = kind === "sqlite" ? "EXPLAIN QUERY PLAN" : "EXPLAIN";

    for (const statement of [
      "SELECT key_id FROM byok_keys WHERE user_id = ? ORDER BY created_at, key_id",
      "DELETE FROM byok_keys WHERE user_id = ?",
    ]) {
      const plan = await backend.db.all(`${explain} ${statement}`, [
        "bulk-user-7",
      ]);
      expect(JSON.stringify(plan)).toContain("idx_byok_keys_user");
    }
  });

  it("does not try again after an error other than a unique violation", async () => {
    let attempts = 0;
    const failing = createKeyStoreOn({
      ...backend.db,
      transaction: () => {
        attempts += 1;
        return Promise.reject(new Error("made-up failure"));
      },
    });

    const result = await failing.saveKey(newKey());

    expect(result.success).toBe(false);
    expect(attempts).toBe(1);
  });

  it("logs only the operation and the code of a store failure", async () => {
    const log = vi.spyOn(logger, "error").mockImplementation(() => {});
    const failure = Object.assign(new Error("MARKER message"), {
      code: "23514",
      detail: "MARKER detail",
      row: "MARKER property",
    });
    const run = () => Promise.reject(failure);

    await createKeyStoreOn({ ...backend.db, run }).markUsed("user-1", "key-1");

    expect(log.mock.calls).toEqual([
      ["[byok] Failed to record the use of the key", { code: "23514" }],
    ]);
    log.mockRestore();
  });

  it("two saves at the same time leave exactly one live row", async () => {
    let attempts = 0;
    const counted = createKeyStoreOn({
      ...backend.db,
      transaction: <T>(fn: (tx: PlatformDbSession) => Promise<T>) =>
        backend.db.transaction((tx) => {
          attempts += 1;
          return fn(tx);
        }),
    });

    for (let round = 0; round < PARALLEL_ROUNDS; round += 1) {
      // Even rounds start with no row, odd rounds with a live one to replace.
      const userId = `user-par-${round}`;
      if (round % 2 === 1) must(await counted.saveKey(newKey({ userId })));
      const a = newKey({ userId });
      const b = newKey({ userId });

      const [first, second] = await Promise.all([
        counted.saveKey(a),
        counted.saveKey(b),
      ]);

      must(first);
      must(second);
      const live = await liveRows(userId);
      expect(live).toHaveLength(1);
      expect([a.keyId, b.keyId]).toContain(live[0].key_id);
      expect(await rows(userId)).toHaveLength(round % 2 === 1 ? 3 : 2);
    }

    // On Postgres the two transactions really ran at once: some had to run
    // again. SQLite has one connection and runs them in turn.
    const saves = PARALLEL_ROUNDS * 2 + PARALLEL_ROUNDS / 2;
    if (kind === "postgres") expect(attempts).toBeGreaterThan(saves);
    else expect(attempts).toBe(saves);
  }, 60_000);

  it("runs a save once more when the one-live-row index refuses it", async () => {
    must(await backend.store.keys.saveKey(newKey()));
    const { db, seen } = skipRevoke(backend.db, 1);
    const next = newKey();

    must(await createKeyStoreOn(db).saveKey(next));

    expect(seen.attempts).toBe(2);
    expect((await liveRows()).map((r) => r.key_id)).toEqual([next.keyId]);
  });

  it("gives up after the second refusal and keeps the old key", async () => {
    const old = newKey();
    must(await backend.store.keys.saveKey(old));
    const { db, seen } = skipRevoke(backend.db, Infinity);
    const next = newKey();

    const result = await createKeyStoreOn(db).saveKey(next);

    expect(result.success).toBe(false);
    expect(seen.attempts).toBe(2);
    expect((await liveRows()).map((r) => r.key_id)).toEqual([old.keyId]);
    expect(JSON.stringify(result)).not.toContain(next.ciphertext);
  });

  it("one user cannot find or revoke another user's key", async () => {
    const mine = newKey();
    must(await backend.store.keys.saveKey(mine));

    expect(
      must(await backend.store.keys.findLiveKey("user-2", "openai")),
    ).toBeNull();
    expect(must(await backend.store.keys.listLiveKeys("user-2"))).toEqual([]);
    expect(must(await backend.store.keys.listKeys("user-2"))).toEqual([]);
    expect(must(await backend.store.keys.revokeKey("user-2", mine.keyId))).toBe(
      false,
    );
    must(await backend.store.keys.saveKey(newKey({ userId: "user-2" })));

    expect((await liveRows()).map((r) => r.ciphertext)).toEqual([
      mine.ciphertext,
    ]);
  });

  it("lists keys without their encrypted value", async () => {
    const old = newKey({ lastFour: "old1" });
    const live = newKey({ createdAt: "2026-02-01T00:00:00.000Z" });
    const other = newKey({
      provider: "cohere",
      createdAt: "2026-03-01T00:00:00.000Z",
    });
    for (const key of [old, live, other]) {
      must(await backend.store.keys.saveKey(key));
    }
    const summary = (key: NewKey) => ({
      keyId: key.keyId,
      provider: key.provider,
      lastFour: key.lastFour,
      createdAt: key.createdAt,
      lastUsedAt: null,
    });

    expect(must(await backend.store.keys.listLiveKeys("user-1"))).toEqual([
      summary(live),
      summary(other),
    ]);
    const records = must(await backend.store.keys.listKeys("user-1"));
    expect(records).toEqual([
      { ...summary(old), revokedAt: expect.any(String) },
      { ...summary(live), revokedAt: null },
      { ...summary(other), revokedAt: null },
    ]);
  });

  it("revokes a key once", async () => {
    const key = newKey();
    must(await backend.store.keys.saveKey(key));
    expect(must(await backend.store.keys.revokeKey("user-1", key.keyId))).toBe(
      true,
    );
    const [before] = await rows();

    expect(must(await backend.store.keys.revokeKey("user-1", key.keyId))).toBe(
      false,
    );
    expect((await rows())[0].revoked_at).toBe(before.revoked_at);
  });

  it("marks only a live key as used", async () => {
    const old = newKey();
    const live = newKey();
    must(await backend.store.keys.saveKey(old));
    must(await backend.store.keys.saveKey(live));

    must(await backend.store.keys.markUsed("user-1", old.keyId));
    must(await backend.store.keys.markUsed("user-1", live.keyId));

    const byId = new Map((await rows()).map((r) => [r.key_id, r]));
    expect(byId.get(old.keyId)?.last_used_at).toBeNull();
    expect(
      must(await backend.store.keys.findLiveKey("user-1", "openai"))
        ?.lastUsedAt,
    ).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it("writes a new encrypted value and its secret version together", async () => {
    const key = newKey();
    must(await backend.store.keys.saveKey(key));

    const written = must(
      await backend.store.keys.replaceEncryptedValue("user-1", key.keyId, {
        ciphertext: "made-up-newer-value",
        secretVersion: 2,
      }),
    );

    expect(written).toBe(true);
    expect(await rows()).toMatchObject([
      { ciphertext: "made-up-newer-value", secret_version: 2 },
    ]);
  });

  it("leaves a row as it was when another user names its key id", async () => {
    const key = newKey();
    must(await backend.store.keys.saveKey(key));
    const stored = () => backend.db.all("SELECT * FROM byok_keys");
    const before = await stored();
    const value = { ciphertext: "made-up-newer-value", secretVersion: 2 };

    for (const keyId of [key.keyId, "no-such-key"]) {
      must(await backend.store.keys.markUsed("user-2", keyId));
      expect(
        must(
          await backend.store.keys.replaceEncryptedValue(
            "user-2",
            keyId,
            value,
          ),
        ),
      ).toBe(false);
    }

    expect(await stored()).toEqual(before);
  });

  it("writes nothing when the row was revoked or replaced after it was read", async () => {
    const revoked = newKey();
    const replaced = newKey({ provider: "cohere" });
    must(await backend.store.keys.saveKey(revoked));
    must(await backend.store.keys.saveKey(replaced));
    const read = [
      must(await backend.store.keys.findLiveKey("user-1", "openai")),
      must(await backend.store.keys.findLiveKey("user-1", "cohere")),
    ];
    must(await backend.store.keys.revokeKey("user-1", revoked.keyId));
    must(await backend.store.keys.saveKey(newKey({ provider: "cohere" })));

    for (const row of read) {
      expect(
        must(
          await backend.store.keys.replaceEncryptedValue("user-1", row!.keyId, {
            ciphertext: "made-up-newer-value",
            secretVersion: 2,
          }),
        ),
      ).toBe(false);
    }
    for (const row of await rows()) {
      expect(row.ciphertext).not.toBe("made-up-newer-value");
      expect(row.secret_version).toBe(1);
    }
  });

  it("a value moved to another row does not decrypt", async () => {
    const encryption = new AesGcmEncryptionAdapter({
      NODE_ENV: "test",
      SERVER_ENCRYPTION_SECRET: Buffer.alloc(32, 7).toString("base64"),
    });
    const bound = {
      userId: "user-1",
      provider: "openai" as const,
      keyId: "key-bound",
    };
    const encrypted = must(
      await encryption.encrypt({
        rawKey: "made-up-raw-key",
        aad: constructAAD(bound),
        version: 1,
      }),
    );
    const places = [
      bound,
      { ...bound, userId: "user-2", keyId: "key-moved-user" },
      { ...bound, provider: "cohere" as const, keyId: "key-moved-provider" },
      { ...bound, userId: "user-3", keyId: "key-moved-id" },
    ];
    const opened: boolean[] = [];
    for (const place of places) {
      must(
        await backend.store.keys.saveKey(
          newKey({ ...place, ciphertext: encrypted.ciphertext }),
        ),
      );
      const row = must(
        await backend.store.keys.findLiveKey(place.userId, place.provider),
      )!;
      const result = await encryption.decrypt({
        ciphertext: row.ciphertext,
        aad: constructAAD(row),
      });
      opened.push(result.success);
    }

    expect(opened).toEqual([true, false, false, false]);
  });

  it("answers a fixed error when the database is gone", async () => {
    const key = newKey();
    const broken = createKeyStoreOn({
      ...backend.db,
      get: () => Promise.reject(new Error(`boom ${key.ciphertext}`)),
      all: () => Promise.reject(new Error("boom")),
      run: () => Promise.reject(new Error(`boom ${key.ciphertext}`)),
      transaction: () => Promise.reject(new Error(`boom ${key.ciphertext}`)),
    });

    const results = [
      await broken.saveKey(key),
      await broken.findLiveKey("user-1", "openai"),
      await broken.listLiveKeys("user-1"),
      await broken.listKeys("user-1"),
      await broken.markUsed("user-1", key.keyId),
      await broken.replaceEncryptedValue("user-1", key.keyId, key),
      await broken.revokeKey("user-1", key.keyId),
    ];

    for (const result of results) {
      expect(result).toMatchObject({
        success: false,
        error: { kind: "metadata_store_error" },
      });
      expect(JSON.stringify(result)).not.toContain("boom");
    }
  });
});

const OLD_SCHEMA = `
  CREATE TABLE byok_key_metadata (
    key_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, provider TEXT NOT NULL,
    key_version INTEGER NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT,
    revoked_by TEXT, write_seq INTEGER NOT NULL);
  CREATE INDEX idx_byok_meta_user_provider
    ON byok_key_metadata (user_id, provider);
  CREATE TABLE byok_revocations (
    user_id TEXT NOT NULL, provider TEXT NOT NULL, key_id TEXT NOT NULL,
    revoked_at TEXT NOT NULL, revoked_by TEXT NOT NULL,
    PRIMARY KEY (user_id, provider));
`;

describe("byok key table in an existing or shared SQLite file", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "byok-key-"));
    path = join(dir, "byok.db");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function seedOldFile(): void {
    const db = new Database(path);
    db.pragma("journal_mode = WAL");
    db.exec(OLD_SCHEMA);
    db.exec(
      "INSERT INTO byok_key_metadata VALUES ('k','u','openai',1,'2026-01-01T00:00:00.000Z',NULL,NULL,1);" +
        "INSERT INTO byok_revocations VALUES ('u','openai','k','2026-01-01T00:00:00.000Z','u');",
    );
    db.close();
  }

  function describeFile(db: Database.Database) {
    return {
      version: db.pragma("user_version", { simple: true }),
      schema: db
        .prepare("SELECT name, sql FROM sqlite_master ORDER BY name")
        .all(),
      counts: ["byok_key_metadata", "byok_revocations", "byok_keys"].map(
        (t) =>
          (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number })
            .n,
      ),
    };
  }

  it("upgrades a file with old rows, and opening it again changes nothing", () => {
    seedOldFile();

    const first = openByokDb(path);
    const upgraded = describeFile(first);
    first.close();
    const second = openByokDb(path);
    const reopened = describeFile(second);
    second.close();

    expect(upgraded.version).toBe(1);
    expect(upgraded.counts).toEqual([1, 1, 0]);
    expect(reopened).toEqual(upgraded);
  });

  it("opens an upgraded file at once while another connection is writing", () => {
    openByokDb(path).close();
    const writer = new Database(path);
    writer.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    try {
      openByokDb(path).close();
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }

    // Waiting for the lock would take the 5 second busy timeout and fail.
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("keeps architecture changes when the key table is added to the same file", () => {
    const platform = openPlatformDb(path);
    platform.exec(
      "INSERT INTO saved_projects (id, owner_id, name, payload, created_at, updated_at, ord) VALUES ('p', 'o', 'n', '{}', 1, 1, 1);" +
        "INSERT INTO architecture_changes (id, owner_id, project_id, created_by, base_rev, request, commands, status, created_at, expires_at) VALUES ('c', 'o', 'p', 'o', 1, 'r', '[]', 'proposed', 1, 1)",
    );
    platform.close();

    // Two starts of both stores.
    for (let start = 0; start < 2; start += 1) {
      openByokDb(path).close();
      openPlatformDb(path).close();
    }

    const db = new Database(path);
    expect(db.pragma("user_version", { simple: true })).toBe(1);
    expect(
      db.prepare("SELECT id FROM architecture_changes").all(),
    ).toHaveLength(1);
    db.close();
  });

  it("waits for a second process that is adding the table, then adds nothing", async () => {
    seedOldFile();
    const driver = createRequire(import.meta.url).resolve("better-sqlite3");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const Database = require(${JSON.stringify(driver)});
         const db = new Database(${JSON.stringify(path)});
         db.exec("BEGIN IMMEDIATE");
         db.exec("CREATE TABLE byok_keys (key_id TEXT PRIMARY KEY)");
         db.pragma("user_version = 1");
         process.stdout.write("locked");
         setTimeout(() => { db.exec("COMMIT"); db.close(); }, 500);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = once(child, "exit");
    try {
      await once(child.stdout, "data");

      const db = openByokDb(path);
      const seen = describeFile(db);
      db.close();

      expect(seen.version).toBe(1);
      expect(seen.counts).toEqual([1, 1, 0]);
      expect((await exited)[0]).toBe(0);
    } finally {
      child.kill();
    }
  });
});
