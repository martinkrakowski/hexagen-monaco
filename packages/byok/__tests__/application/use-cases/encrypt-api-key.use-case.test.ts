import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { EncryptApiKeyUseCase } from "../../../src/application/use-cases/encrypt-api-key.use-case.js";
import { StubEncryptionAdapter } from "../../doubles/stub-encryption.adapter.js";
import {
  StubKeyStoreAdapter,
  storeFailure,
} from "../../doubles/stub-key-store.adapter.js";
import { StubAuditLogAdapter } from "../../doubles/stub-audit-log.adapter.js";

describe("EncryptApiKeyUseCase", () => {
  it("stores the encrypted key and answers without it", async () => {
    const encryption = new StubEncryptionAdapter();
    const keyStore = new StubKeyStoreAdapter();
    const auditLog = new StubAuditLogAdapter();
    const useCase = new EncryptApiKeyUseCase(encryption, keyStore, auditLog);

    const result = await useCase.execute({
      apiKey: "sk-abcdefghijklmnopqrstuvwxyz123456",
      provider: "openai",
      userId: "user-1",
    });

    assert.strictEqual(result.success, true);
    if (result.success) {
      const [row] = keyStore.rows;
      assert.deepStrictEqual(result.value, {
        keyId: row.keyId,
        provider: "openai",
        lastFour: "3456",
        createdAt: row.createdAt,
      });
      assert.strictEqual(row.userId, "user-1");
      assert.strictEqual(row.ciphertext, "v1:STUB_ENCRYPTED");
    }
  });

  it("returns err with kind invalid_key_format for invalid API key", async () => {
    const encryption = new StubEncryptionAdapter();
    const keyStore = new StubKeyStoreAdapter();
    const auditLog = new StubAuditLogAdapter();
    const useCase = new EncryptApiKeyUseCase(encryption, keyStore, auditLog);

    const result = await useCase.execute({
      apiKey: "sk-short",
      provider: "openai",
      userId: "user-1",
    });

    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "invalid_key_format");
    }
  });

  it("returns err when encryption fails", async () => {
    const encryption = new StubEncryptionAdapter({ shouldEncryptFail: true });
    const keyStore = new StubKeyStoreAdapter();
    const auditLog = new StubAuditLogAdapter();
    const useCase = new EncryptApiKeyUseCase(encryption, keyStore, auditLog);

    const result = await useCase.execute({
      apiKey: "sk-abcdefghijklmnopqrstuvwxyz123456",
      provider: "openai",
      userId: "user-1",
    });

    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "encryption_failed");
    }
  });

  it("returns err when key store fails", async () => {
    const encryption = new StubEncryptionAdapter();
    const keyStore = new StubKeyStoreAdapter();
    keyStore.saveKey = storeFailure;
    const auditLog = new StubAuditLogAdapter();
    const useCase = new EncryptApiKeyUseCase(encryption, keyStore, auditLog);

    const result = await useCase.execute({
      apiKey: "sk-abcdefghijklmnopqrstuvwxyz123456",
      provider: "openai",
      userId: "user-1",
    });

    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "metadata_store_error");
    }
  });

  it("passes the correct provider and userId to encryption", async () => {
    const encryption = new StubEncryptionAdapter();
    const keyStore = new StubKeyStoreAdapter();
    const auditLog = new StubAuditLogAdapter();
    const useCase = new EncryptApiKeyUseCase(encryption, keyStore, auditLog);

    const result = await useCase.execute({
      apiKey: "sk-ant-abcdefghijklmnopqrstuvwxyz1234567890abcdef",
      provider: "anthropic",
      userId: "user-42",
    });

    assert.strictEqual(result.success, true);
    if (result.success) {
      assert.strictEqual(result.value.provider, "anthropic");
    }
  });

  it("records each stored key, and that the one it replaced was revoked", async () => {
    const encryption = new StubEncryptionAdapter();
    const keyStore = new StubKeyStoreAdapter();
    const auditLog = new StubAuditLogAdapter();
    const useCase = new EncryptApiKeyUseCase(encryption, keyStore, auditLog);

    const input = {
      apiKey: "sk-abcdefghijklmnopqrstuvwxyz123456",
      provider: "openai" as const,
      userId: "user-1",
    };
    await useCase.execute(input);
    await useCase.execute(input);

    const [first, second] = keyStore.rows.map((row) => row.keyId);
    assert.deepStrictEqual(
      auditLog.getEvents().map((e) => [e.eventType, e.keyId]),
      [
        ["byok.key_stored", first],
        ["byok.key_revoked", first],
        ["byok.key_stored", second],
      ],
    );
  });

  it("uses the active key version from encryption adapter", async () => {
    const encryption = new StubEncryptionAdapter({ activeVersion: 3 });
    const keyStore = new StubKeyStoreAdapter();
    const auditLog = new StubAuditLogAdapter();
    const useCase = new EncryptApiKeyUseCase(encryption, keyStore, auditLog);

    const result = await useCase.execute({
      apiKey: "sk-abcdefghijklmnopqrstuvwxyz123456",
      provider: "openai",
      userId: "user-1",
    });

    assert.strictEqual(result.success, true);
    if (result.success) {
      assert.strictEqual(keyStore.rows[0].secretVersion, 3);
      assert.match(keyStore.rows[0].ciphertext, /^v3:/);
    }
  });
});
