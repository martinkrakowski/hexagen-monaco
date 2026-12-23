/**
 * Workspace discovery shared by the coverage checks in `scripts/`.
 *
 * No shebang on purpose: this module is imported by tests (see
 * `tag-collision.mjs`).
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

/** Thrown when a check cannot run at all (exit code 2). */
export class CheckCannotRun extends Error {}

/** Far above any config file in the repo (the largest is a few KB). */
export const MAX_CONFIG_BYTES = 1024 * 1024;

/** The text of a config file, or `CheckCannotRun` when it is unreadable or too large. */
export function readConfigText(path) {
  let size;
  let text;
  try {
    size = statSync(path).size;
    if (size <= MAX_CONFIG_BYTES) text = readFileSync(path, "utf8");
  } catch (error) {
    throw new CheckCannotRun(`Cannot read ${path}: ${error.message}`);
  }
  if (text === undefined) {
    throw new CheckCannotRun(
      `${path} is ${size} bytes; the limit is ${MAX_CONFIG_BYTES}.`,
    );
  }
  return text;
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A `package.json`, with the fields the checks read known to have their type. */
function readManifest(path) {
  let manifest;
  const text = readConfigText(path);
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new CheckCannotRun(`${path} is not JSON: ${error.message}`);
  }
  if (!isObject(manifest)) {
    throw new CheckCannotRun(`${path} is not a JSON object.`);
  }
  const { name, scripts, workspaces } = manifest;
  if (name !== undefined && typeof name !== "string") {
    throw new CheckCannotRun(`${path}: \`name\` is not a string.`);
  }
  if (
    scripts !== undefined &&
    !(
      isObject(scripts) &&
      Object.values(scripts).every((script) => typeof script === "string")
    )
  ) {
    throw new CheckCannotRun(`${path}: \`scripts\` is not a map of strings.`);
  }
  if (
    Array.isArray(workspaces) &&
    !workspaces.every((glob) => typeof glob === "string")
  ) {
    throw new CheckCannotRun(
      `${path}: \`workspaces\` holds an entry that is not a string.`,
    );
  }
  return manifest;
}

/** `[{ name, dir, manifest }]` for every named workspace under `root`. */
export function discoverWorkspaces(root) {
  const globs = readManifest(join(root, "package.json")).workspaces;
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
      const manifest = readManifest(join(dir, "package.json"));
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
