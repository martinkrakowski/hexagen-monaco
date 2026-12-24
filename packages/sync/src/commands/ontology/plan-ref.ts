// The ontology and the manifest as a git ref holds them, read with git
// plumbing: no checkout, no filter and no text conversion.

import { promises as fs, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { loadManifest } from "../../manifest-service.js";
import { git } from "../report/exec-git.js";
import { resolveOntologyWorkspace } from "./config.js";
import { MAX_MANIFEST_BYTES, pointedFiles } from "./manifest-size.js";

export interface OntologyAtRef {
  /** Path of the source at the ref, for messages. */
  source: string;
  text: string;
  knownBoundedContexts: ReadonlySet<string>;
}

const MANIFEST = ".architecture/manifest.yaml";

/**
 * What `git rev-parse --local-env-vars` lists: they point git at a repository,
 * an index or a configuration of their own. Git sets some in a hook, where
 * they would make it read another project than the one at `root`.
 */
const LOCAL_GIT_VARIABLES: ReadonlySet<string> = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
]);

function gitEnvironment(): NodeJS.ProcessEnv {
  const own = Object.entries(process.env).filter(
    // Windows reads variable names in any case.
    ([name]) => !LOCAL_GIT_VARIABLES.has(name.toUpperCase()),
  );
  // A missing object of a partial clone is not fetched from its remote.
  return { ...Object.fromEntries(own), GIT_NO_LAZY_FETCH: "1" };
}

/** A reader of the files under `root` in the commit `ref` names. */
function openRef(root: string, ref: string) {
  const env = gitEnvironment();
  const commit = git(
    root,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    env,
  )?.trim();
  if (!commit) {
    if (git(root, ["--version"], env) === null) {
      throw new Error("git could not be started");
    }
    throw new Error(
      `--from-ref ${ref} names no commit, or ${root} is not in a git repository`,
    );
  }
  /** The size and id of the regular file at `file`; `null` when absent. */
  const find = (file: string): { id: string; size: number } | null => {
    const listed = git(
      root,
      ["--literal-pathspecs", "ls-tree", "-l", "-z", commit, "--", file],
      env,
    );
    if (listed === null)
      throw new Error(`git could not list ${file} at ${ref}`);
    if (listed === "") return null;
    const [mode, , id, size] = listed
      .slice(0, listed.indexOf("\t"))
      .split(/ +/);
    if (mode !== "100644" && mode !== "100755") {
      throw new Error(`${file} at ${ref} is not a regular file`);
    }
    return { id: id!, size: Number(size) };
  };
  const read = (file: string, id: string): string => {
    const text = git(root, ["cat-file", "blob", id], env);
    if (text === null) throw new Error(`git could not read ${file} at ${ref}`);
    return text;
  };
  return { find, read };
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Run `use` with a new temporary folder and remove it, also when one of the
 * stop signals arrives; the signal then ends the process as it would have.
 */
async function inTemporaryFolder<T>(
  use: (folder: string) => Promise<T>,
): Promise<T> {
  let folder: string | undefined;
  const remove = () => {
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  };
  const stopped = (signal: NodeJS.Signals) => {
    remove();
    for (const name of STOP_SIGNALS) process.removeListener(name, stopped);
    process.kill(process.pid, signal);
  };
  for (const name of STOP_SIGNALS) process.on(name, stopped);
  try {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-plan-"));
    return await use(folder);
  } finally {
    remove();
    // A signal that arrived meanwhile is delivered before the handlers go.
    await new Promise((resolve) => setImmediate(resolve));
    for (const name of STOP_SIGNALS) process.removeListener(name, stopped);
  }
}

/**
 * The manifest at the ref and the files it points to, by path. All are read
 * before anything is written, so no temporary folder exists while git runs.
 */
function readManifestFiles(
  ref: string,
  { find, read }: ReturnType<typeof openRef>,
): ReadonlyMap<string, string> {
  const files = new Map<string, string>();
  let total = 0;
  const take = (file: string): string | null => {
    const found = find(file);
    if (found === null) return null;
    total += found.size;
    if (total > MAX_MANIFEST_BYTES) {
      throw new Error(
        `the manifest at ${ref} is too large: ${total} bytes up to and including ${file}, the limit is ${MAX_MANIFEST_BYTES}`,
      );
    }
    const text = read(file, found.id);
    files.set(file, text);
    return text;
  };

  const index = take(MANIFEST);
  if (index === null) throw new Error(`there is no ${MANIFEST} at ${ref}`);
  let parsed: unknown;
  try {
    parsed = yaml.load(index);
  } catch {
    // The loader says what is wrong with it.
  }
  for (const pointed of pointedFiles(parsed)) {
    const file = path.posix.join(".architecture", pointed);
    if (!file.startsWith(".architecture/") || /[\\\0]/.test(file)) {
      throw new Error(
        `the manifest at ${ref} points to ${pointed}, which leaves .architecture`,
      );
    }
    // A file that is not there is left to the loader, which names it.
    take(file);
  }
  return files;
}

/** The ontology settings of the manifest at the ref, read by the usual loader. */
async function resolveAtRef(ref: string, files: ReadonlyMap<string, string>) {
  return inTemporaryFolder(async (folder) => {
    for (const [file, text] of files) {
      const target = path.join(folder, ...file.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text, "utf8");
    }
    const refused = (error: Error) => {
      const message = error.message.split(folder + path.sep).join("");
      return new Error(`manifest at ${ref}: ${message}`);
    };
    const manifest = await loadManifest(folder);
    if (!manifest.success) throw refused(manifest.error);
    const resolved = await resolveOntologyWorkspace(folder, manifest.value);
    if (!resolved.success) throw refused(resolved.error);
    if (resolved.value === null) {
      throw new Error(`the manifest at ${ref} has no \`ontology\` key`);
    }
    return resolved.value;
  });
}

/**
 * The ontology source of the project at `root` as `ref` holds it, with the
 * contexts of the manifest at that ref. Throws with the reason.
 */
export async function readOntologyAtRef(
  root: string,
  ref: string,
  maxSourceBytes: number,
): Promise<OntologyAtRef> {
  const reader = openRef(root, ref);
  const files = readManifestFiles(ref, reader);
  const { source, knownBoundedContexts } = await resolveAtRef(ref, files);
  const found = reader.find(source);
  if (found === null) throw new Error(`there is no ${source} at ${ref}`);
  if (found.size > maxSourceBytes) {
    throw new Error(
      `${source} at ${ref} has ${found.size} bytes, the limit is ${maxSourceBytes}`,
    );
  }
  return {
    source,
    text: reader.read(source, found.id),
    knownBoundedContexts,
  };
}
