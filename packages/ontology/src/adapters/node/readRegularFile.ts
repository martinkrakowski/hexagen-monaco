// packages/ontology/src/adapters/node/readRegularFile.ts
//
// The one bounded file reader of the Node adapters. A path is opened with
// `O_NOFOLLOW` and `O_NONBLOCK` where the platform has them, checked through
// its descriptor, and read to the end of the file but never past `limit + 1`
// bytes. The descriptor is always closed. Failures are returned, never thrown;
// each caller words its own refusal. A caller that must not follow links on a
// platform without `O_NOFOLLOW` checks for that before calling.

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { Stats } from "node:fs";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { OntologyCodecError } from "../../core/OntologyAst.js";

/** Chunk size for bounded reads from a pinned descriptor. */
const READ_CHUNK_BYTES = 64 * 1024;

/** Why a file was not read. */
export type RegularFileFailure =
  | {
      readonly kind: "open" | "stat" | "read" | "close";
      readonly cause: unknown;
    }
  | { readonly kind: "not-regular" }
  /** The size at open time is over the limit. */
  | { readonly kind: "too-large"; readonly size: number }
  /** The file passed the limit while it was read. */
  | { readonly kind: "grew" }
  /** The caller's `inspect` refused the open file. */
  | { readonly kind: "rejected"; readonly error: OntologyCodecError };

export type RegularFileRead =
  | { readonly success: true; readonly bytes: Buffer }
  | { readonly success: false; readonly failure: RegularFileFailure };

function refused(failure: RegularFileFailure): RegularFileRead {
  return { success: false, failure };
}

// Without O_NONBLOCK, opening a FIFO with no writer waits for one; with it the
// open returns and the `isFile` check refuses the FIFO.
function openFlags(): number {
  return (
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  );
}

async function readHandle(
  handle: FileHandle,
  limit: number,
): Promise<RegularFileRead> {
  let st: Awaited<ReturnType<FileHandle["stat"]>>;
  try {
    st = await handle.stat();
  } catch (cause) {
    return refused({ kind: "stat", cause });
  }
  if (!st.isFile()) return refused({ kind: "not-regular" });
  if (st.size > limit) return refused({ kind: "too-large", size: st.size });
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, limit + 1 - total));
    let bytesRead: number;
    try {
      bytesRead = (await handle.read(chunk, 0, chunk.length, total)).bytesRead;
    } catch (cause) {
      return refused({ kind: "read", cause });
    }
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > limit) return refused({ kind: "grew" });
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return { success: true, bytes: Buffer.concat(chunks) };
}

/** Read the regular file at `path`, at most `limit` bytes long. */
export async function readRegularFile(
  path: string,
  limit: number,
): Promise<RegularFileRead> {
  let handle: FileHandle;
  try {
    handle = await open(path, openFlags());
  } catch (cause) {
    return refused({ kind: "open", cause });
  }
  const read = await readHandle(handle, limit);
  try {
    await handle.close();
  } catch (cause) {
    return refused({ kind: "close", cause });
  }
  return read;
}

/**
 * Runs on the open file after its type and size checks and before any byte is
 * read; a non-null result refuses the file.
 */
export type RegularFileInspection = (stat: Stats) => OntologyCodecError | null;

function readDescriptor(
  fd: number,
  limit: number,
  inspect: RegularFileInspection | undefined,
): RegularFileRead {
  let st: Stats;
  try {
    st = fstatSync(fd);
  } catch (cause) {
    return refused({ kind: "stat", cause });
  }
  if (!st.isFile()) return refused({ kind: "not-regular" });
  if (st.size > limit) return refused({ kind: "too-large", size: st.size });
  const error = inspect?.(st);
  if (error) return refused({ kind: "rejected", error });
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, limit + 1 - total));
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, chunk, 0, chunk.length, total);
    } catch (cause) {
      return refused({ kind: "read", cause });
    }
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > limit) return refused({ kind: "grew" });
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return { success: true, bytes: Buffer.concat(chunks) };
}

/** Synchronous `readRegularFile`, with an optional inspection before the read. */
export function readRegularFileSync(
  path: string,
  limit: number,
  inspect?: RegularFileInspection,
): RegularFileRead {
  let fd: number;
  try {
    fd = openSync(path, openFlags());
  } catch (cause) {
    return refused({ kind: "open", cause });
  }
  let read: RegularFileRead;
  try {
    read = readDescriptor(fd, limit, inspect);
  } finally {
    try {
      closeSync(fd);
    } catch (cause) {
      read = refused({ kind: "close", cause });
    }
  }
  return read;
}
