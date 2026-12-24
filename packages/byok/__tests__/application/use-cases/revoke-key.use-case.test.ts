import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { RevokeKeyUseCase } from "../../../src/application/use-cases/revoke-key.use-case.js";
import {
  StubKeyStoreAdapter,
  storeFailure,
  storedKey,
} from "../../doubles/stub-key-store.adapter.js";
import { StubAuditLogAdapter } from "../../doubles/stub-audit-log.adapter.js";
import type { ByokProvider } from "../../../src/domain/value-objects/provider.vo.js";

async function setup(store = new StubKeyStoreAdapter()) {
  const auditLog = new StubAuditLogAdapter();
  const useCase = new RevokeKeyUseCase(store, auditLog);
  const revoke = (provider: ByokProvider = "openai", userId = "user-1") =>
    useCase.execute({ userId, provider, revokedBy: userId });
  return { store, auditLog, revoke };
}

const liveIds = (store: StubKeyStoreAdapter) =>
  store.rows.filter((r) => r.revokedAt === null).map((r) => r.keyId);

/** A save lands between the lookup and the revoke, `times` times. */
function replacedMeanwhile(times: number): StubKeyStoreAdapter {
  const store = new StubKeyStoreAdapter();
  const revokeKey = store.revokeKey.bind(store);
  let saves = 0;
  store.revokeKey = async (userId, keyId) => {
    if (saves < times) {
      await store.saveKey(storedKey({ keyId: `newer-${++saves}` }));
    }
    return revokeKey(userId, keyId);
  };
  return store;
}

describe("RevokeKeyUseCase", () => {
  it("revokes only the provider asked for, and records why", async () => {
    for (const [asked, other] of [
      ["anthropic", "openai"],
      ["openai", "anthropic"],
    ] as const) {
      const { store, auditLog, revoke } = await setup();
      await store.saveKey(storedKey({ keyId: "asked", provider: asked }));
      await store.saveKey(storedKey({ keyId: "other", provider: other }));
      // Another user has no such key.
      assert.strictEqual((await revoke(asked, "user-2")).success, false);

      assert.strictEqual((await revoke(asked)).success, true);
      assert.deepStrictEqual(liveIds(store), ["other"]);
      assert.deepStrictEqual(
        auditLog.getEvents().map((e) => [e.eventType, e.keyId, e.details]),
        [
          [
            "byok.key_revoked",
            "asked",
            { revokedBy: "user-1", reason: "revoked" },
          ],
        ],
      );
      // The revoked key beside a live one is not found again.
      const again = await revoke(asked);
      assert.strictEqual(!again.success && again.error.kind, "key_not_found");
      assert.deepStrictEqual(liveIds(store), ["other"]);
    }
  });

  it("revokes the newer key when a save lands in between", async () => {
    const store = replacedMeanwhile(1);
    await store.saveKey(storedKey());
    const { auditLog, revoke } = await setup(store);

    assert.strictEqual((await revoke()).success, true);

    assert.deepStrictEqual(liveIds(store), []);
    assert.strictEqual(auditLog.getEvents()[0].keyId, "newer-1");
  });

  it("answers an error, never success, while a live key remains", async () => {
    const store = replacedMeanwhile(2);
    await store.saveKey(storedKey());
    const { auditLog, revoke } = await setup(store);

    const result = await revoke();

    assert.strictEqual(
      !result.success && result.error.kind,
      "metadata_store_error",
    );
    assert.deepStrictEqual(liveIds(store), ["newer-2"]);
    assert.deepStrictEqual(auditLog.getEvents(), []);
  });

  it("passes a store failure on", async () => {
    for (const method of ["findLiveKey", "revokeKey"] as const) {
      const store = new StubKeyStoreAdapter();
      await store.saveKey(storedKey());
      store[method] = storeFailure;
      const result = await (await setup(store)).revoke();

      assert.strictEqual(
        !result.success && result.error.kind,
        "metadata_store_error",
      );
    }
  });
});
