import type { Result } from "@hexagen/shared";
import type { ByokError, ByokProvider } from "../../../domain/index.js";
import type { KeySummary } from "../out/key-store-port.port.js";

export interface EncryptKeyInput {
  readonly apiKey: string;
  readonly provider: ByokProvider;
  readonly userId: string;
}

/** What the caller learns about the stored key. */
export type StoredKeyReceipt = Pick<
  KeySummary,
  "keyId" | "provider" | "lastFour" | "createdAt"
>;

export interface EncryptKeyPort {
  execute(input: EncryptKeyInput): Promise<Result<StoredKeyReceipt, ByokError>>;
}
