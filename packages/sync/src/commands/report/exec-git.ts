import { execFileSync } from "node:child_process";
import path from "node:path";
import type { GitReader } from "./types.js";

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/** Fixed settings for the git reads below, besides `safe.directory`. */
const FIXED_CONFIG = [
  "safe.bareRepository=explicit",
  "log.showSignature=false",
  "core.fsmonitor=",
  `core.hooksPath=${NULL_DEVICE}`,
  "core.pager=",
  "credential.helper=",
  "core.sshCommand=",
  "diff.external=",
  "filter.lfs.smudge=",
  "filter.lfs.process=",
  "filter.lfs.clean=",
  "protocol.ext.allow=never",
];

/** `GIT_` variables a caller's `env` cannot pass on. */
const DROPPED_VARIABLES: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF",
  "GIT_EXEC_PATH",
]);

/**
 * The environment of one read. `PATH` (on Windows also `SystemRoot` and
 * `ComSpec`) comes from the process; of `extra`, only `GIT_` variables are
 * taken, and none that replaces a value set here.
 */
function readEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_SYSTEM: NULL_DEVICE,
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const inherited =
    process.platform === "win32" ? ["PATH", "SystemRoot", "ComSpec"] : ["PATH"];
  for (const name of inherited) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  for (const [name, value] of Object.entries(extra)) {
    // Windows reads variable names in any case.
    const upper = process.platform === "win32" ? name.toUpperCase() : name;
    if (
      upper.startsWith("GIT_") &&
      !DROPPED_VARIABLES.has(upper) &&
      !upper.startsWith("GIT_CONFIG_KEY_") &&
      !upper.startsWith("GIT_CONFIG_VALUE_") &&
      !(upper in env)
    ) {
      env[name] = value;
    }
  }
  return env;
}

/**
 * Git's output, untrimmed, or `null` on any failure. Arguments are never a
 * shell text. The user's and the system's git configuration are not read.
 */
export function git(
  root: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): string | null {
  // Git spells a `safe.directory` path with forward slashes on every system.
  const directory = path.resolve(root).split(path.sep).join("/");
  const config = [`safe.directory=${directory}`, ...FIXED_CONFIG];
  try {
    return execFileSync(
      "git",
      ["--no-pager", ...config.flatMap((pair) => ["-c", pair]), ...args],
      {
        cwd: root,
        env: readEnvironment(env),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        // Past Node's 1 MiB default an `execFileSync` call throws, and `show`
        // swallows every failure into a null the caller cannot tell from a
        // missing path. A big ratchet baseline or contract is read whole or
        // not at all; the same 256 MiB the brownfield sidecar helpers use.
        maxBuffer: 256 * 1024 * 1024,
      },
    );
  } catch {
    return null;
  }
}

export function createGitReader(workspaceRoot: string): GitReader {
  return {
    logFollow(relativePath: string) {
      const text = git(workspaceRoot, [
        "log",
        "--follow",
        "--pretty=format:%H%x09%cI%x09%s",
        "--",
        relativePath,
      ]);
      if (text === null || text.trim() === "") return [];
      return text
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0)
        .map((line) => {
          const [hash, isoDate, ...rest] = line.split("\t");
          return {
            hash: hash ?? "",
            isoDate: isoDate ?? "",
            subject: rest.join("\t"),
          };
        })
        .filter((row) => row.hash.length > 0);
    },
    show(hash: string, relativePath: string) {
      return git(workspaceRoot, ["show", `${hash}:${relativePath}`]);
    },
  };
}
