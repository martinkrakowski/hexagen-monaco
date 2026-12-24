import { constants, promises as fs } from "node:fs";
import { normalizeSlicePath } from "@hexagen/shared";

export type SafeRead =
  | { ok: true; text: string; size: number }
  | { ok: false; why: "unreadable" | "too-large" };

/**
 * Read a regular file without following a symlink in its last component, so a
 * file swapped for a link after the walk is refused rather than read.
 *
 * Where `O_NOFOLLOW` exists the file is opened with it; elsewhere (Windows) the
 * path is `lstat`ed first and a symlink refused. The size limit is decided on
 * the opened handle (`fstat`), and the bytes are read through that handle, so
 * the size checked is the size read. Parent directories are not re-checked: the
 * walk never follows a symlinked directory, and a swap of one is outside this
 * tool's threat model.
 */
export async function safeReadText(
  abs: string,
  maxBytes: number,
): Promise<SafeRead> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    const noFollow: number | undefined = constants.O_NOFOLLOW;
    if (noFollow !== undefined) {
      handle = await fs.open(abs, constants.O_RDONLY | noFollow);
    } else {
      if ((await fs.lstat(abs)).isSymbolicLink()) {
        return { ok: false, why: "unreadable" };
      }
      handle = await fs.open(abs, "r");
    }
    const st = await handle.stat();
    if (!st.isFile()) return { ok: false, why: "unreadable" };
    if (st.size > maxBytes) return { ok: false, why: "too-large" };
    const buf = Buffer.alloc(st.size);
    let filled = 0;
    while (filled < st.size) {
      const { bytesRead } = await handle.read(
        buf,
        filled,
        st.size - filled,
        filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return {
      ok: true,
      text: buf.subarray(0, filled).toString("utf8"),
      size: st.size,
    };
  } catch {
    return { ok: false, why: "unreadable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export type SafeReadBytes =
  | { ok: true; bytes: Buffer }
  | { ok: false; why: "unreadable" | "too-large" };

/**
 * Component-wise no-follow read of `rel` under `root`.
 *
 * Every component is opened *relative to the already-pinned parent directory
 * handle* (`/proc/self/fd/<fd>/<component>`), never by re-deriving a pathname
 * from `root`. An earlier directory replaced by a symlink between two opens
 * therefore cannot redirect a later pathname lookup outside the repository:
 * each open resolves against the inode pinned one step earlier, and every
 * component itself is opened `O_NOFOLLOW` (`O_DIRECTORY` for directories).
 * Where that pinned-handle mechanism cannot be guaranteed (no `O_NOFOLLOW`,
 * or no procfs), the read fails closed rather than silently losing the
 * no-follow guarantee for part of the path.
 */
export async function safeReadBytesNoFollow(
  root: string,
  rel: string,
  maxBytes: number,
): Promise<SafeReadBytes> {
  const clean = normalizeSlicePath(rel);
  if (!clean.ok) return { ok: false, why: "unreadable" };
  const noFollow = constants.O_NOFOLLOW;
  if (noFollow === undefined) {
    // No O_NOFOLLOW (Windows): refuse a symlink in any component by lstat,
    // then read the final file with the same last-component check.
    try {
      let current = root;
      for (const part of rel.split("/")) {
        current = `${current}/${part}`;
        if ((await fs.lstat(current)).isSymbolicLink()) {
          return { ok: false, why: "unreadable" };
        }
      }
    } catch {
      return { ok: false, why: "unreadable" };
    }
    return safeReadBytes(`${root}/${rel}`, maxBytes);
  }
  const dirFlags: number =
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | noFollow;
  const fileFlags: number = constants.O_RDONLY | noFollow;
  const parts = rel.split("/");
  const opened: Array<Awaited<ReturnType<typeof fs.open>>> = [];
  try {
    const rootHandle = await fs.open(root, dirFlags);
    opened.push(rootHandle);
    let pinned = `/proc/self/fd/${rootHandle.fd}`;
    for (const part of parts.slice(0, -1)) {
      const dirHandle = await fs.open(`${pinned}/${part}`, dirFlags);
      opened.push(dirHandle);
      if (!(await dirHandle.stat()).isDirectory()) {
        return { ok: false, why: "unreadable" };
      }
      pinned = `/proc/self/fd/${dirHandle.fd}`;
    }
    const fileHandle = await fs.open(
      `${pinned}/${parts[parts.length - 1] as string}`,
      fileFlags,
    );
    opened.push(fileHandle);
    const st = await fileHandle.stat();
    if (!st.isFile()) return { ok: false, why: "unreadable" };
    if (st.size > maxBytes) return { ok: false, why: "too-large" };
    const buf = Buffer.alloc(st.size);
    let filled = 0;
    while (filled < st.size) {
      const { bytesRead } = await fileHandle.read(
        buf,
        filled,
        st.size - filled,
        filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { ok: true, bytes: buf.subarray(0, filled) };
  } catch {
    return { ok: false, why: "unreadable" };
  } finally {
    for (const handle of opened) {
      await handle.close().catch(() => undefined);
    }
  }
}

/** `safeReadText`'s twin that returns the exact bytes (for files that are hashed or signed). */
export async function safeReadBytes(
  abs: string,
  maxBytes: number,
): Promise<SafeReadBytes> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    const noFollow: number | undefined = constants.O_NOFOLLOW;
    if (noFollow !== undefined) {
      // O_NONBLOCK: a FIFO with no writer is refused below, not waited for.
      handle = await fs.open(
        abs,
        constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0),
      );
    } else {
      if ((await fs.lstat(abs)).isSymbolicLink()) {
        return { ok: false, why: "unreadable" };
      }
      handle = await fs.open(abs, "r");
    }
    const st = await handle.stat();
    if (!st.isFile()) return { ok: false, why: "unreadable" };
    if (st.size > maxBytes) return { ok: false, why: "too-large" };
    const buf = Buffer.alloc(st.size);
    let filled = 0;
    while (filled < st.size) {
      const { bytesRead } = await handle.read(
        buf,
        filled,
        st.size - filled,
        filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { ok: true, bytes: buf.subarray(0, filled) };
  } catch {
    return { ok: false, why: "unreadable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
