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
import type { ProviderProxyPort } from "../ports/out/provider-proxy-port.port.js";
import type { AuditLogPort } from "../ports/out/audit-log-port.port.js";
import type { KeyStorePort } from "../ports/out/key-store-port.port.js";

interface OpenedKey {
  readonly keyId: string;
  readonly rawKey: string;
  readonly version: number;
  readonly aad: AAD;
}

/** What the audit log may hold about a failed call: the status only. */
function statusOf(error: ByokError): { status?: number } {
  return error.kind === "provider_error" ? { status: error.statusCode } : {};
}

export class ProxyRequestUseCase implements ProxyRequestPort {
  constructor(
    private readonly encryption: ServerEncryptionPort,
    private readonly keyStore: KeyStorePort,
    private readonly providerProxy: ProviderProxyPort,
    private readonly auditLog: AuditLogPort,
  ) {}

  /** Loads the live key for this user and provider and decrypts it. */
  private async openKey(
    input: ProxyRequestInput,
  ): Promise<Result<OpenedKey, ByokError>> {
    const found = await this.keyStore.findLiveKey(input.userId, input.provider);
    if (!found.success) {
      return found;
    }
    if (!found.value) {
      await this.auditLog.record({
        eventType: "byok.use_refused",
        userId: input.userId,
        provider: input.provider,
        timestamp: new Date().toISOString(),
        details: { reason: "no_live_key" },
      });
      return err({
        kind: "key_not_found",
        message: "No key found for this user and provider",
        provider: input.provider,
      });
    }

    const { keyId, ciphertext } = found.value;
    // Bound to what was asked for, not to what the row says about itself.
    const aad = constructAAD({
      userId: input.userId,
      provider: input.provider,
      keyId,
    });
    const decrypted = await this.encryption.decrypt({ ciphertext, aad });
    if (!decrypted.success) {
      await this.auditLog.record({
        eventType: "byok.decrypt_failure",
        userId: input.userId,
        provider: input.provider,
        timestamp: new Date().toISOString(),
        details: { reason: "decrypt_failed" },
      });
      return err({ kind: "invalid_ciphertext", message: "Decryption failed" });
    }

    // A failure to note the use does not stop the request.
    await this.keyStore.markUsed(input.userId, keyId);
    return ok({ ...decrypted.value, keyId, aad }) as Result<
      OpenedKey,
      ByokError
    >;
  }

  /**
   * Stores the key under the current secret when it was read under another.
   * A row revoked or replaced since it was read is left as it is, and the
   * request goes on either way.
   */
  private async reencryptIfNotCurrent(
    opened: OpenedKey,
    input: ProxyRequestInput,
  ): Promise<void> {
    const current = this.encryption.getActiveKeyVersion();
    if (opened.version === current) {
      return;
    }
    const result = await this.encryption.encrypt({
      rawKey: opened.rawKey,
      aad: opened.aad,
      version: current,
    });
    if (!result.success) {
      return;
    }
    const written = await this.keyStore.replaceEncryptedValue(
      input.userId,
      opened.keyId,
      {
        ciphertext: result.value.ciphertext,
        secretVersion: result.value.version,
      },
    );
    if (written.success && written.value) {
      await this.auditLog.record({
        eventType: "byok.key_rotated",
        userId: input.userId,
        provider: input.provider,
        keyId: opened.keyId,
        timestamp: new Date().toISOString(),
        details: { newVersion: result.value.version },
      });
    }
  }

  async execute(
    input: ProxyRequestInput,
  ): Promise<Result<ProxyRequestOutput, ByokError>> {
    const opened = await this.openKey(input);
    if (!opened.success) return opened;

    const { rawKey } = opened.value;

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
        details: { failed: true, ...statusOf(proxyResult.error) },
      });
      return proxyResult;
    }

    await this.reencryptIfNotCurrent(opened.value, input);

    await this.auditLog.record({
      eventType: "byok.proxy_called",
      userId: input.userId,
      provider: input.provider,
      timestamp: new Date().toISOString(),
      details: { statusCode: proxyResult.value.statusCode },
    });

    return ok({
      data: proxyResult.value.data,
    } satisfies ProxyRequestOutput) as Result<ProxyRequestOutput, ByokError>;
  }

  async streamExecute(
    input: ProxyRequestInput,
  ): Promise<Result<ProxyStreamResult, ByokError>> {
    const opened = await this.openKey(input);
    if (!opened.success) return opened;

    const { rawKey } = opened.value;

    const streamResult = await this.providerProxy.streamProxy({
      rawKey,
      provider: input.provider,
      payload: input.payload,
      signal: input.signal,
    });

    if (!streamResult.success) {
      await this.auditLog.record({
        eventType: "byok.proxy_called",
        userId: input.userId,
        provider: input.provider,
        timestamp: new Date().toISOString(),
        details: {
          failed: true,
          streaming: true,
          ...statusOf(streamResult.error),
        },
      });
      return streamResult;
    }

    await this.reencryptIfNotCurrent(opened.value, input);

    await this.auditLog.record({
      eventType: "byok.proxy_called",
      userId: input.userId,
      provider: input.provider,
      timestamp: new Date().toISOString(),
      details: { streaming: true },
    });

    return ok({
      stream: streamResult.value,
    } satisfies ProxyStreamResult) as Result<ProxyStreamResult, ByokError>;
  }
}
