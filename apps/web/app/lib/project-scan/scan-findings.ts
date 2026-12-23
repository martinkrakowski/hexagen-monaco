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

/** Shown in place of a linter text that names a place outside the checkout. */
const OUTSIDE_TEXT =
  "The linter's text for this finding names a place outside the repository, so it is not shown here.";

const OUTSIDE_REASON =
  "The reason recorded for this finding names a place outside the repository, so it is not shown here.";

/** Completes "The scan reported: …" on the findings and report screens. */
const NOT_COLLECTED =
  "the architecture check did not finish with a findings list";
const UNREADABLE = "the findings list came back in a form this page cannot use";
const OUTSIDE = "a finding names a file outside the repository";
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

function isAbsolutePath(text: string): boolean {
  return /^(?:[A-Za-z]:)?[\\/]+[^\\/)\]}]/.test(text);
}

/** `..`, also with a bracket of the sentence around it. */
const PARENT_FOLDER = /^[([{]*\.\.[)\]}]*$/;

/**
 * How many folders below the root `relative` ends, read from `depth` folders
 * below it; -1 once it goes above the root.
 */
function depthAfter(depth: number, relative: string): number {
  for (const part of relative.split(/[\\/]+/)) {
    if (part === "" || part === ".") continue;
    depth += PARENT_FOLDER.test(part) ? -1 : 1;
    if (depth < 0) return -1;
  }
  return depth;
}

/** The linter reports files relative to the repository. */
function isOutside(file: string): boolean {
  return /^(?:[A-Za-z]:)?[\\/]/.test(file) || depthAfter(0, file) < 0;
}

/**
 * Whether a linter text names a place outside the checkout. The linter quotes an
 * import as it stands in the code, so a quoted `../` starts at the finding's own
 * file. A file name is not quoted and starts at the root of the repository. The
 * finding's own `specifier` is sent beside the text, so it is no news here.
 */
function namesOutside(
  text: string,
  { file, specifier }: Pick<ScanFinding, "file" | "specifier">,
): boolean {
  // Once for the whole text: a file name can be long, and so can the text.
  const depth = depthAfter(0, file.split(/[\\/]/).slice(0, -1).join("/"));
  // Neither an address on the web nor "'/server' subpaths" is a place on a disk.
  const words = text
    .replace(/\bhttps?:\/\/\S+|'\/[\w-]+'(?= subpaths\b)/g, "")
    // Brackets belong to folder names such as `[id]` and `(shop)`, except
    // the one that opens a full path.
    .replace(/[([{](?=(?:[A-Za-z]:)?[\\/])/g, " ")
    .matchAll(/(['"`]?)([^\s'"`<>,;:=]+)/g);
  for (const [, quote, word] of words) {
    if (word === specifier) continue;
    if (isAbsolutePath(word)) return true;
    if (depthAfter(quote === "" ? 0 : depth, word) < 0) return true;
  }
  return false;
}

/**
 * Findings of all buckets, each counted once: an entry whose date has passed is
 * in `expired`, and the violation it used to cover is in `fresh` as well.
 */
export function countScanFindings(
  buckets: Pick<ScanFindings, "fresh" | "baselined" | "stale" | "expired">,
): number {
  const key = ({ rule, file, specifier }: ScanFinding) =>
    JSON.stringify([rule, file, specifier]);
  const fresh = new Set(buckets.fresh.map(key));
  return (
    buckets.fresh.length +
    buckets.baselined.length +
    buckets.stale.length +
    buckets.expired.filter((entry) => !fresh.has(key(entry))).length
  );
}

function clipText(text: string): string {
  return text.length > MAX_SCAN_FINDING_TEXT_CHARS
    ? `${text.slice(0, MAX_SCAN_FINDING_TEXT_CHARS)}…`
    : text;
}

/** One rebuilt finding, or why the whole list cannot be sent. */
function readFinding(
  value: unknown,
  checkoutDirs: readonly string[],
  hide: (text: string) => string,
): ScanFinding | typeof UNREADABLE | typeof OUTSIDE {
  if (!isRecord(value)) return UNREADABLE;
  const { rule, file, specifier, message, reason, expires } = value;

  // Rule, file and specifier identify the finding in a baseline file, and an
  // expiry is a date. A shortened or rewritten one would be a different value
  // that looks valid, so these are taken whole or not at all.
  const isWhole = (text: unknown): text is string =>
    typeof text === "string" &&
    text.length <= MAX_SCAN_FINDING_KEY_CHARS &&
    !checkoutDirs.some((dir) => text.includes(dir)) &&
    hide(text) === text;

  if (!isWhole(rule) || !isWhole(file) || !isWhole(specifier)) {
    return UNREADABLE;
  }
  if (typeof message !== "string") return UNREADABLE;
  if (reason !== undefined && typeof reason !== "string") return UNREADABLE;
  if (expires !== undefined && !isWhole(expires)) return UNREADABLE;
  if (isOutside(file)) return OUTSIDE;

  const shown = (text: string, replacement: string) => {
    const relative = hide(relativeTo(checkoutDirs, text));
    return namesOutside(relative, { file, specifier })
      ? replacement
      : clipText(relative);
  };
  return {
    rule,
    file,
    specifier,
    message: shown(message, OUTSIDE_TEXT),
    ...(reason === undefined ? {} : { reason: shown(reason, OUTSIDE_REASON) }),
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

  // A shortened list would show a smaller debt than the repository has, so over
  // the limit there is no list at all. What is certain without reading an entry
  // comes first; only `expired` can repeat a finding of another bucket.
  const tooMany = () => notCollected(TOO_MANY, "too-many");
  const certain = fresh.length + baselined.length + stale.length;
  if (Math.max(certain, expired.length) > MAX_SCAN_FINDINGS) return tooMany();

  const buckets: Record<
    "fresh" | "baselined" | "stale" | "expired",
    ScanFinding[]
  > = { fresh: [], baselined: [], stale: [], expired: [] };
  for (const [entries, read] of [
    [fresh, buckets.fresh],
    [baselined, buckets.baselined],
    [stale, buckets.stale],
    [expired, buckets.expired],
  ]) {
    for (const entry of entries) {
      const finding = readFinding(entry, checkoutDirs, hide);
      if (typeof finding === "string") return notCollected(finding);
      read.push(finding);
    }
  }
  if (countScanFindings(buckets) > MAX_SCAN_FINDINGS) return tooMany();
  return { collected: true, ...buckets };
}
