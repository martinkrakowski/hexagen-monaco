import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

const HEX_DIGEST = /^[0-9a-f]{64}$/i;

/**
 * The service holds the SHA-256 of the call token, never the token: a file with
 * exactly 64 hex characters, read once at start. A link is followed, as a
 * mounted secret is one.
 */
export function readTokenDigest(path: string | undefined): Buffer {
  const refuse = () =>
    new Error("the token digest file must hold exactly 64 hex characters");
  if (!path) throw new Error("no token digest file is set");
  let text: string;
  try {
    const stats = statSync(path);
    // The size first: nothing large, and nothing that can block, is opened.
    if (!stats.isFile() || stats.size !== 64) throw refuse();
    text = readFileSync(path, "latin1");
  } catch {
    throw refuse();
  }
  if (!HEX_DIGEST.test(text)) throw refuse();
  return Buffer.from(text, "hex");
}

/**
 * Whether an `Authorization` header carries the token. Two 32-byte digests are
 * compared every time, so the time taken says nothing about the value sent.
 */
export function bearerMatches(
  header: string | undefined,
  digest: Buffer,
): boolean {
  const token = /^Bearer (\S+)$/i.exec(header ?? "")?.[1];
  // Node decodes header bytes as latin1; this gets the bytes back.
  const sent = createHash("sha256")
    .update(Buffer.from(token ?? "", "latin1"))
    .digest();
  const same = timingSafeEqual(sent, digest);
  return token !== undefined && same;
}
