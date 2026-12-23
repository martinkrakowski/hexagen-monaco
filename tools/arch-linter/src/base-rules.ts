/**
 * The rule files as committed at a base ref, for `classifyRulesLoosened`.
 *
 * What could not be read is an error with a reason, never "no change": an
 * unresolvable ref, a blob git cannot read, a file that does not parse, a link
 * that cannot be followed. The caller decides what an error costs. Absence is
 * legitimate when the tree says so: a base with no manifest at all (the change
 * that adopts Hexagen), or an optional file nobody wrote.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeSplitManifest } from "@hexagen/project-configuration/server";
import { gitText } from "./git-ops.js";
import { isEmptyLayout, loadLayoutConfig } from "./layout-config.js";
import { loadLinterConfig } from "./linter-config.js";
import {
  loadOptionalYamlConfig,
  type OptionalYamlConfig,
} from "./optional-yaml-config.js";
import type { RuleSet } from "./rules-loosened.js";

export type BaseRules =
  | { kind: "ok"; rules: RuleSet }
  /** The base has no manifest, so there were no rules to loosen. */
  | { kind: "absent" }
  | { kind: "error"; message: string };

export interface TreeBlob {
  mode: string;
  sha: string;
  path: string;
}

const RULES_DIR = ".architecture";
const MANIFEST = `${RULES_DIR}/manifest.yaml`;
const LINTER_CONFIG = `${RULES_DIR}/invariants/linter-config.yaml`;
const LAYER_RULES = `${RULES_DIR}/invariants/layer-rules.yaml`;
const LAYOUT = `${RULES_DIR}/layout.yaml`;

/** Parse `git ls-tree -r -z` output: `<mode> <type> <sha>\t<path>\0`. */
export function parseTreeListing(output: string): TreeBlob[] {
  return output.split("\0").flatMap((line) => {
    const match = /^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
    return match ? [{ mode: match[1]!, sha: match[2]!, path: match[3]! }] : [];
  });
}

const SYMLINK = "120000";
const MAX_LINKS = 8;

type Resolved = { ok: true; sha: string } | { ok: false; reason: string };

/**
 * Blob id of the file a tree entry stands for. Git stores a symlink as a blob
 * holding its target, and a project may link a rule file to a shared one.
 */
function resolveEntry(root: string, commit: string, entry: TreeBlob): Resolved {
  const failed = (why: string): Resolved => ({
    ok: false,
    reason: `${entry.path} is a symbolic link that ${why}`,
  });
  let current = entry;
  for (let links = 0; current.mode === SYMLINK; links += 1) {
    if (links === MAX_LINKS) {
      return failed(`passes through more than ${MAX_LINKS} links`);
    }
    const target = gitText(root, ["cat-file", "blob", current.sha]);
    if (!target.ok) return failed(`cannot be read: ${target.message}`);
    if (path.posix.isAbsolute(target.text)) {
      return failed("leaves the repository");
    }
    const linked = path.posix.join(
      path.posix.dirname(current.path),
      target.text,
    );
    const listing = gitText(root, ["ls-tree", "-z", commit, "--", linked]);
    if (!listing.ok) return failed(`cannot be followed: ${listing.message}`);
    // Not proof that nothing is there: the path may run through a linked
    // directory, or name a file git does not track.
    const next = parseTreeListing(listing.text)[0];
    if (!next) return failed(`does not lead to a file at the base: ${linked}`);
    current = next;
  }
  return { ok: true, sha: current.sha };
}

/**
 * A linked directory or a submodule on the way to a rule file. The tree listing
 * stops there, so the file would look absent although the project has it.
 */
function blockedDirectory(
  root: string,
  commit: string,
  files: readonly string[],
): string | null {
  const directories = new Set<string>();
  for (const file of files) {
    for (
      let dir = path.posix.dirname(file);
      dir !== ".";
      dir = path.posix.dirname(dir)
    ) {
      directories.add(dir);
    }
  }
  for (const dir of directories) {
    const entry = gitText(root, ["ls-tree", "-z", commit, "--", dir]);
    if (!entry.ok) return entry.message;
    if (entry.text !== "" && !entry.text.startsWith("040000 ")) {
      return `${dir} is a link or a submodule at the base, not a directory`;
    }
  }
  return null;
}

/**
 * `root` is the project, which may be a folder of the repository. Git runs
 * there, so `manifest` and every rule path are relative to the project. A
 * manifest outside it falls back to the default.
 */
export async function readBaseRules(
  root: string,
  ref: string,
  manifest: string = MANIFEST,
): Promise<BaseRules> {
  try {
    return await readRules(
      root,
      ref,
      manifest.startsWith("../") || path.isAbsolute(manifest)
        ? MANIFEST
        : manifest,
    );
  } catch (e) {
    return {
      kind: "error",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

async function readRules(
  root: string,
  ref: string,
  manifestPath: string,
): Promise<BaseRules> {
  const resolved = gitText(root, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  if (!resolved.ok) {
    throw new Error(
      `cannot resolve ${ref} to a commit; a shallow clone must fetch it first`,
    );
  }
  const commit = resolved.text.trim();
  const ruleFiles = [manifestPath, LINTER_CONFIG, LAYER_RULES, LAYOUT];
  const blocked = blockedDirectory(root, commit, ruleFiles);
  if (blocked !== null) throw new Error(blocked);

  const listing = gitText(root, [
    "ls-tree",
    "-r",
    "-z",
    commit,
    "--",
    RULES_DIR,
    manifestPath,
  ]);
  if (!listing.ok) throw new Error(listing.message);
  const blobs = parseTreeListing(listing.text).filter((blob) =>
    /\.ya?ml$/.test(blob.path),
  );
  if (!blobs.some((blob) => blob.path === manifestPath)) {
    return { kind: "absent" };
  }

  // The manifest loader follows `file:` pointers on disk, so the files are laid
  // out in a scratch directory rather than teaching a second loader to use git.
  const scratch = await fs.mkdtemp(
    path.join(os.tmpdir(), "hexagen-lint-base-"),
  );
  const unfollowed: string[] = [];
  try {
    for (const blob of blobs) {
      const target = path.resolve(scratch, blob.path);
      if (!target.startsWith(scratch + path.sep)) {
        throw new Error(`unexpected path ${blob.path}`);
      }
      const entry = resolveEntry(root, commit, blob);
      if (!entry.ok) {
        if (ruleFiles.includes(blob.path)) throw new Error(entry.reason);
        // Any other file matters only if the manifest points at it, and then
        // the loader below misses it and says so.
        unfollowed.push(entry.reason);
        continue;
      }
      const content = gitText(root, ["cat-file", "blob", entry.sha]);
      if (!content.ok) {
        throw new Error(`cannot read ${blob.path}: ${content.message}`);
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content.text, "utf8");
    }
    return { kind: "ok", rules: await loadRules(scratch, manifestPath) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(
      [message.replaceAll(scratch + path.sep, ""), ...unfollowed].join("; "),
      { cause: e },
    );
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

async function loadRules(dir: string, manifestPath: string): Promise<RuleSet> {
  const read = (p: string) => fs.readFile(p, "utf8");
  const optional = async (
    relative: string,
    loader: (file: string) => Promise<OptionalYamlConfig<unknown>>,
  ): Promise<unknown> => {
    const load = await loader(path.join(dir, relative));
    if (load.kind === "invalid") throw new Error(`${relative}: ${load.reason}`);
    return load.kind === "loaded" ? load.value : undefined;
  };
  const layout = await loadLayoutConfig(path.join(dir, LAYOUT), read);
  if (layout.kind === "invalid") {
    throw new Error(`${LAYOUT}: ${layout.reason}`);
  }
  return {
    manifest: await mergeSplitManifest(dir, path.join(dir, manifestPath)),
    linterConfig: await optional(LINTER_CONFIG, loadLinterConfig),
    layerRules: await optional(LAYER_RULES, (file) =>
      loadOptionalYamlConfig(file, read),
    ),
    layout:
      layout.kind === "loaded" && !isEmptyLayout(layout.value)
        ? layout.value
        : undefined,
  };
}
