/**
 * How the linter reads the files of the project it checks: regular files only,
 * up to a size limit, and with `--contained` only files inside the project.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Project, type FileSystemHost } from "ts-morph";
import { isInside } from "./module-file-scope.js";

/** Far above any source or rule file. */
export const MAX_PROJECT_FILE_BYTES = 32 * 1024 * 1024;

export interface ProjectFiles {
  /** A regular file that may be read. */
  isFile(filePath: string): boolean;
  /** Throws `ENOENT` for a missing file, and another error for one that is refused. */
  readText(filePath: string): string;
}

/** Reads through one handle and never more than one byte past the limit. */
export function readRegularFile(
  filePath: string,
  maxBytes: number = MAX_PROJECT_FILE_BYTES,
): string {
  // Before opening: opening a pipe would wait for a writer.
  const info = fs.statSync(filePath);
  if (!info.isFile()) throw new Error(`not a regular file: ${filePath}`);
  const handle = fs.openSync(filePath, "r");
  try {
    let buffer = Buffer.allocUnsafe(Math.min(info.size, maxBytes) + 1);
    let length = 0;
    for (;;) {
      const read = fs.readSync(
        handle,
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (read === 0) return buffer.toString("utf8", 0, length);
      length += read;
      if (length > maxBytes) {
        throw new Error(`larger than ${maxBytes} bytes: ${filePath}`);
      }
      if (length === buffer.length) {
        const larger = Buffer.allocUnsafe(Math.min(length * 2, maxBytes + 1));
        buffer.copy(larger, 0, 0, length);
        buffer = larger;
      }
    }
  } finally {
    fs.closeSync(handle);
  }
}

/** Whether a path is inside `rootDir`, as written and with links resolved. */
function containment(rootDir: string): (target: string) => boolean {
  const root = path.resolve(rootDir);
  const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
  return (target) => {
    const full = path.resolve(target);
    if (!isInside(root, full) && !isInside(realRoot, full)) return false;
    try {
      return isInside(realRoot, fs.realpathSync(full));
    } catch {
      // Nothing there to read; the caller finds out by itself.
      return true;
    }
  };
}

export function createProjectFiles(
  rootDir: string,
  contained: boolean,
): ProjectFiles {
  const allowed = contained ? containment(rootDir) : () => true;
  return {
    isFile(filePath) {
      try {
        return allowed(filePath) && fs.statSync(filePath).isFile();
      } catch {
        return false;
      }
    },
    readText(filePath) {
      if (!allowed(filePath)) {
        throw new Error(`outside the project: ${filePath}`);
      }
      return readRegularFile(filePath);
    },
  };
}

/**
 * The file system the compiler sees. A `tsconfig` names files and folders with
 * `extends`, `include`, `files` and `paths`, and sources name more; with
 * `contained`, everything outside the project looks as if it does not exist.
 */
export function createCompilerFileSystem(
  rootDir: string,
  contained: boolean,
): FileSystemHost {
  const real = new Project({ skipLoadingLibFiles: true }).getFileSystem();
  const allowed = contained ? containment(rootDir) : () => true;

  const readFileSync = (filePath: string): string => {
    // The compiler goes on only after ts-morph's own "not found" error, which
    // it does not export. A name that cannot exist makes `real` throw it.
    if (!allowed(filePath) || !real.fileExistsSync(filePath)) {
      return real.readFileSync(path.join(rootDir, randomUUID()));
    }
    return readRegularFile(filePath);
  };
  const fileExistsSync = (filePath: string) =>
    allowed(filePath) && real.fileExistsSync(filePath);
  const directoryExistsSync = (dirPath: string) =>
    allowed(dirPath) && real.directoryExistsSync(dirPath);

  const overrides: Partial<FileSystemHost> = {
    readFileSync,
    readFile: async (filePath) => readFileSync(filePath),
    fileExistsSync,
    fileExists: async (filePath) => fileExistsSync(filePath),
    directoryExistsSync,
    directoryExists: async (dirPath) => directoryExistsSync(dirPath),
    readDirSync: (dirPath) =>
      allowed(dirPath) ? real.readDirSync(dirPath) : [],
  };
  return new Proxy(real, {
    get(target, key) {
      const own = overrides[key as keyof FileSystemHost];
      if (own) return own;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
