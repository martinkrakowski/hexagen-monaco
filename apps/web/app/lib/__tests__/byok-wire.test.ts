import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NewKey } from "@hexagen/byok";
import { getKeyStore, clearByokCache } from "../byok-wire";

const KEY: NewKey = {
  keyId: "wire-key-1",
  userId: "wire-user-1",
  provider: "openai",
  ciphertext: "made-up-encrypted-value",
  secretVersion: 1,
  lastFour: "wxyz",
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("byok-wire durability (AUD-007)", () => {
  let dir = "";
  let prev: string | undefined;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "byok-wire-"));
    prev = process.env.BYOK_DB_PATH;
    process.env.BYOK_DB_PATH = join(dir, "byok.db");
    await clearByokCache();
  });

  afterAll(async () => {
    await clearByokCache();
    if (prev === undefined) delete process.env.BYOK_DB_PATH;
    else process.env.BYOK_DB_PATH = prev;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a key's revocation across a simulated container restart", async () => {
    const before = getKeyStore();
    assert.strictEqual((await before.saveKey(KEY)).success, true);
    const revoked = await before.revokeKey(KEY.userId, KEY.keyId);
    assert.strictEqual(revoked.success && revoked.value, true);

    // Simulate a restart: close the store so the next lookup reads the disk.
    await clearByokCache();

    const found = await getKeyStore().listKeys(KEY.userId);
    assert.ok(found.success);
    assert.strictEqual(found.value.length, 1, "key lost after restart");
    assert.notStrictEqual(
      found.value[0]?.revokedAt,
      null,
      "revocation lost after restart",
    );
  });
});
