/**
 * The answer of a browser-copy load made while nobody could be confirmed as
 * signed in. The caller must not edit in its place, and should load again.
 */
export const UNCONFIRMED_OWNER_MESSAGE = "the sign-in could not be confirmed";

export const UNCONFIRMED_RETRY_MS = 5_000;

export function isUnconfirmedOwner(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return (
    typeof message === "string" && message.includes(UNCONFIRMED_OWNER_MESSAGE)
  );
}
