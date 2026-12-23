/**
 * Workspace discovery shared by the coverage checks in `scripts/`.
 *
 * No shebang on purpose: this module is imported by tests (see
 * `tag-collision.mjs`).
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

/** Thrown when a check cannot run at all (exit code 2). */
export class CheckCannotRun extends Error {}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** `[{ name, dir, manifest }]` for every named workspace under `root`. */
export function discoverWorkspaces(root) {
  const globs = readJson(join(root, "package.json")).workspaces;
  if (!Array.isArray(globs) || globs.length === 0) {
    throw new CheckCannotRun(
      "Root package.json declares no `workspaces` array — cannot enumerate packages.",
    );
  }

  const found = [];
  for (const glob of globs) {
    // The repo only uses single-level `dir/*` globs; anything else is a schema
    // change the checks must be updated for rather than quietly ignore.
    if (!glob.endsWith("/*")) {
      throw new CheckCannotRun(
        `Unsupported workspace glob "${glob}" — update this check.`,
      );
    }
    const parent = join(root, glob.slice(0, -2));
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(parent, entry.name);
      if (!existsSync(join(dir, "package.json"))) continue;
      const manifest = readJson(join(dir, "package.json"));
      if (!manifest.name) continue;
      found.push({ name: manifest.name, dir, manifest });
    }
  }

  if (found.length === 0) {
    throw new CheckCannotRun(
      "Discovered zero workspaces — refusing to report coverage.",
    );
  }
  return found;
}
