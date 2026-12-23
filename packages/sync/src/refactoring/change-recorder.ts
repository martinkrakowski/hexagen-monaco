import fs from "node:fs/promises";
import { SyncJournal } from "../journal.js";

/** The file's text, or `null` when there is no file. */
async function readText(filePath: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(filePath);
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
 * Remembers what each file held before a rename could write it. Call
 * `capture` before the first mutation of a path; later calls keep the first
 * image.
 */
export class ChangeRecorder {
  private readonly before = new Map<string, string | null>();

  async capture(filePath: string): Promise<void> {
    if (this.before.has(filePath)) return;
    this.before.set(filePath, await readText(filePath));
  }

  /** The captured files that now differ, with a journal that restores them. */
  async changes(): Promise<{ journal: SyncJournal; files: FileChange[] }> {
    const journal = new SyncJournal();
    const files: FileChange[] = [];
    for (const [filePath, before] of this.before) {
      const after = await readText(filePath);
      if (after === before) continue;
      if (before !== null && after === null) {
        journal.recordDelete(filePath, before);
      } else {
        journal.recordWrite(filePath, before);
      }
      files.push({ path: filePath, before });
    }
    return { journal, files };
  }
}

export interface FileChange {
  /** Absolute path. */
  path: string;
  /** Content before the rename; `null` when the rename created the file. */
  before: string | null;
}
