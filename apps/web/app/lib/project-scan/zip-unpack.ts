import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import {
  MAX_SCAN_ENTRY_UNCOMPRESSED_BYTES,
  MAX_SCAN_UNCOMPRESSED_BYTES,
  MAX_SCAN_UNPACK_MS,
  MAX_SCAN_ZIP_DEPTH,
  MAX_SCAN_ZIP_ENTRIES,
  MAX_SCAN_ZIP_FOLDERS,
  MAX_SCAN_ZIP_NAME_CHARS,
  MAX_SCAN_ZIP_RECORDS,
  TIER_A_MAX_ENTRY_UNCOMPRESSED_BYTES,
  TIER_A_MAX_UNCOMPRESSED_BYTES,
  TIER_A_MAX_ZIP_ENTRIES,
  TIER_A_MAX_ZIP_FOLDERS,
  TIER_A_MAX_ZIP_RECORDS,
} from "./limits";
import { isUnsafeEntryName } from "./zip-entry-name";

/**
 * Zip-slip: an archive entry whose resolved path would escape `destRoot`.
 * The HTTP mapper turns this into 400 — never unpack, never spawn.
 */
export class ZipSlipError extends Error {
  readonly entryName: string;

  constructor(entryName: string) {
    super("Zip contains an unsafe path and was rejected");
    this.name = "ZipSlipError";
    this.entryName = entryName;
  }
}

export class EmptyZipError extends Error {
  constructor() {
    super("The zip is empty — nothing to scan.");
    this.name = "EmptyZipError";
  }
}

export class InvalidZipError extends Error {
  constructor(cause?: unknown) {
    super("Could not read the uploaded file as a zip archive.");
    this.name = "InvalidZipError";
    if (cause instanceof Error) this.cause = cause;
  }
}

/** A folder layout the scanner does not accept. Mapped like any unreadable zip. */
export class UnsupportedZipLayoutError extends InvalidZipError {
  constructor() {
    super();
    this.name = "UnsupportedZipLayoutError";
    this.message =
      "The zip has a folder layout that cannot be scanned and was rejected";
  }
}

export type ZipUnpackLimitKind =
  | "records"
  | "entries"
  | "name"
  | "depth"
  | "folders"
  | "time"
  | "entry-bytes"
  | "uncompressed-bytes";

/** Archive exceeded an extraction budget (entries, folders, names, bytes or time). */
export class ZipResourceLimitError extends Error {
  readonly limit: ZipUnpackLimitKind;
  /**
   * Bytes actually read before the abort, for the `entry-bytes` case.
   *
   * Exists so the streaming guarantee is *assertable* rather than assumed. The
   * whole point of the fix this accompanies is that an oversized entry is
   * rejected mid-inflation instead of after being fully buffered — but a test
   * can only prove that if it can see how much was read. Asserting merely that
   * the call throws does not distinguish streaming from buffering: the previous
   * post-inflation implementation threw the identical error.
   */
  readonly bytesRead?: number;

  constructor(limit: ZipUnpackLimitKind, message: string, bytesRead?: number) {
    super(message);
    this.name = "ZipResourceLimitError";
    this.limit = limit;
    this.bytesRead = bytesRead;
  }
}

export class DuplicateZipEntryError extends Error {
  readonly entryName: string;

  constructor(entryName: string) {
    super("Zip contains duplicate entry names and was rejected");
    this.name = "DuplicateZipEntryError";
    this.entryName = entryName;
  }
}

export interface ZipUnpackLimits {
  /** Records in the zip's listing, including those that are left out. */
  readonly maxRecords: number;
  readonly maxEntries: number;
  readonly maxFolders: number;
  readonly maxDepth: number;
  readonly maxNameChars: number;
  readonly maxDurationMs: number;
  readonly maxEntryBytes: number;
  readonly maxUncompressedBytes: number;
}

export const DEFAULT_ZIP_UNPACK_LIMITS: ZipUnpackLimits = {
  maxRecords: MAX_SCAN_ZIP_RECORDS,
  maxEntries: MAX_SCAN_ZIP_ENTRIES,
  maxFolders: MAX_SCAN_ZIP_FOLDERS,
  maxDepth: MAX_SCAN_ZIP_DEPTH,
  maxNameChars: MAX_SCAN_ZIP_NAME_CHARS,
  maxDurationMs: MAX_SCAN_UNPACK_MS,
  maxEntryBytes: MAX_SCAN_ENTRY_UNCOMPRESSED_BYTES,
  maxUncompressedBytes: MAX_SCAN_UNCOMPRESSED_BYTES,
};

export const TIER_A_ZIP_UNPACK_LIMITS: ZipUnpackLimits = {
  maxRecords: TIER_A_MAX_ZIP_RECORDS,
  maxEntries: TIER_A_MAX_ZIP_ENTRIES,
  maxFolders: TIER_A_MAX_ZIP_FOLDERS,
  maxDepth: MAX_SCAN_ZIP_DEPTH,
  maxNameChars: MAX_SCAN_ZIP_NAME_CHARS,
  maxDurationMs: MAX_SCAN_UNPACK_MS,
  maxEntryBytes: TIER_A_MAX_ENTRY_UNCOMPRESSED_BYTES,
  maxUncompressedBytes: TIER_A_MAX_UNCOMPRESSED_BYTES,
};

/**
 * True when `entryName` would write outside `destRoot` (zip-slip).
 *
 * Rejects: `..` segments, absolute POSIX/Windows/UNC paths, NUL bytes (the
 * shared browser-safe check), and any resolve() that escapes the destination
 * even after normalization.
 */
export function isUnsafeZipEntry(destRoot: string, entryName: string): boolean {
  if (isUnsafeEntryName(entryName) || path.isAbsolute(entryName)) return true;
  const posix = entryName.replace(/\\/g, "/");
  const resolvedRoot = path.resolve(destRoot);
  const resolvedDest = path.resolve(destRoot, posix);
  const prefix = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : `${resolvedRoot}${path.sep}`;
  return resolvedDest !== resolvedRoot && !resolvedDest.startsWith(prefix);
}

export function assertSafeZipEntry(destRoot: string, entryName: string): void {
  if (isUnsafeZipEntry(destRoot, entryName)) {
    throw new ZipSlipError(entryName);
  }
}

/**
 * Folders that belong to the machine a project came from, not to its source.
 * They are left out at any depth, whatever their case.
 */
const LEFT_OUT = new Set(["node_modules", ".git"]);

function shouldSkipEntry(name: string): boolean {
  const posix = name.replace(/\\/g, "/");
  return (
    posix.split("/").some((part) => LEFT_OUT.has(part.toLowerCase())) ||
    posix.startsWith("__MACOSX/") ||
    posix.endsWith("/.DS_Store") ||
    posix === ".DS_Store"
  );
}

/** Every record of a zip's listing starts with these bytes. */
const LISTING_RECORD = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

/**
 * Refuse a listing with too many records before it is parsed. Counts the
 * records themselves; the total a zip declares does not have to be true.
 */
function assertRecordCount(buffer: Buffer, max: number): void {
  let found = 0;
  let at = buffer.indexOf(LISTING_RECORD);
  while (at !== -1) {
    found += 1;
    if (found > max) {
      throw new ZipResourceLimitError(
        "records",
        `Zip lists too many files (exceeds ${max}) and was rejected`,
      );
    }
    at = buffer.indexOf(LISTING_RECORD, at + LISTING_RECORD.length);
  }
}

/** Check name length, depth and folder count from the names alone. */
function assertFolderBudget(
  entries: ReadonlyArray<{ readonly name: string; readonly dir: boolean }>,
  limits: ZipUnpackLimits,
): void {
  const folders = new Set<string>();
  for (const entry of entries) {
    if (entry.name.length > limits.maxNameChars) {
      throw new ZipResourceLimitError(
        "name",
        `A zip entry name is longer than ${limits.maxNameChars} characters and was rejected`,
      );
    }
    const full = path.posix.resolve("/", entry.name.replace(/\\/g, "/"));
    let folder = entry.dir ? full : path.posix.dirname(full);
    if (folder.split("/").length - 1 > limits.maxDepth) {
      throw new ZipResourceLimitError(
        "depth",
        `Zip has folders more than ${limits.maxDepth} levels deep and was rejected`,
      );
    }
    // A folder already seen has all its parents in the set.
    while (folder !== "/" && !folders.has(folder)) {
      folders.add(folder);
      if (folders.size > limits.maxFolders) {
        throw new ZipResourceLimitError(
          "folders",
          `Zip has too many folders (exceeds ${limits.maxFolders}) and was rejected`,
        );
      }
      folder = path.posix.dirname(folder);
    }
  }
}

/** True when the archive has a folder layout the scanner does not accept. */
function hasBareRepositoryLayout(
  entries: ReadonlyArray<{ readonly name: string; readonly dir: boolean }>,
): boolean {
  const files = new Set<string>();
  const folders = new Set<string>();
  for (const entry of entries) {
    const full = path.posix
      .resolve("/", entry.name.replace(/\\/g, "/"))
      .toLowerCase();
    (entry.dir ? folders : files).add(full);
    for (let up = path.posix.dirname(full); up !== "/"; ) {
      folders.add(up);
      up = path.posix.dirname(up);
    }
  }
  return [...files].some((file) => {
    if (path.posix.basename(file) !== "head") return false;
    const beside = (name: string) =>
      path.posix.join(path.posix.dirname(file), name);
    return (
      files.has(beside("commondir")) ||
      (folders.has(beside("objects")) && folders.has(beside("refs")))
    );
  });
}

/**
 * Unpack `buffer` into `destRoot`. Validates every entry BEFORE writing so a
 * zip-slip name never leaves a partial tree on disk. Caps the listing, the
 * entries, the folders they stand for, the observed uncompressed bytes and the
 * time, so a small compressed archive cannot expand without bound.
 */
export async function unpackZipToDir(
  buffer: Buffer,
  destRoot: string,
  limits: ZipUnpackLimits = DEFAULT_ZIP_UNPACK_LIMITS,
): Promise<{ filesWritten: number }> {
  assertRecordCount(buffer, limits.maxRecords);
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch (cause) {
    throw new InvalidZipError(cause);
  }

  const entries = Object.values(zip.files).filter(
    (entry) => !shouldSkipEntry(entry.name),
  );
  if (entries.length > limits.maxEntries) {
    throw new ZipResourceLimitError(
      "entries",
      `Zip has too many entries (exceeds ${limits.maxEntries}) and was rejected`,
    );
  }
  assertFolderBudget(entries, limits);
  for (const entry of entries) {
    assertSafeZipEntry(destRoot, entry.name);
  }

  const seenNormalizedPaths = new Set<string>();
  for (const entry of entries) {
    const normalized = entry.name.replace(/\\/g, "/");
    const resolved = path.resolve("/", normalized).slice(1);
    if (seenNormalizedPaths.has(resolved)) {
      throw new DuplicateZipEntryError(resolved);
    }
    seenNormalizedPaths.add(resolved);
  }

  if (hasBareRepositoryLayout(entries)) {
    throw new UnsupportedZipLayoutError();
  }

  let filesWritten = 0;
  let uncompressedBytes = 0;
  const startedAt = performance.now();
  const assertInTime = () => {
    if (performance.now() - startedAt > limits.maxDurationMs) {
      throw new ZipResourceLimitError(
        "time",
        "Zip took too long to unpack and was rejected",
      );
    }
  };
  for (const entry of entries) {
    assertInTime();
    const dest = path.join(destRoot, entry.name.replace(/\\/g, "/"));
    if (entry.dir) {
      await mkdir(dest, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(dest), { recursive: true });
    const stream = entry.nodeStream() as Readable;
    let entryBytes = 0;
    const chunks: Buffer[] = [];
    try {
      await pipeline(stream, async (source) => {
        for await (const chunk of source) {
          // Normalize once. Converting separately for the length check and
          // again for storage doubles the copy on every non-Buffer chunk, on
          // a path that by definition processes attacker-supplied input.
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          entryBytes += buf.length;
          if (entryBytes > limits.maxEntryBytes) {
            throw new ZipResourceLimitError(
              "entry-bytes",
              `A zip entry exceeds ${limits.maxEntryBytes.toLocaleString()} uncompressed bytes and was rejected`,
              entryBytes,
            );
          }
          chunks.push(buf);
          assertInTime();
        }
      });
    } catch (err) {
      if (err instanceof ZipResourceLimitError) throw err;
      throw new InvalidZipError(err);
    }
    const data = Buffer.concat(chunks);
    uncompressedBytes += data.byteLength;
    if (uncompressedBytes > limits.maxUncompressedBytes) {
      throw new ZipResourceLimitError(
        "uncompressed-bytes",
        `Uncompressed zip contents exceed ${limits.maxUncompressedBytes.toLocaleString()} bytes and were rejected`,
      );
    }
    await writeFile(dest, data);
    filesWritten += 1;
  }

  if (filesWritten === 0) {
    throw new EmptyZipError();
  }
  return { filesWritten };
}
