import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { ProxyRequestUseCase } from "../../../src/application/use-cases/proxy-request.use-case.js";
import { StubEncryptionAdapter } from "../../doubles/stub-encryption.adapter.js";
import { StubProviderProxyAdapter } from "../../doubles/stub-provider-proxy.adapter.js";
import { StubAuditLogAdapter } from "../../doubles/stub-audit-log.adapter.js";
import {
  StubKeyStoreAdapter,
  storeFailure,
  storedKey,
} from "../../doubles/stub-key-store.adapter.js";
import { EncryptApiKeyUseCase } from "../../../src/application/use-cases/encrypt-api-key.use-case.js";
import { RevokeKeyUseCase } from "../../../src/application/use-cases/revoke-key.use-case.js";
import { AesGcmEncryptionAdapter } from "../../../src/infrastructure/adapters/aes-gcm-encryption.adapter.js";
import { constructAAD } from "../../../src/domain/value-objects/aad.vo.js";
import type { ProviderProxyRequest } from "../../../src/application/ports/out/provider-proxy-port.port.js";

async function setupProxyDeps(options?: {
  encryption?: StubEncryptionAdapter;
  providerProxy?: StubProviderProxyAdapter;
  auditLog?: StubAuditLogAdapter;
  keyStore?: StubKeyStoreAdapter;
  ciphertext?: string;
}) {
  const encryption = options?.encryption ?? new StubEncryptionAdapter();
  const providerProxy =
    options?.providerProxy ?? new StubProviderProxyAdapter();
  const auditLog = options?.auditLog ?? new StubAuditLogAdapter();
  const keyStore = options?.keyStore ?? new StubKeyStoreAdapter();
  if (!options?.keyStore) {
    await keyStore.saveKey(
      storedKey(options?.ciphertext ? { ciphertext: options.ciphertext } : {}),
    );
  }

  const useCase = new ProxyRequestUseCase(
    encryption,
    keyStore,
    providerProxy,
    auditLog,
  );

  return { useCase, encryption, providerProxy, auditLog, keyStore };
}

/** A key that was stored and then revoked. */
async function revokedStore(): Promise<StubKeyStoreAdapter> {
  const keyStore = new StubKeyStoreAdapter();
  await keyStore.saveKey(storedKey());
  await keyStore.revokeKey("user-1", "key-1");
  return keyStore;
}

/** Keeps what was sent on, and may act while the call is running. */
class RecordingProxy extends StubProviderProxyAdapter {
  readonly sent: ProviderProxyRequest[] = [];
  constructor(private readonly during?: () => Promise<unknown>) {
    super();
  }
  override async proxy(request: ProviderProxyRequest) {
    this.sent.push(request);
    await this.during?.();
    return super.proxy(request);
  }
  override async streamProxy(request: ProviderProxyRequest) {
    this.sent.push(request);
    await this.during?.();
    return super.streamProxy(request);
  }
}

describe("ProxyRequestUseCase", () => {
  it("returns proxy response data for a live key and marks it used", async () => {
    const { useCase, keyStore } = await setupProxyDeps();

    const result = await useCase.execute({
      provider: "openai",
      payload: { model: "gpt-4", messages: [] },
      userId: "user-1",
    });

    assert.strictEqual(result.success, true);
    assert.notStrictEqual(keyStore.rows[0].lastUsedAt, null);
    if (result.success) {
      assert.ok(result.value.data);
      assert.strictEqual(
        (
          result.value.data.choices as Array<{ message: { content: string } }>
        )[0].message.content,
        "stub response",
      );
    }
  });

  it("returns err with kind key_not_found when the key is revoked", async () => {
    const { useCase } = await setupProxyDeps({
      keyStore: await revokedStore(),
    });

    const result = await useCase.execute({
      provider: "openai",
      payload: {},
      userId: "user-1",
    });

    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "key_not_found");
    }
  });

  it("returns err with kind invalid_ciphertext when decryption fails", async () => {
    const { useCase } = await setupProxyDeps({
      ciphertext: "invalid-no-prefix",
    });

    const result = await useCase.execute({
      provider: "openai",
      payload: {},
      userId: "user-1",
    });

    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "invalid_ciphertext");
    }
  });

  it("returns err when provider proxy fails", async () => {
    const providerProxy = new StubProviderProxyAdapter({ shouldFail: true });
    const { useCase } = await setupProxyDeps({ providerProxy });

    const result = await useCase.execute({
      provider: "openai",
      payload: {},
      userId: "user-1",
    });

    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.strictEqual(result.error.kind, "provider_error");
    }
  });

  it("stores a re-encrypted value when the secret is not the current one", async () => {
    const encryption = new StubEncryptionAdapter({ activeVersion: 2 });
    const { useCase, keyStore } = await setupProxyDeps({ encryption });

    const result = await useCase.execute({
      provider: "openai",
      payload: {},
      userId: "user-1",
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(keyStore.rows[0].ciphertext, "v2:STUB_ENCRYPTED");
    assert.strictEqual(keyStore.rows[0].secretVersion, 2);
  });

  it("writes nothing when the value already uses the current secret", async () => {
    const encryption = new StubEncryptionAdapter({ activeVersion: 1 });
    const { useCase, keyStore } = await setupProxyDeps({ encryption });

    const result = await useCase.execute({
      provider: "openai",
      payload: {},
      userId: "user-1",
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(keyStore.rows[0].ciphertext, "v1:some-ciphertext");
  });

  it("records a refused use, without key material", async () => {
    const { useCase, auditLog } = await setupProxyDeps({
      keyStore: await revokedStore(),
    });

    await useCase.execute({
      provider: "openai",
      payload: {},
      userId: "user-1",
    });

    assert.deepStrictEqual(
      auditLog.getEvents().map((e) => [e.eventType, e.keyId, e.details]),
      [["byok.use_refused", undefined, { reason: "no_live_key" }]],
    );
  });

  it("records audit event on decryption failure", async () => {
    const auditLog = new StubAuditLogAdapter();
    const { useCase } = await setupProxyDeps({
      ciphertext: "invalid-no-prefix",
      auditLog,
    });

    await useCase.execute({
      provider: "openai",
      payload: {},
      userId: "user-1",
    });

    const events = auditLog.getEvents();
    assert.ok(events.some((e) => e.eventType === "byok.decrypt_failure"));
  });

  describe("streamExecute", () => {
    it("returns ReadableStream for a live key", async () => {
      const { useCase } = await setupProxyDeps();

      const result = await useCase.streamExecute({
        provider: "openai",
        payload: { model: "gpt-4", messages: [], stream: true },
        userId: "user-1",
      });

      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.ok(result.value.stream instanceof ReadableStream);
        const reader = result.value.stream.getReader();
        const { value } = await reader.read();
        assert.ok(value instanceof Uint8Array);
        reader.releaseLock();
      }
    });

    it("returns err with kind key_not_found when the key is revoked", async () => {
      const { useCase } = await setupProxyDeps({
        keyStore: await revokedStore(),
      });

      const result = await useCase.streamExecute({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });

      assert.strictEqual(result.success, false);
      if (!result.success) {
        assert.strictEqual(result.error.kind, "key_not_found");
      }
    });

    it("returns err with kind invalid_ciphertext when decryption fails", async () => {
      const { useCase } = await setupProxyDeps({
        ciphertext: "invalid-no-prefix",
      });

      const result = await useCase.streamExecute({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });

      assert.strictEqual(result.success, false);
      if (!result.success) {
        assert.strictEqual(result.error.kind, "invalid_ciphertext");
      }
    });

    it("returns err when provider stream proxy fails", async () => {
      const providerProxy = new StubProviderProxyAdapter({ shouldFail: true });
      const { useCase } = await setupProxyDeps({ providerProxy });

      const result = await useCase.streamExecute({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });

      assert.strictEqual(result.success, false);
      if (!result.success) {
        assert.strictEqual(result.error.kind, "provider_error");
      }
    });

    it("stores a re-encrypted value when the secret is not the current one", async () => {
      const encryption = new StubEncryptionAdapter({ activeVersion: 2 });
      const { useCase, keyStore } = await setupProxyDeps({ encryption });

      const result = await useCase.streamExecute({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(keyStore.rows[0].ciphertext, "v2:STUB_ENCRYPTED");
    });

    it("writes nothing when the value already uses the current secret", async () => {
      const encryption = new StubEncryptionAdapter({ activeVersion: 1 });
      const { useCase, keyStore } = await setupProxyDeps({ encryption });

      const result = await useCase.streamExecute({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(keyStore.rows[0].ciphertext, "v1:some-ciphertext");
    });

    it("records streaming audit event on success", async () => {
      const auditLog = new StubAuditLogAdapter();
      const { useCase } = await setupProxyDeps({ auditLog });

      await useCase.streamExecute({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });

      const events = auditLog.getEvents();
      assert.ok(
        events.some(
          (e) =>
            e.eventType === "byok.proxy_called" &&
            e.details?.streaming === true,
        ),
      );
    });

    it("records streaming audit event on provider failure", async () => {
      const providerProxy = new StubProviderProxyAdapter({ shouldFail: true });
      const auditLog = new StubAuditLogAdapter();
      const { useCase } = await setupProxyDeps({ providerProxy, auditLog });

      await useCase.streamExecute({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });

      const events = auditLog.getEvents();
      assert.ok(
        events.some(
          (e) =>
            e.eventType === "byok.proxy_called" &&
            e.details?.failed === true &&
            e.details?.streaming === true,
        ),
      );
    });
  });

  it("answers key_not_found when no key is on record", async () => {
    const { useCase } = await setupProxyDeps({
      keyStore: new StubKeyStoreAdapter(),
    });
    const result = await useCase.execute({
      provider: "openai",
      payload: {},
      userId: "user-1",
    });
    assert.strictEqual(!result.success && result.error.kind, "key_not_found");
  });

  it("finishes the request, and writes nothing, when the key is revoked meanwhile", async () => {
    for (const method of ["execute", "streamExecute"] as const) {
      const keyStore = new StubKeyStoreAdapter();
      await keyStore.saveKey(storedKey());
      const { useCase, auditLog } = await setupProxyDeps({
        keyStore,
        encryption: new StubEncryptionAdapter({ activeVersion: 2 }),
        providerProxy: new RecordingProxy(() =>
          keyStore.revokeKey("user-1", "key-1"),
        ),
      });

      const result = await useCase[method]({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(keyStore.rows[0].ciphertext, "");
      assert.strictEqual(keyStore.rows[0].secretVersion, 1);
      assert.ok(
        !auditLog.getEvents().some((e) => e.eventType === "byok.key_rotated"),
      );
    }
  });

  it("uses a key for a provider other than openai that the encrypt use case stored", async () => {
    const encryption = new AesGcmEncryptionAdapter({
      SERVER_ENCRYPTION_SECRET: Buffer.alloc(32, 7).toString("base64"),
    });
    const keyStore = new StubKeyStoreAdapter();
    const auditLog = new StubAuditLogAdapter();
    const apiKey = `sk-ant-${"x".repeat(40)}`;
    const stored = await new EncryptApiKeyUseCase(
      encryption,
      keyStore,
      auditLog,
    ).execute({ apiKey, provider: "anthropic", userId: "user-1" });
    assert.ok(stored.success);
    const providerProxy = new RecordingProxy();
    const { useCase } = await setupProxyDeps({
      encryption: encryption as unknown as StubEncryptionAdapter,
      keyStore,
      providerProxy,
    });
    const input = {
      provider: "anthropic" as const,
      payload: {},
      userId: "user-1",
    };

    assert.strictEqual((await useCase.execute(input)).success, true);
    assert.strictEqual((await useCase.streamExecute(input)).success, true);
    assert.deepStrictEqual(
      providerProxy.sent.map((r) => [r.provider, r.rawKey]),
      [
        ["anthropic", apiKey],
        ["anthropic", apiKey],
      ],
    );
  });

  it("looks up the provider asked for, beside a revoked key of another", async () => {
    for (const [revoked, live] of [
      ["anthropic", "openai"],
      ["openai", "anthropic"],
    ] as const) {
      const keyStore = new StubKeyStoreAdapter();
      await keyStore.saveKey(storedKey({ keyId: "gone", provider: revoked }));
      await keyStore.saveKey(storedKey({ keyId: "here", provider: live }));
      await keyStore.revokeKey("user-1", "gone");
      const providerProxy = new RecordingProxy();
      const { useCase } = await setupProxyDeps({ keyStore, providerProxy });
      const call = (provider: typeof live | typeof revoked) =>
        useCase.execute({ provider, payload: {}, userId: "user-1" });

      const refused = await call(revoked);
      assert.strictEqual(
        !refused.success && refused.error.kind,
        "key_not_found",
      );
      assert.strictEqual((await call(live)).success, true);
      assert.deepStrictEqual(
        providerProxy.sent.map((r) => r.provider),
        [live],
      );
    }
  });

  it("decrypts and forwards a key for a provider other than openai", async () => {
    const encryption = new AesGcmEncryptionAdapter({
      SERVER_ENCRYPTION_SECRET: Buffer.alloc(32, 7).toString("base64"),
    });
    const rawKey = "made-up-anthropic-key";
    const encrypted = await encryption.encrypt({
      rawKey,
      aad: constructAAD({
        userId: "user-1",
        provider: "anthropic",
        keyId: "key-a",
      }),
      version: 1,
    });
    assert.ok(encrypted.success);

    const keyStore = new StubKeyStoreAdapter();
    await keyStore.saveKey(
      storedKey({
        keyId: "key-a",
        provider: "anthropic",
        ciphertext: encrypted.value.ciphertext,
      }),
    );
    const providerProxy = new RecordingProxy();
    const useCase = new ProxyRequestUseCase(
      encryption,
      keyStore,
      providerProxy,
      new StubAuditLogAdapter(),
    );
    const input = {
      provider: "anthropic" as const,
      payload: {},
      userId: "user-1",
    };

    assert.strictEqual((await useCase.execute(input)).success, true);
    assert.strictEqual((await useCase.streamExecute(input)).success, true);
    assert.deepStrictEqual(
      providerProxy.sent.map((r) => [r.provider, r.rawKey]),
      [
        ["anthropic", rawKey],
        ["anthropic", rawKey],
      ],
    );
  });

  it("puts no raw key and no encrypted value into any audit event", async () => {
    const encryption = new StubEncryptionAdapter({ activeVersion: 2 });
    const auditLog = new StubAuditLogAdapter();
    const keyStore = new StubKeyStoreAdapter();
    const { useCase } = await setupProxyDeps({
      encryption,
      auditLog,
      keyStore,
    });
    const user = { provider: "openai" as const, userId: "user-1" };
    const save = () =>
      new EncryptApiKeyUseCase(encryption, keyStore, auditLog).execute({
        ...user,
        apiKey: `sk-${"x".repeat(40)}`,
      });
    const call = () => useCase.execute({ ...user, payload: {} });

    await save();
    await save();
    await call(); // The stub cannot decrypt the version it just wrote.
    await keyStore.saveKey(storedKey());
    await call(); // Re-encrypts.
    const revoke = new RevokeKeyUseCase(keyStore, auditLog);
    await revoke.execute({ ...user, revokedBy: "user-1" });
    await call();

    const events = auditLog.getEvents();
    assert.deepStrictEqual(
      [...new Set(events.map((e) => e.eventType))].sort(),
      [
        "byok.decrypt_failure",
        "byok.key_revoked",
        "byok.key_rotated",
        "byok.key_stored",
        "byok.proxy_called",
        "byok.use_refused",
      ],
    );
    assert.doesNotMatch(
      JSON.stringify(events),
      /sk-|STUB_ENCRYPTED|some-ciphertext/,
    );
  });

  it("goes on when the use of the key cannot be noted", async () => {
    const keyStore = new StubKeyStoreAdapter();
    await keyStore.saveKey(storedKey());
    keyStore.markUsed = storeFailure;
    const { useCase } = await setupProxyDeps({ keyStore });

    for (const method of ["execute", "streamExecute"] as const) {
      const result = await useCase[method]({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });
      assert.strictEqual(result.success, true);
    }
  });

  it("names the signed-in user when it notes a use and re-encrypts", async () => {
    for (const method of ["execute", "streamExecute"] as const) {
      const keyStore = new StubKeyStoreAdapter();
      await keyStore.saveKey(storedKey({ userId: "user-7" }));
      const used = vi.spyOn(keyStore, "markUsed");
      const replaced = vi.spyOn(keyStore, "replaceEncryptedValue");
      const encryption = new StubEncryptionAdapter({ activeVersion: 2 });
      const { useCase } = await setupProxyDeps({ keyStore, encryption });

      await useCase[method]({
        provider: "openai",
        payload: {},
        userId: "user-7",
      });

      assert.deepStrictEqual(used.mock.calls, [["user-7", "key-1"]]);
      assert.deepStrictEqual(
        replaced.mock.calls.map(([userId, keyId]) => [userId, keyId]),
        [["user-7", "key-1"]],
      );
    }
  });
});

describe("ProxyRequestUseCase and a failed call", () => {
  it.each(["execute", "streamExecute"] as const)(
    "%s records the status and nothing the provider said",
    async (method) => {
      const { useCase, auditLog } = await setupProxyDeps({
        providerProxy: new StubProviderProxyAdapter({
          shouldFail: true,
          failStatusCode: 429,
        }),
      });

      await useCase[method]({
        provider: "openai",
        payload: {},
        userId: "user-1",
      });

      const [event] = auditLog.getEvents();
      assert.deepStrictEqual(event?.details, {
        failed: true,
        ...(method === "streamExecute" && { streaming: true }),
        status: 429,
      });
    },
  );
});
