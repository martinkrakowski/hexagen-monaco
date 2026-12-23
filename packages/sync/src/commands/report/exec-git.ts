import { execFileSync } from "node:child_process";
import type { GitReader } from "./types.js";

/**
 * Settings these reads pass themselves, whatever the caller's environment:
 * a bare repository is used only when named explicitly, and log output never
 * includes signature checks.
 */
const FIXED_CONFIG = [
  "-c",
  "safe.bareRepository=explicit",
  "-c",
  "log.showSignature=false",
];

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync("git", [...FIXED_CONFIG, ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      // Past Node's 1 MiB default an `execFileSync` call throws, and `show`
      // swallows every failure into a null the caller cannot tell from a
      // missing path. A big ratchet baseline or contract is read whole or not
      // at all; the same 256 MiB the brownfield sidecar helpers use.
      maxBuffer: 256 * 1024 * 1024,
    });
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
