import type { ByokProvider } from "./provider.vo.js";

/** Version of the stored key format. */
export const KEY_FORMAT_VERSION = 2;

/** The facts an encrypted key is bound to. All must match to decrypt it. */
export interface AAD {
  readonly formatVersion: number;
  readonly userId: string;
  readonly provider: ByokProvider;
  readonly keyId: string;
}

export function constructAAD(input: {
  userId: string;
  provider: ByokProvider;
  keyId: string;
}): AAD {
  return {
    formatVersion: KEY_FORMAT_VERSION,
    userId: input.userId,
    provider: input.provider,
    keyId: input.keyId,
  };
}

// A JSON array keeps the field boundaries, so two different inputs never give
// the same bytes.
export function aadToBuffer(aad: AAD): Buffer {
  return Buffer.from(
    JSON.stringify([aad.formatVersion, aad.userId, aad.provider, aad.keyId]),
    "utf-8",
  );
}
