import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { EncryptApiKeyUseCase } from "../../../src/application/use-cases/encrypt-api-key.use-case.js";
import { ProxyRequestUseCase } from "../../../src/application/use-cases/proxy-request.use-case.js";
import { StubAuditLogAdapter } from "../../doubles/stub-audit-log.adapter.js";
import { StubKeyMetadataAdapter } from "../../doubles/stub-key-metadata.adapter.js";
import { StubProviderProxyAdapter } from "../../doubles/stub-provider-proxy.adapter.js";
import { StubRevocationAdapter } from "../../doubles/stub-revocation.adapter.js";
import { AesGcmEncryptionAdapter } from "../../../src/infrastructure/adapters/aes-gcm-encryption.adapter.js";
import {
  constructAAD,
  type AAD,
} from "../../../src/domain/value-objects/aad.vo.js";

// Made-up, obviously non-secret test values.
const SECRET_A = Buffer.alloc(32, "a").toString("base64");
const SECRET_B = Buffer.alloc(32, "b").toString("base64");
const RAW_KEY = "sk-made-up-test-key-000000000000";
const AAD_ONE = constructAAD({
  userId: "user-1",
  provider: "openai",
  keyId: "key-1",
});

const first = () =>
  new AesGcmEncryptionAdapter({ SERVER_ENCRYPTION_SECRET: SECRET_A });

const rotated = () =>
  new AesGcmEncryptionAdapter({
    SERVER_ENCRYPTION_SECRET: SECRET_B,
    SERVER_ENCRYPTION_KEY_VERSION: "2",
    SERVER_ENCRYPTION_SECRET_PREVIOUS: SECRET_A,
    SERVER_ENCRYPTION_KEY_VERSION_PREVIOUS: "1",
  });

async function encrypt(
  adapter: AesGcmEncryptionAdapter,
  aad: AAD = AAD_ONE,
): Promise<string> {
  const result = await adapter.encrypt({
    rawKey: RAW_KEY,
    aad,
    version: adapter.getActiveKeyVersion(),
  });
  assert.ok(result.success);
  return result.value.ciphertext;
}

async function assertCannotDecrypt(
  adapter: AesGcmEncryptionAdapter,
  ciphertext: string,
  aad: AAD = AAD_ONE,
): Promise<void> {
  const result = await adapter.decrypt({ ciphertext, aad });
  assert.strictEqual(result.success, false);
  if (!result.success) {
    assert.strictEqual(result.error.kind, "decryption_failed");
  }
}

describe("AesGcmEncryptionAdapter", () => {
  it("decrypts what it encrypted, in the v2 format", async () => {
    const adapter = first();
    const ciphertext = await encrypt(adapter);
    assert.match(ciphertext, /^v2:1:[A-Za-z0-9_-]+$/);
    const result = await adapter.decrypt({ ciphertext, aad: AAD_ONE });
    assert.ok(result.success);
    assert.deepStrictEqual(result.value, { rawKey: RAW_KEY, version: 1 });
  });

  it("gives a different value for each encryption", async () => {
    const adapter = first();
    assert.notStrictEqual(await encrypt(adapter), await encrypt(adapter));
  });

  it("cannot decrypt when user, provider, key id or version differs", async () => {
    const adapter = first();
    const ciphertext = await encrypt(adapter);
    for (const changed of [
      { userId: "user-2" },
      { provider: "anthropic" as const },
      { keyId: "key-2" },
      { formatVersion: 3 },
    ]) {
      await assertCannotDecrypt(adapter, ciphertext, {
        ...AAD_ONE,
        ...changed,
      });
    }
  });

  it("decrypts a value made with the previous secret and re-encrypts it with the current one", async () => {
    const metadataStore = new StubKeyMetadataAdapter();
    const stored = await new EncryptApiKeyUseCase(
      first(),
      metadataStore,
      new StubAuditLogAdapter(),
    ).execute({ apiKey: RAW_KEY, provider: "openai", userId: "user-1" });
    assert.ok(stored.success);

    const adapter = rotated();
    const providerProxy = new StubProviderProxyAdapter();
    const result = await new ProxyRequestUseCase(
      adapter,
      new StubRevocationAdapter(),
      providerProxy,
      new StubAuditLogAdapter(),
      metadataStore,
    ).execute({
      ciphertext: stored.value.ciphertext,
      provider: "openai",
      payload: {},
      userId: "user-1",
    });
    assert.ok(result.success);
    const next = result.value.rotatedCiphertext;
    assert.ok(next?.startsWith("v2:2:"));
    const decrypted = await adapter.decrypt({
      ciphertext: next!,
      aad: constructAAD({
        userId: "user-1",
        provider: "openai",
        keyId: stored.value.keyId,
      }),
    });
    assert.ok(decrypted.success);
    assert.strictEqual(decrypted.value.rawKey, RAW_KEY);
  });

  it("does not encrypt with the previous secret", async () => {
    const result = await rotated().encrypt({
      rawKey: RAW_KEY,
      aad: AAD_ONE,
      version: 1,
    });
    assert.strictEqual(result.success, false);
  });

  it("cannot decrypt after the previous secret is removed", async () => {
    const old = await encrypt(first());
    const adapter = new AesGcmEncryptionAdapter({
      SERVER_ENCRYPTION_SECRET: SECRET_B,
      SERVER_ENCRYPTION_KEY_VERSION: "2",
    });
    await assertCannotDecrypt(adapter, old);
  });

  it("cannot decrypt a changed, v1 or malformed value", async () => {
    const adapter = first();
    const ciphertext = await encrypt(adapter);
    const blob = Buffer.from(ciphertext.slice("v2:1:".length), "base64url");
    blob[blob.length - 1]! ^= 0xff;
    for (const bad of [
      `v2:1:${blob.toString("base64url")}`,
      `v1:${ciphertext.slice("v2:1:".length)}`,
      "v2:1:AAAA",
      "no-version-prefix",
    ]) {
      await assertCannotDecrypt(adapter, bad);
    }
  });

  it("refuses to start with a short secret, and the error does not contain it", () => {
    const short = Buffer.alloc(16, "s").toString("base64");
    assert.throws(
      () => new AesGcmEncryptionAdapter({ SERVER_ENCRYPTION_SECRET: short }),
      (error: Error) =>
        /at least 32/.test(error.message) && !error.message.includes(short),
    );
  });

  it("refuses to start with a missing, repeated or badly numbered secret", () => {
    const current = { SERVER_ENCRYPTION_SECRET: SECRET_A };
    const previous = {
      SERVER_ENCRYPTION_SECRET_PREVIOUS: SECRET_B,
      SERVER_ENCRYPTION_KEY_VERSION_PREVIOUS: "2",
    };
    for (const env of [
      {},
      { ...current, SERVER_ENCRYPTION_KEY_VERSION: "1.5" },
      { ...current, SERVER_ENCRYPTION_KEY_VERSION: "0" },
      { ...current, SERVER_ENCRYPTION_SECRET_PREVIOUS: SECRET_B },
      { ...current, ...previous, SERVER_ENCRYPTION_KEY_VERSION: "2" },
      {
        ...current,
        ...previous,
        SERVER_ENCRYPTION_SECRET_PREVIOUS: SECRET_A,
      },
    ]) {
      assert.throws(() => new AesGcmEncryptionAdapter(env));
    }
  });
});
