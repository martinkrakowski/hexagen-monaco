import { readFileSync, statSync } from "node:fs";
import { SyncJournal } from "../journal.js";

/** The file's text, or `null` when there is no file. */
export function readText(filePath: string): string | null {
  let bytes: Buffer;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const text = bytes.toString("utf8");
  // The journal holds text, so a file that does not round-trip cannot be
  // restored byte for byte and must not be rewritten.
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new Error(`${filePath} is not UTF-8 text; refusing to rewrite it`);
  }
  return text;
}

/**
 * Remembers what each file held before a rename wrote it. Call `capture`
 * before every write of a path; later calls keep the first image. It is
 * synchronous so that it can run inside a synchronous write.
 */
export class ChangeRecorder {
  private readonly before = new Map<
    string,
    { text: string | null; mode: number | null }
  >();

  capture(filePath: string): void {
    if (this.before.has(filePath)) return;
    const text = readText(filePath);
    const mode = text === null ? null : statSync(filePath).mode & 0o7777;
    this.before.set(filePath, { text, mode });
  }

  /** The captured files that now differ, with a journal that restores them. */
  changes(): { journal: SyncJournal; files: FileChange[] } {
    const journal = new SyncJournal();
    const files: FileChange[] = [];
    for (const [filePath, { text: before, mode }] of this.before) {
      const after = readText(filePath);
      if (after === before) continue;
      if (before !== null && after === null) {
        journal.recordDelete(filePath, before);
      } else {
        journal.recordWrite(filePath, before);
      }
      files.push({ path: filePath, before, after, mode });
    }
    return { journal, files };
  }
}

export interface FileChange {
  /** Absolute path. */
  path: string;
  /** Content before the rename; `null` when the rename created the file. */
  before: string | null;
  /** Content the rename left; `null` when it removed the file. */
  after: string | null;
  /** Permission bits before the rename; `null` when there was no file. */
  mode: number | null;
}
