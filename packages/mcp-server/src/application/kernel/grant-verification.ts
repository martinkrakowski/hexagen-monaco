import type { GrantSignaturePort } from "../ports/out/grant-signature.port.js";
import type { Grant, GrantDenialCode } from "./grant.js";

export type SignatureCheck =
  | { readonly allowed: true; readonly grant: Grant }
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly code: GrantDenialCode;
    };

/**
 * The provenance check: a grant must be present and carry a signature that
 * verifies against the trusted issuer; a self-asserted grant is never
 * trusted. On success it returns the narrowed grant. Window and revocation
 * are `checkGrantWindow` in `./grant.ts`. This runs before any scope check
 * (`checkMutationAgainstGrant`, `checkWriteAgainstGrant`), which are
 * scope-only and trust nothing on their own.
 */
export async function checkGrantSignature(
  grant: Grant | undefined,
  signaturePort: GrantSignaturePort,
): Promise<SignatureCheck> {
  if (!grant) {
    return {
      allowed: false,
      code: "grant_denied",
      reason: "No Grant supplied; refusing to accept",
    };
  }

  const signatureResult = await signaturePort.verify(grant);
  if (!signatureResult.success) {
    return {
      allowed: false,
      code: "grant_denied",
      reason: `Grant '${grant.id}' signature could not be verified: ${signatureResult.error.message}`,
    };
  }
  if (!signatureResult.value) {
    return {
      allowed: false,
      code: "grant_denied",
      reason: `Grant '${grant.id}' has no valid signature from a trusted issuer; refusing to trust a self-asserted grant`,
    };
  }
  return { allowed: true, grant };
}

/**
 * The fixed words a `grant_missing` record carries. Nothing the caller sent is
 * part of them.
 */
export type UnverifiedGrantReason =
  | "no grant"
  | "grant has no id"
  | "signature not verified";

export type ProvenanceCheck =
  | { readonly allowed: true; readonly grant: Grant }
  | {
      readonly allowed: false;
      /** For the trace. */
      readonly record: UnverifiedGrantReason;
      /** For the caller. */
      readonly reason: string;
      readonly code: GrantDenialCode;
    };

/**
 * A grant is named in the trace only once this allows it: it has an id and its
 * signature verifies.
 */
export async function checkGrantProvenance(
  grant: Grant | undefined,
  signaturePort: GrantSignaturePort,
): Promise<ProvenanceCheck> {
  if (!grant) {
    return {
      allowed: false,
      record: "no grant",
      code: "grant_denied",
      reason: "No Grant supplied",
    };
  }
  const id: unknown = grant.id;
  if (typeof id !== "string" || id.length === 0) {
    return {
      allowed: false,
      record: "grant has no id",
      code: "grant_denied",
      reason: "Grant has no id",
    };
  }
  const signature = await checkGrantSignature(grant, signaturePort);
  return signature.allowed
    ? signature
    : { ...signature, record: "signature not verified" };
}

/** Added to a reply when the refusal left no record. */
export const UNRECORDED_REFUSAL_NOTE =
  "not recorded in the trace: a repository with a manifest keeps no record of a call without a verified grant";
