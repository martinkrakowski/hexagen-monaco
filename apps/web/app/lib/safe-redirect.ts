// Placeholder origin: resolving against it shows whether a value stays on the
// site it is used from, on the server as well as in the browser.
const BASE = "http://same-site.invalid";

/**
 * Returns `raw` when it is a relative path on the current site (starting with a
 * single "/"), otherwise null. Use it for every navigation target that comes
 * from a query parameter.
 */
export function safeRelativePath(raw: string | null): string | null {
  // Only values that URL parsing leaves as written are accepted.
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return null;
  if (raw.includes("\\") || /\p{Cc}/u.test(raw)) return null;
  const url = new URL(raw, BASE);
  // The resolved path must also start with a single slash.
  if (url.origin !== BASE || url.pathname.startsWith("//")) return null;
  return raw;
}
