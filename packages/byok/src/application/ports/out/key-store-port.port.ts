import type { Result } from "@hexagen/shared";
import type { ByokError } from "../../../domain/errors/byok-error.vo.js";
import type { ByokProvider } from "../../../domain/value-objects/provider.vo.js";

/** What may be shown about a key. It holds no encrypted value. */
export interface KeySummary {
  readonly keyId: string;
  readonly provider: ByokProvider;
  readonly lastFour: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

/** A stored key, live or revoked, without its encrypted value. */
export interface KeyRecord extends KeySummary {
  readonly revokedAt: string | null;
}

/** The one key in use for a user and provider. */
export interface LiveKey extends KeySummary {
  readonly userId: string;
  readonly ciphertext: string;
  readonly secretVersion: number;
}

export interface NewKey {
  readonly keyId: string;
  readonly userId: string;
  readonly provider: ByokProvider;
  readonly ciphertext: string;
  readonly secretVersion: number;
  readonly lastFour: string;
  readonly createdAt: string;
}

export interface EncryptedValue {
  readonly ciphertext: string;
  readonly secretVersion: number;
}

export interface SavedKey {
  /** The live key this save revoked, if there was one. */
  readonly replacedKeyId: string | null;
}

export interface KeyStorePort {
  /** Stores the key and revokes the live one it replaces, in one step. */
  saveKey(key: NewKey): Promise<Result<SavedKey, ByokError>>;
  findLiveKey(
    userId: string,
    provider: ByokProvider,
  ): Promise<Result<LiveKey | null, ByokError>>;
  /** Oldest first. */
  listLiveKeys(userId: string): Promise<Result<KeySummary[], ByokError>>;
  /** Live and revoked, oldest first. */
  listKeys(userId: string): Promise<Result<KeyRecord[], ByokError>>;
  /** Does nothing to a revoked key, or to one that is not this user's. */
  markUsed(userId: string, keyId: string): Promise<Result<void, ByokError>>;
  /** Writes only while this user's key is live. False when nothing was written. */
  replaceEncryptedValue(
    userId: string,
    keyId: string,
    value: EncryptedValue,
  ): Promise<Result<boolean, ByokError>>;
  /** Removes the encrypted value. False when this user has no such live key. */
  revokeKey(userId: string, keyId: string): Promise<Result<boolean, ByokError>>;
}
