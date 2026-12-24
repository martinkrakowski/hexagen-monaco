import type { Result } from "@hexagen/shared";
import type { ByokError } from "../../src/domain/errors/byok-error.vo.js";
import type { ByokProvider } from "../../src/domain/value-objects/provider.vo.js";
import type {
  EncryptedValue,
  KeyStorePort,
  NewKey,
} from "../../src/application/ports/out/key-store-port.port.js";

export type StubRow = NewKey & {
  lastUsedAt: string | null;
  revokedAt: string | null;
};

const ok = <T>(value: T): Result<T, ByokError> => ({ success: true, value });

export const storeFailure = async () => ({
  success: false as const,
  error: { kind: "metadata_store_error", message: "Stub" } as ByokError,
});

/** In-memory key table. A test makes a method fail by replacing it. */
export class StubKeyStoreAdapter implements KeyStorePort {
  readonly rows: StubRow[] = [];

  private live(userId: string): StubRow[] {
    return this.rows.filter((r) => r.userId === userId && !r.revokedAt);
  }

  private revoke(row: StubRow): void {
    row.revokedAt = "2026-01-02T00:00:00.000Z";
    Object.assign(row, { ciphertext: "" });
  }

  async saveKey(key: NewKey) {
    const old = this.live(key.userId).find((r) => r.provider === key.provider);
    if (old) this.revoke(old);
    this.rows.push({ ...key, lastUsedAt: null, revokedAt: null });
    return ok({ replacedKeyId: old?.keyId ?? null });
  }

  async findLiveKey(userId: string, provider: ByokProvider) {
    const row = this.live(userId).find((r) => r.provider === provider);
    return ok(row ? { ...row } : null);
  }

  async listLiveKeys(userId: string) {
    return ok(this.live(userId));
  }

  async listKeys(userId: string) {
    return ok(this.rows.filter((r) => r.userId === userId));
  }

  async markUsed(userId: string, keyId: string) {
    const row = this.live(userId).find((r) => r.keyId === keyId);
    if (row) row.lastUsedAt = "2026-01-03T00:00:00.000Z";
    return ok(undefined);
  }

  async replaceEncryptedValue(
    userId: string,
    keyId: string,
    value: EncryptedValue,
  ) {
    const row = this.live(userId).find((r) => r.keyId === keyId);
    if (row) Object.assign(row, value);
    return ok(row !== undefined);
  }

  async revokeKey(userId: string, keyId: string) {
    const row = this.live(userId).find((r) => r.keyId === keyId);
    if (row) this.revoke(row);
    return ok(row !== undefined);
  }
}

export function storedKey(over: Partial<NewKey> = {}): NewKey {
  return {
    keyId: "key-1",
    userId: "user-1",
    provider: "openai",
    ciphertext: "v1:some-ciphertext",
    secretVersion: 1,
    lastFour: "wxyz",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}
