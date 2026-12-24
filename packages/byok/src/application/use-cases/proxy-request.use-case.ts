import type { Result, ByokError } from "../../domain/index.js";
import { ok, err } from "../../domain/index.js";
import { constructAAD } from "../../domain/index.js";
import type { AAD } from "../../domain/value-objects/aad.vo.js";
import type {
  ProxyRequestPort,
  ProxyRequestInput,
  ProxyRequestOutput,
  ProxyStreamResult,
} from "../ports/in/proxy-request-port.port.js";
import type { ServerEncryptionPort } from "../ports/out/server-encryption-port.port.js";
import type { RevocationStorePort } from "../ports/out/revocation-store-port.port.js";
import type { ProviderProxyPort } from "../ports/out/provider-proxy-port.port.js";
import type { AuditLogPort } from "../ports/out/audit-log-port.port.js";
import type { KeyMetadataStorePort } from "../ports/out/key-metadata-store-port.port.js";

export class ProxyRequestUseCase implements ProxyRequestPort {
  constructor(
    private readonly encryption: ServerEncryptionPort,
    private readonly revocationStore: RevocationStorePort,
    private readonly providerProxy: ProviderProxyPort,
    private readonly auditLog: AuditLogPort,
    private readonly metadataStore: KeyMetadataStorePort,
  ) {}

  private async checkRevocation(
    input: ProxyRequestInput,
  ): Promise<Result<true, ByokError>> {
    const revocationResult = await this.revocationStore.isRevoked(
      input.userId,
      input.provider,
    );
    if (!revocationResult.success) {
      return revocationResult;
    }
    if (revocationResult.value) {
      await this.auditLog.record({
        eventType: "byok.key_revoked",
        userId: input.userId,
        provider: input.provider,
        timestamp: new Date().toISOString(),
        details: {},
      });
      return err({
        kind: "key_revoked",
        message: "Key has been revoked",
        provider: input.provider,
      });
    }
    return ok(true) as Result<true, ByokError>;
  }

  private async decryptKey(
    input: ProxyRequestInput,
  ): Promise<Result<{ rawKey: string; version: number; aad: AAD }, ByokError>> {
    const found = await this.metadataStore.findByUserAndProvider(
      input.userId,
      input.provider,
    );
    if (!found.success) {
      return found;
    }

    if (found.value) {
      const aad = constructAAD({
        userId: input.userId,
        provider: input.provider,
        keyId: found.value.keyId,
      });
      const decrypted = await this.encryption.decrypt({
        ciphertext: input.ciphertext,
        aad,
      });
      if (decrypted.success) {
        return ok({ ...decrypted.value, aad }) as Result<
          { rawKey: string; version: number; aad: AAD },
          ByokError
        >;
      }
    }

    await this.auditLog.record({
      eventType: "byok.decrypt_failure",
      userId: input.userId,
      provider: input.provider,
      timestamp: new Date().toISOString(),
      details: { reason: "decrypt_failed" },
    });
    return err({ kind: "invalid_ciphertext", message: "Decryption failed" });
  }

  private async reencryptIfNotCurrent(
    decrypted: { rawKey: string; version: number; aad: AAD },
    input: ProxyRequestInput,
  ): Promise<string | undefined> {
    const current = this.encryption.getActiveKeyVersion();
    if (decrypted.version === current) {
      return undefined;
    }
    const result = await this.encryption.encrypt({
      rawKey: decrypted.rawKey,
      aad: decrypted.aad,
      version: current,
    });

    if (result.success) {
      await this.auditLog.record({
        eventType: "byok.key_rotated",
        userId: input.userId,
        provider: input.provider,
        timestamp: new Date().toISOString(),
        details: { newVersion: result.value.version },
      });
      return result.value.ciphertext;
    }
    return undefined;
  }

  async execute(
    input: ProxyRequestInput,
  ): Promise<Result<ProxyRequestOutput, ByokError>> {
    const revCheck = await this.checkRevocation(input);
    if (!revCheck.success) return revCheck;

    const decryptCheck = await this.decryptKey(input);
    if (!decryptCheck.success) return decryptCheck;

    const { rawKey } = decryptCheck.value;

    const proxyResult = await this.providerProxy.proxy({
      rawKey,
      provider: input.provider,
      payload: input.payload,
    });

    if (!proxyResult.success) {
      await this.auditLog.record({
        eventType: "byok.proxy_called",
        userId: input.userId,
        provider: input.provider,
        timestamp: new Date().toISOString(),
        details: { failed: true },
      });
      return proxyResult;
    }

    const rotatedCiphertext = await this.reencryptIfNotCurrent(
      decryptCheck.value,
      input,
    );

    await this.auditLog.record({
      eventType: "byok.proxy_called",
      userId: input.userId,
      provider: input.provider,
      timestamp: new Date().toISOString(),
      details: { statusCode: proxyResult.value.statusCode },
    });

    return ok({
      data: proxyResult.value.data,
      rotatedCiphertext,
    } satisfies ProxyRequestOutput) as Result<ProxyRequestOutput, ByokError>;
  }

  async streamExecute(
    input: ProxyRequestInput,
  ): Promise<Result<ProxyStreamResult, ByokError>> {
    const revCheck = await this.checkRevocation(input);
    if (!revCheck.success) return revCheck;

    const decryptCheck = await this.decryptKey(input);
    if (!decryptCheck.success) return decryptCheck;

    const { rawKey } = decryptCheck.value;

    const streamResult = await this.providerProxy.streamProxy({
      rawKey,
      provider: input.provider,
      payload: input.payload,
    });

    if (!streamResult.success) {
      await this.auditLog.record({
        eventType: "byok.proxy_called",
        userId: input.userId,
        provider: input.provider,
        timestamp: new Date().toISOString(),
        details: { failed: true, streaming: true },
      });
      return streamResult;
    }

    const rotatedCiphertext = await this.reencryptIfNotCurrent(
      decryptCheck.value,
      input,
    );

    await this.auditLog.record({
      eventType: "byok.proxy_called",
      userId: input.userId,
      provider: input.provider,
      timestamp: new Date().toISOString(),
      details: { streaming: true },
    });

    return ok({
      stream: streamResult.value,
      rotatedCiphertext,
    } satisfies ProxyStreamResult) as Result<ProxyStreamResult, ByokError>;
  }
}
