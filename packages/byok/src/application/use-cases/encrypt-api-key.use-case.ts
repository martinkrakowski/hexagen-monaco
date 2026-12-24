import type { Result, ByokError } from "../../domain/index.js";
import { ok, err } from "../../domain/index.js";
import { constructAAD, validateApiKeyFormat } from "../../domain/index.js";
import type {
  EncryptKeyPort,
  EncryptKeyInput,
  StoredKeyReceipt,
} from "../ports/in/encrypt-key-port.port.js";
import type { ServerEncryptionPort } from "../ports/out/server-encryption-port.port.js";
import type { KeyStorePort } from "../ports/out/key-store-port.port.js";
import type { AuditLogPort } from "../ports/out/audit-log-port.port.js";

export class EncryptApiKeyUseCase implements EncryptKeyPort {
  constructor(
    private readonly encryption: ServerEncryptionPort,
    private readonly keyStore: KeyStorePort,
    private readonly auditLog: AuditLogPort,
  ) {}

  async execute(
    input: EncryptKeyInput,
  ): Promise<Result<StoredKeyReceipt, ByokError>> {
    const formatResult = validateApiKeyFormat(input.apiKey, input.provider);
    if (!formatResult.success) {
      return err(formatResult.error);
    }

    // The id is part of the binding, so it exists before encryption.
    const keyId = globalThis.crypto.randomUUID();
    const aad = constructAAD({
      userId: input.userId,
      provider: input.provider,
      keyId,
    });

    const encryptResult = await this.encryption.encrypt({
      rawKey: input.apiKey,
      aad,
      version: this.encryption.getActiveKeyVersion(),
    });

    if (!encryptResult.success) {
      return encryptResult;
    }

    const output = encryptResult.value;
    const receipt: StoredKeyReceipt = {
      keyId,
      provider: input.provider,
      // The format check guarantees at least 20 characters.
      lastFour: input.apiKey.slice(-4),
      createdAt: new Date().toISOString(),
    };

    const saved = await this.keyStore.saveKey({
      ...receipt,
      userId: input.userId,
      ciphertext: output.ciphertext,
      secretVersion: output.version,
    });

    if (!saved.success) {
      return saved;
    }

    if (saved.value.replacedKeyId) {
      await this.auditLog.record({
        eventType: "byok.key_revoked",
        userId: input.userId,
        provider: input.provider,
        keyId: saved.value.replacedKeyId,
        timestamp: new Date().toISOString(),
        details: { reason: "replaced" },
      });
    }

    await this.auditLog.record({
      eventType: "byok.key_stored",
      userId: input.userId,
      provider: input.provider,
      keyId,
      timestamp: new Date().toISOString(),
      details: { keyVersion: output.version },
    });

    return ok(receipt) as Result<StoredKeyReceipt, ByokError>;
  }
}
