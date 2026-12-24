/**
 * Client-safe scan limits (no `node:` imports). Shared by the name step UI,
 * the scan page, the route, the unpacker, and the CLI adapter.
 */

/** Compressed upload cap. Enforced on Content-Length and again on the zip part. */
export const MAX_SCAN_ZIP_BYTES = 32 * 1024 * 1024;

/**
 * Multipart wrapping around the zip (boundaries, `name` field, part headers).
 * Content-Length is checked against this *before* `formData()` buffers the body.
 */
export const MAX_SCAN_REQUEST_BYTES = MAX_SCAN_ZIP_BYTES + 256 * 1024;

export const MAX_PROJECT_NAME_CHARS = 100;

/** Route `maxDuration` is 60s. Exec must finish with headroom for unpack + JSON. */
export const SCAN_TIMEOUT_MS = 45_000;
/** Cap on the CLI's captured stdio. */
export const MAX_SCAN_STDIO_BYTES = 16 * 1024 * 1024;

export const MAX_SCAN_ZIP_ENTRIES = 20_000;
/**
 * Records in the zip's own listing, with the ones that are left out later
 * (`node_modules`, `.git`). Checked before the listing is parsed.
 */
export const MAX_SCAN_ZIP_RECORDS = 60_000;
/** Folders the entries stand for, with parents that have no entry of their own. */
export const MAX_SCAN_ZIP_FOLDERS = 20_000;
/** Folder levels of one entry, and the length of its name. */
export const MAX_SCAN_ZIP_DEPTH = 64;
export const MAX_SCAN_ZIP_NAME_CHARS = 1_024;
/** Time for writing the entries to disk. */
export const MAX_SCAN_UNPACK_MS = 30_000;
export const MAX_SCAN_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_SCAN_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

export const MAX_SCAN_LAYOUT_EXCERPT_CHARS = 8_000;
export const MAX_SCAN_REPORT_CHARS = 32_000;
export const MAX_SCAN_ERROR_CHARS = 8_000;

/**
 * Findings a browser is asked to review, all four buckets together, each
 * finding once. Every one is a row with its own fields; past this the CLI is
 * the better tool.
 */
export const MAX_SCAN_FINDINGS = 500;
/**
 * The linter's own limit for a field of a baseline entry, so nothing it accepts
 * is too long here. Rule, file, specifier and expiry: over this the list is
 * refused, not cut.
 */
export const MAX_SCAN_FINDING_KEY_CHARS = 2_048;
/** Message and reason: display text, cut with an ellipsis. */
export const MAX_SCAN_FINDING_TEXT_CHARS = 2_048;

/** Tier-A unpack limits for small, trusted uploads (distinct from 256 MiB scan profile) */
export const TIER_A_MAX_ZIP_ENTRIES = 8;
export const TIER_A_MAX_ZIP_RECORDS = 1_000;
export const TIER_A_MAX_ZIP_FOLDERS = 64;
export const TIER_A_MAX_ENTRY_UNCOMPRESSED_BYTES = 1024 * 1024; // 1 MiB
export const TIER_A_MAX_UNCOMPRESSED_BYTES = 4 * 1024 * 1024; // 4 MiB
