import {
  MAX_SCAN_FINDING_KEY_CHARS,
  MAX_SCAN_FINDING_TEXT_CHARS,
  MAX_SCAN_FINDINGS,
} from "./limits";
import type { ScanFinding, ScanFindings } from "./types";

/**
 * The `findings` field of a scan envelope -> what the page may show.
 *
 * The shared envelope schema passes this field through unchecked, so it arrives
 * as `unknown`. Nothing is copied over: each finding is rebuilt from the six
 * strings the contract names, and whatever else the envelope carried stays
 * behind. PURE; no `node:` import.
 *
 * Every refusal is `collected: false` with a sentence written HERE. The page
 * drops a whole result over one malformed entry, so a bad list has to become a
 * stated "could not read" on this side, and the CLI's own `failureReason` is
 * meant for the terminal of the machine it ran on.
 */

/** Completes "The scan reported: …" on the findings and report screens. */
const NOT_COLLECTED =
  "the architecture check did not finish with a findings list";
const UNREADABLE = "the findings list came back in a form this page cannot use";
const TOO_MANY = `there are more than ${MAX_SCAN_FINDINGS} findings`;

function notCollected(
  failureReason: string,
  failureCode?: "too-many",
): ScanFindings {
  return {
    collected: false,
    failureReason,
    ...(failureCode === undefined ? {} : { failureCode }),
    fresh: [],
    baselined: [],
    stale: [],
    expired: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Some linter messages name a file by its full path. The checkout is gone by
 * the time anybody reads them, so the path is given relative to the repository.
 */
function relativeTo(checkoutDirs: readonly string[], text: string): string {
  return checkoutDirs.reduce(
    (current, dir) => current.replaceAll(`${dir}/`, "").replaceAll(dir, "."),
    text,
  );
}

function clipText(text: string): string {
  return text.length > MAX_SCAN_FINDING_TEXT_CHARS
    ? `${text.slice(0, MAX_SCAN_FINDING_TEXT_CHARS)}…`
    : text;
}

/** One rebuilt finding, or `null` when it does not have the agreed shape. */
function readFinding(
  value: unknown,
  checkoutDirs: readonly string[],
  hide: (text: string) => string,
): ScanFinding | null {
  if (!isRecord(value)) return null;
  const { rule, file, specifier, message, reason, expires } = value;

  // Rule, file and specifier identify the finding in a baseline file, and an
  // expiry is a date. A shortened or rewritten one would be a different value
  // that looks valid, so these are taken whole or not at all.
  const isWhole = (text: unknown): text is string =>
    typeof text === "string" &&
    text.length <= MAX_SCAN_FINDING_KEY_CHARS &&
    !checkoutDirs.some((dir) => text.includes(dir)) &&
    hide(text) === text;

  if (!isWhole(rule) || !isWhole(file) || !isWhole(specifier)) return null;
  if (typeof message !== "string") return null;
  if (reason !== undefined && typeof reason !== "string") return null;
  if (expires !== undefined && !isWhole(expires)) return null;

  const shown = (text: string) =>
    clipText(hide(relativeTo(checkoutDirs, text)));
  return {
    rule,
    file,
    specifier,
    message: shown(message),
    ...(reason === undefined ? {} : { reason: shown(reason) }),
    ...(expires === undefined ? {} : { expires }),
  };
}

/**
 * @param raw           the envelope's `findings` field, unvalidated
 * @param checkoutDirs  absolute paths the checkout is known by
 * @param hide          writes the other folders of this server as "."
 * @returns `null` when the envelope carried no such field: "not reported",
 *          which is neither an empty list nor a failed one.
 */
export function forwardScanFindings(
  raw: unknown,
  checkoutDirs: readonly string[],
  hide: (text: string) => string = (text) => text,
): ScanFindings | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) return notCollected(UNREADABLE);
  if (raw.collected === false) return notCollected(NOT_COLLECTED);
  if (raw.collected !== true) return notCollected(UNREADABLE);

  const { fresh, baselined, stale, expired } = raw;
  if (
    !Array.isArray(fresh) ||
    !Array.isArray(baselined) ||
    !Array.isArray(stale) ||
    !Array.isArray(expired)
  ) {
    return notCollected(UNREADABLE);
  }

  // Counted before any entry is read. A shortened list would show a smaller
  // debt than the repository has, so over the limit there is no list at all.
  const count = fresh.length + baselined.length + stale.length + expired.length;
  if (count > MAX_SCAN_FINDINGS) return notCollected(TOO_MANY, "too-many");

  const readAll = (entries: readonly unknown[]): ScanFinding[] | null => {
    const read: ScanFinding[] = [];
    for (const entry of entries) {
      const finding = readFinding(entry, checkoutDirs, hide);
      if (finding === null) return null;
      read.push(finding);
    }
    return read;
  };
  const buckets = {
    fresh: readAll(fresh),
    baselined: readAll(baselined),
    stale: readAll(stale),
    expired: readAll(expired),
  };
  if (
    buckets.fresh === null ||
    buckets.baselined === null ||
    buckets.stale === null ||
    buckets.expired === null
  ) {
    return notCollected(UNREADABLE);
  }
  return {
    collected: true,
    fresh: buckets.fresh,
    baselined: buckets.baselined,
    stale: buckets.stale,
    expired: buckets.expired,
  };
}
