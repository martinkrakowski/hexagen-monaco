import { realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Scan text -> the same text with folders of this server written as ".".
 *
 * The CLI prints for the terminal of the machine it ran on, so its report names
 * the folder it scanned. On a page that folder means nothing: it was a working
 * copy that is already gone. Inside it, "." is the root of the repository.
 * The Node program that ran the CLI is written by its name alone.
 */

/** Built once per scan, while the working folder still exists. */
export type HideServerPaths = (
  text: string,
  /** `true` when `text` is only the start of a longer one. */
  isCut?: boolean,
) => string;

/** A character after a folder name that makes it a longer, different name. */
const NAME_GOES_ON = "(?![\\p{L}\\p{N}_@+~$-]|\\.[\\p{L}\\p{N}_-])";

/**
 * A character before a path that makes it the tail of another one, such as
 * `src/app`, `./app`, `@/app` or `**` + `/app`. Only for folders whose name may
 * be this short; the working folder of a scan has a random part.
 */
const EARLIER_PATH_CHAR = "[\\p{L}\\p{N}_.@~*)\\]}$%+]";
const PATH_STARTED_EARLIER = `(?<!${EARLIER_PATH_CHAR})`;
const ENDS_INSIDE_A_PATH = new RegExp(`${EARLIER_PATH_CHAR}$`, "u");

function escapeForRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/** Each path as given and as the filesystem resolves it, "/" left out. */
async function namesOf(dirs: readonly string[]): Promise<string[]> {
  const resolved = await Promise.all(
    dirs.map((dir) => realpath(dir).catch(() => dir)),
  );
  return [...dirs, ...resolved]
    .map((dir) => path.resolve(dir))
    .filter((dir) => dir !== path.parse(dir).root);
}

/**
 * @param workspaceDirs  folders made for this scan alone
 * @param sharedDirs     folders that were there before, such as the application
 */
export async function createServerPathHider(
  workspaceDirs: readonly string[],
  sharedDirs: readonly string[],
): Promise<HideServerPaths> {
  const workspace = new Set(await namesOf(workspaceDirs));
  const programs = new Set(await namesOf([process.execPath]));
  const shared = await namesOf(sharedDirs);
  const all = [...new Set([...workspace, ...shared, ...programs])]
    // The longest first: a folder inside another one is replaced as a whole.
    .sort((a, b) => b.length - a.length);

  const pattern = new RegExp(
    all
      .map(
        (dir) =>
          (workspace.has(dir) ? "" : PATH_STARTED_EARLIER) +
          escapeForRegExp(dir) +
          NAME_GOES_ON,
      )
      .join("|"),
    "gu",
  );

  return (text, isCut = false) =>
    (isCut ? withoutCutPath(text, all) : text).replace(pattern, (found) =>
      programs.has(found) ? path.basename(found) : ".",
    );
}

/** Drops the start of a folder name that the end of a cut text broke off. */
function withoutCutPath(cut: string, dirs: readonly string[]): string {
  // A cut inside one character leaves the sign for an unreadable one.
  const text = cut.replace(/\uFFFD+$/, "");
  let drop = 0;
  for (const dir of dirs) {
    for (let length = dir.length; length > drop; length -= 1) {
      // The same start-of-path rule: `src/app` does not begin `/app`.
      if (
        text.endsWith(dir.slice(0, length)) &&
        !ENDS_INSIDE_A_PATH.test(text.slice(0, -length))
      ) {
        drop = length;
        break;
      }
    }
  }
  return drop === 0 ? text : text.slice(0, -drop);
}
