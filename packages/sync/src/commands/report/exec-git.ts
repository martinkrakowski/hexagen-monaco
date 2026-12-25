import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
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
  // A program that only fails: git would run an empty value through the shell.
  "core.sshCommand=false",
  "filter.lfs.smudge=",
  "filter.lfs.process=",
  "filter.lfs.clean=",
  "protocol.allow=never",
  "protocol.ext.allow=never",
];

/** Commands that can print a diff, and so run a diff program or a converter. */
const DIFF_COMMANDS: ReadonlySet<string> = new Set([
  "log",
  "show",
  "diff",
  "diff-tree",
  "diff-index",
  "diff-files",
]);

/** `args`, with diff programs and text converters turned off where they apply. */
function withoutDiffPrograms(args: string[]): string[] {
  const at = args.findIndex((arg) => !arg.startsWith("-"));
  if (!DIFF_COMMANDS.has(args[at] ?? "")) return args;
  return [
    ...args.slice(0, at + 1),
    "--no-ext-diff",
    "--no-textconv",
    ...args.slice(at + 1),
  ];
}

/**
 * The top level of the working tree that holds `directory`, found on disk
 * without starting git; `directory` itself when there is none.
 */
function topLevel(directory: string): string {
  for (let at = directory; ; at = path.dirname(at)) {
    if (existsSync(path.join(at, ".git"))) return at;
    if (path.dirname(at) === at) return directory;
  }
}

/**
 * The environment of one read. `PATH` (on Windows also `SystemRoot` and
 * `ComSpec`) comes from the process.
 */
function readEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_SYSTEM: NULL_DEVICE,
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    GIT_OPTIONAL_LOCKS: "0",
    // An empty list: no transport, whatever a `protocol.<name>.allow` says.
    GIT_ALLOW_PROTOCOL: "",
    // An object a partial clone does not hold is not fetched.
    GIT_NO_LAZY_FETCH: "1",
  };
  const inherited =
    process.platform === "win32" ? ["PATH", "SystemRoot", "ComSpec"] : ["PATH"];
  for (const name of inherited) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

/**
 * Git's output, untrimmed, or `null` on any failure. Arguments are never a
 * shell text. The user's and the system's git configuration are not read.
 * Nothing is taken from a caller's environment: what a caller needs set is
 * set for every read.
 */
export function git(
  root: string,
  args: string[],
  // Accepted and not read, so that existing callers keep their call.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _env?: NodeJS.ProcessEnv,
): string | null {
  try {
    // Git compares `safe.directory` with the real path, spelled with forward
    // slashes on every system.
    const directory = topLevel(realpathSync.native(root))
      .split(path.sep)
      .join("/");
    const config = [`safe.directory=${directory}`, ...FIXED_CONFIG];
    return execFileSync(
      "git",
      [
        "--no-pager",
        ...config.flatMap((pair) => ["-c", pair]),
        ...withoutDiffPrograms(args),
      ],
      {
        cwd: root,
        env: readEnvironment(),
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
      const log = (...options: string[]) =>
        git(workspaceRoot, [
          "log",
          ...options,
          "--pretty=format:%H%x09%cI%x09%s",
          "--",
          relativePath,
        ]);
      // Following a rename compares file contents, which a partial clone may
      // not hold; the history under the current path needs none.
      const text = log("--follow") ?? log();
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
