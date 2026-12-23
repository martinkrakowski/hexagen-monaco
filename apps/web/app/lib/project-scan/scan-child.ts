import { readdir, rm } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";

/**
 * How the web app starts `hexagen scan`. Both scan routes use this, so they
 * cannot drift.
 */

/**
 * Remove every `node_modules` folder below `scanDir`, at any depth and in any
 * case, so that a scan reads source only. Links are removed, never followed.
 * Throws when a folder cannot be read or removed; the caller must not start
 * the scan then.
 */
export async function removeInstalledPackages(scanDir: string): Promise<void> {
  const pending = [scanDir];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.name.toLowerCase() === "node_modules") {
        await rm(full, { recursive: true, force: true });
      } else if (entry.isDirectory()) {
        pending.push(full);
      }
    }
  }
}

/**
 * The child's whole environment: constructed, never `process.env`. HOME is the
 * folder above the scanned one, git reads no user or system settings, and it
 * does not look above the scanned folder for a repository.
 */
export function scanChildEnv(scanDir: string): NodeJS.ProcessEnv {
  const parent = path.dirname(scanDir);
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: parent,
    NODE_ENV: process.env.NODE_ENV ?? "production",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CEILING_DIRECTORIES: parent,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.bareRepository",
    GIT_CONFIG_VALUE_0: "explicit",
    ...(process.platform === "win32" ? windowsEnv() : {}),
  };
}

/** What Windows needs to start a program by its full path or from PATH only. */
function windowsEnv(): Record<string, string> {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  return {
    SystemRoot: root,
    ComSpec: path.join(root, "System32", "cmd.exe"),
    NoDefaultCurrentDirectoryInExePath: "1",
  };
}
