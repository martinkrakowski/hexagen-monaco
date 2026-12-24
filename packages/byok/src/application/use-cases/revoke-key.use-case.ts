import type { Result, ByokError } from "../../domain/index.js";
import { ok, err } from "../../domain/index.js";
import type {
  RevokeKeyPort,
  RevokeKeyInput,
} from "../ports/in/revoke-key-port.port.js";
import type { KeyStorePort } from "../ports/out/key-store-port.port.js";
import type { AuditLogPort } from "../ports/out/audit-log-port.port.js";

/** A save between the lookup and the revoke gets one more look. */
const ATTEMPTS = 2;

export class RevokeKeyUseCase implements RevokeKeyPort {
  constructor(
    private readonly keyStore: KeyStorePort,
    private readonly auditLog: AuditLogPort,
  ) {}

  async execute(input: RevokeKeyInput): Promise<Result<void, ByokError>> {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const found = await this.keyStore.findLiveKey(
        input.userId,
        input.provider,
      );
      if (!found.success) {
        return found;
      }
      if (!found.value) {
        return err({
          kind: "key_not_found",
          message: "No key found for this user and provider",
          provider: input.provider,
        });
      }

      const { keyId } = found.value;
      const revoked = await this.keyStore.revokeKey(input.userId, keyId);
      if (!revoked.success) {
        return revoked;
      }
      if (revoked.value) {
        await this.auditLog.record({
          eventType: "byok.key_revoked",
          userId: input.userId,
          provider: input.provider,
          keyId,
          timestamp: new Date().toISOString(),
          details: { revokedBy: input.revokedBy, reason: "revoked" },
        });
        return ok(undefined) as Result<void, ByokError>;
      }
    }

    // A live key may remain, so this must not read as revoked.
    return err({
      kind: "metadata_store_error",
      message: "The key could not be revoked",
    });
  }
}
