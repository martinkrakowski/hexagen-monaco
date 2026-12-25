import { devNull } from "node:os";
import path from "node:path";

/**
 * The bootstrap child's whole environment: a new object built from the values
 * listed here, never a copy of `process.env`. HOME, TMPDIR and the git search
 * ceiling are the staging directory, the parent of the project directory.
 */
export function bootstrapChildEnv(stagingDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: stagingDir,
    TMPDIR: stagingDir,
    NODE_ENV: "production",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_SYSTEM: devNull,
    GIT_CEILING_DIRECTORIES: stagingDir,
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
