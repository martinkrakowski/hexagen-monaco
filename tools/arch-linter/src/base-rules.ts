/**
 * The rule files as committed at a base ref, for `classifyRulesLoosened`.
 *
 * Bad input is an error, never "no change": an unresolvable ref, a blob git
 * cannot read, a file that does not parse. The one absence that is legitimate
 * is a base with no manifest at all (the change that adopts Hexagen), and it is
 * told apart from a failed read by listing the tree first, as
 * `hexagen contract check --base` does.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeSplitManifest } from "@hexagen/project-configuration/server";
import { gitText } from "./git-ops.js";
import { isEmptyLayout, loadLayoutConfig } from "./layout-config.js";
import { loadOptionalYamlConfig } from "./optional-yaml-config.js";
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

/** Parse `git ls-tree -r -z` output: `<mode> <type> <sha>\t<path>\0`. */
export function parseTreeListing(output: string): TreeBlob[] {
  return output.split("\0").flatMap((line) => {
    const match = /^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
    return match ? [{ mode: match[1]!, sha: match[2]!, path: match[3]! }] : [];
  });
}

/** `manifest` is repo-relative; one outside the project falls back to the default. */
export async function readBaseRules(
  root: string,
  ref: string,
  manifest: string = MANIFEST,
): Promise<BaseRules> {
  const manifestPath =
    manifest.startsWith("../") || path.isAbsolute(manifest)
      ? MANIFEST
      : manifest;

  const commit = gitText(root, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  if (!commit.ok) {
    return {
      kind: "error",
      message: `cannot resolve ${ref} to a commit; a shallow clone must fetch it first`,
    };
  }
  const listing = gitText(root, [
    "ls-tree",
    "-r",
    "-z",
    commit.text.trim(),
    "--",
    RULES_DIR,
    manifestPath,
  ]);
  if (!listing.ok) return { kind: "error", message: listing.message };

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
  try {
    for (const blob of blobs) {
      const target = path.resolve(scratch, blob.path);
      if (!target.startsWith(scratch + path.sep)) {
        return { kind: "error", message: `unexpected path ${blob.path}` };
      }
      if (!blob.mode.startsWith("100")) {
        return {
          kind: "error",
          message: `${blob.path} is not a regular file at ${ref}`,
        };
      }
      const content = gitText(root, ["cat-file", "blob", blob.sha]);
      if (!content.ok) {
        return {
          kind: "error",
          message: `cannot read ${blob.path} at ${ref}: ${content.message}`,
        };
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content.text, "utf8");
    }
    return { kind: "ok", rules: await loadRules(scratch, manifestPath) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      kind: "error",
      message: message.replaceAll(scratch + path.sep, ""),
    };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

async function loadRules(dir: string, manifestPath: string): Promise<RuleSet> {
  const read = (p: string) => fs.readFile(p, "utf8");
  const optional = async (relative: string): Promise<unknown> => {
    const load = await loadOptionalYamlConfig<unknown>(
      path.join(dir, relative),
      read,
    );
    if (load.kind === "invalid") throw new Error(`${relative}: ${load.reason}`);
    return load.kind === "loaded" ? load.value : undefined;
  };
  const layoutPath = `${RULES_DIR}/layout.yaml`;
  const layout = await loadLayoutConfig(path.join(dir, layoutPath), read);
  if (layout.kind === "invalid") {
    throw new Error(`${layoutPath}: ${layout.reason}`);
  }
  return {
    manifest: await mergeSplitManifest(dir, path.join(dir, manifestPath)),
    linterConfig: await optional(`${RULES_DIR}/invariants/linter-config.yaml`),
    layerRules: await optional(`${RULES_DIR}/invariants/layer-rules.yaml`),
    layout:
      layout.kind === "loaded" && !isEmptyLayout(layout.value)
        ? layout.value
        : undefined,
  };
}
