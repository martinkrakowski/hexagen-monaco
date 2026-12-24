import crypto from "node:crypto";
import type { Result, ByokError } from "../../domain/index.js";
import { ok, err, aadToBuffer } from "../../domain/index.js";
import type {
  ServerEncryptionPort,
  EncryptInput,
  EncryptOutput,
  DecryptInput,
  DecryptOutput,
} from "../../application/ports/out/server-encryption-port.port.js";

const MIN_SECRET_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
// v2:{secret version}:{base64url(iv || tag || encrypted key)}
const CIPHERTEXT_PATTERN = /^v2:([1-9]\d*):([A-Za-z0-9_-]+)$/;

interface SecretRing {
  readonly currentVersion: number;
  readonly keys: ReadonlyMap<number, Buffer>;
}

// Errors name the variable only, never its value.
function parseSecret(name: string, value: string): Buffer {
  const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(value)
    ? Buffer.from(value, "base64")
    : Buffer.alloc(0);
  if (bytes.length < MIN_SECRET_BYTES) {
    throw new Error(
      `${name} must be at least ${MIN_SECRET_BYTES} random bytes in base64 (openssl rand -base64 32)`,
    );
  }
  return bytes;
}

function parseVersion(name: string, value: string): number {
  const version = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(version)) {
    throw new Error(`${name} must be a positive whole number`);
  }
  return version;
}

function deriveKey(secret: Buffer): Buffer {
  return Buffer.from(
    crypto.hkdfSync("sha256", secret, "byok-enc", "byok-key-v2", 32),
  );
}

function loadSecretRing(env: NodeJS.ProcessEnv): SecretRing {
  const read = (name: string) => env[name]?.trim() || undefined;

  const current = read("SERVER_ENCRYPTION_SECRET");
  if (!current) {
    throw new Error("SERVER_ENCRYPTION_SECRET environment variable is not set");
  }
  const currentSecret = parseSecret("SERVER_ENCRYPTION_SECRET", current);
  const currentVersion = parseVersion(
    "SERVER_ENCRYPTION_KEY_VERSION",
    read("SERVER_ENCRYPTION_KEY_VERSION") ?? "1",
  );
  const keys = new Map([[currentVersion, deriveKey(currentSecret)]]);

  const previous = read("SERVER_ENCRYPTION_SECRET_PREVIOUS");
  const previousVersionValue = read("SERVER_ENCRYPTION_KEY_VERSION_PREVIOUS");
  if (!previous && !previousVersionValue) return { currentVersion, keys };
  if (!previous || !previousVersionValue) {
    throw new Error(
      "SERVER_ENCRYPTION_SECRET_PREVIOUS and SERVER_ENCRYPTION_KEY_VERSION_PREVIOUS must be set together",
    );
  }
  const previousSecret = parseSecret(
    "SERVER_ENCRYPTION_SECRET_PREVIOUS",
    previous,
  );
  const previousVersion = parseVersion(
    "SERVER_ENCRYPTION_KEY_VERSION_PREVIOUS",
    previousVersionValue,
  );
  if (previousVersion === currentVersion) {
    throw new Error(
      "The two encryption secrets need different version numbers",
    );
  }
  if (previousSecret.equals(currentSecret)) {
    throw new Error("The two encryption secrets must differ");
  }
  keys.set(previousVersion, deriveKey(previousSecret));
  return { currentVersion, keys };
}

function cannotDecrypt(): Result<DecryptOutput, ByokError> {
  return err({
    kind: "decryption_failed",
    message: "Cannot decrypt the stored key",
  } satisfies ByokError);
}

export class AesGcmEncryptionAdapter implements ServerEncryptionPort {
  private readonly ring: SecretRing;

  /** Throws when the encryption secrets are missing or unusable. */
  constructor(env: NodeJS.ProcessEnv = process.env) {
    try {
      this.ring = loadSecretRing(env);
    } catch (error) {
      // The code is safe to log, where the message is not.
      const code = env.SERVER_ENCRYPTION_SECRET?.trim()
        ? "BYOK_SECRET_INVALID"
        : "BYOK_SECRET_MISSING";
      throw Object.assign(error as Error, { code });
    }
  }

  async encrypt(
    input: EncryptInput,
  ): Promise<Result<EncryptOutput, ByokError>> {
    const failed = () =>
      err({
        kind: "encryption_failed",
        message: "Encryption failed",
      } satisfies ByokError) as Result<EncryptOutput, ByokError>;

    // Only the current secret encrypts.
    const key = this.ring.keys.get(input.version);
    if (!key || input.version !== this.ring.currentVersion) return failed();

    try {
      const iv = crypto.randomBytes(IV_BYTES);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, {
        authTagLength: TAG_BYTES,
      });
      cipher.setAAD(aadToBuffer(input.aad));
      const encrypted = Buffer.concat([
        cipher.update(input.rawKey, "utf-8"),
        cipher.final(),
      ]);
      const blob = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
      return ok({
        ciphertext: `v2:${input.version}:${blob.toString("base64url")}`,
        version: input.version,
      } satisfies EncryptOutput) as Result<EncryptOutput, ByokError>;
    } catch {
      return failed();
    }
  }

  async decrypt(
    input: DecryptInput,
  ): Promise<Result<DecryptOutput, ByokError>> {
    const match = CIPHERTEXT_PATTERN.exec(input.ciphertext);
    if (!match) return cannotDecrypt();

    const version = Number(match[1]);
    const key = this.ring.keys.get(version);
    const blob = Buffer.from(match[2] as string, "base64url");
    if (!key || blob.length < IV_BYTES + TAG_BYTES) return cannotDecrypt();

    try {
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        key,
        blob.subarray(0, IV_BYTES),
        { authTagLength: TAG_BYTES },
      );
      decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      decipher.setAAD(aadToBuffer(input.aad));
      const rawKey = Buffer.concat([
        decipher.update(blob.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString("utf-8");
      return ok({ rawKey, version } satisfies DecryptOutput) as Result<
        DecryptOutput,
        ByokError
      >;
    } catch {
      return cannotDecrypt();
    }
  }

  getActiveKeyVersion(): number {
    return this.ring.currentVersion;
  }
}
