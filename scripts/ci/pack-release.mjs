#!/usr/bin/env node

/**
 * Packs the staged `publish/` folders for publish.yml and writes what the
 * publish job needs into one folder: the tarballs, the publish script and
 * SHA256SUMS over both.
 *
 * Usage (from the repository root):
 *   node scripts/ci/pack-release.mjs <out-dir> <package-dir>...
 *
 * Every tarball is compared with `publish-files.json` next to this script.
 * For each published package name it lists:
 *   - files           paths that must be in the tarball
 *   - declarationsOf  a source folder: each tracked .ts file there (tests
 *                     excluded) may ship as dist/<path>.d.ts and .d.ts.map
 *   - copiesOf        { "<tarball prefix>": "<folder>" }: each tracked file of
 *                     the folder may ship under the prefix
 * Each declarationsOf and copiesOf rule must match at least one path, so a
 * build that loses all declarations or templates is refused.
 * Any other path is refused. To ship a new file, either commit it under one of
 * those folders or add it to `files` in the same change.
 *
 * With GITHUB_OUTPUT set, writes `sums_sha256`, the hash of SHA256SUMS.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLISH_SCRIPT = "publish-tarballs.mjs";
const MAX_BUFFER = 64 * 1024 * 1024;

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function trackedFiles(dir) {
  const files = run("git", ["ls-files", "-z", "--", dir])
    .split("\0")
    .filter(Boolean)
    .map((file) => file.slice(dir.length + 1));
  if (files.length === 0) fail(`No tracked files under ${dir}`);
  return files;
}

/** The optional paths, as one set per declarationsOf or copiesOf rule. */
function derivedFiles(rule) {
  const groups = [];
  if (rule.declarationsOf) {
    const paths = new Set();
    for (const file of trackedFiles(rule.declarationsOf)) {
      if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
      if (/\.test\.|(^|\/)__tests__\//.test(file)) continue;
      const stem = `dist/${file.slice(0, -".ts".length)}`;
      paths.add(`${stem}.d.ts`).add(`${stem}.d.ts.map`);
    }
    groups.push({ label: `declarations of ${rule.declarationsOf}`, paths });
  }
  for (const [prefix, dir] of Object.entries(rule.copiesOf ?? {})) {
    groups.push({
      label: `copies of ${dir} under ${prefix}`,
      paths: new Set(trackedFiles(dir).map((file) => prefix + file)),
    });
  }
  return groups;
}

/** Packs one staged folder into `outDir` and returns the tarball's file name. */
function pack(stagedDir, outDir) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pack-release-"));
  run(
    "npm",
    ["pack", "--ignore-scripts", "--loglevel=warn", "--pack-destination", temp],
    stagedDir,
  );
  const [tarball, ...others] = fs.readdirSync(temp);
  if (!tarball || others.length > 0) fail(`Expected one tarball in ${temp}`);
  fs.copyFileSync(path.join(temp, tarball), path.join(outDir, tarball));
  fs.rmSync(temp, { recursive: true, force: true });
  return tarball;
}

function checkContents(tarballPath, allowList) {
  const manifest = JSON.parse(
    run("tar", ["-xOzf", tarballPath, "package/package.json"]),
  );
  const rule = allowList[manifest.name];
  if (!rule) fail(`${manifest.name} is not in publish-files.json`);

  const entries = run("tar", ["-tzf", tarballPath]).split("\n").filter(Boolean);
  const paths = entries.map((entry) => entry.replace(/^package\//, ""));
  const groups = derivedFiles(rule);
  const allowed = new Set([
    ...rule.files,
    ...groups.flatMap((group) => [...group.paths]),
  ]);
  const present = new Set(paths);
  const problems = [
    ...paths.filter((p) => !allowed.has(p)).map((p) => `not allowed: ${p}`),
    ...rule.files.filter((p) => !present.has(p)).map((p) => `missing: ${p}`),
    ...groups
      .filter((group) => !paths.some((p) => group.paths.has(p)))
      .map((group) => `missing: all ${group.label}`),
  ];
  if (present.size !== paths.length) problems.push("a path appears twice");
  if (problems.length > 0) {
    fail(
      `${manifest.name} does not match publish-files.json:\n  ${problems.join("\n  ")}`,
    );
  }
  return { name: manifest.name, version: manifest.version, paths };
}

const sha256 = (filePath) =>
  crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

const [out, ...packageDirs] = process.argv.slice(2);
if (!out || packageDirs.length === 0) {
  fail("Usage: pack-release.mjs <out-dir> <package-dir>...");
}
const outDir = path.resolve(out);
fs.mkdirSync(outDir, { recursive: true });
if (fs.readdirSync(outDir).length > 0) fail(`${outDir} is not empty`);

const allowList = JSON.parse(
  fs.readFileSync(path.join(HERE, "publish-files.json"), "utf8"),
);

const packed = [];
const tarballs = []; // in argument order, which is the publish order
const report = [];
for (const dir of packageDirs) {
  const tarball = pack(path.join(dir, "publish"), outDir);
  const info = checkContents(path.join(outDir, tarball), allowList);
  packed.push(info.name);
  tarballs.push(tarball);
  report.push(
    `${info.name}@${info.version}: ${tarball}, ${info.paths.length} files`,
    ...info.paths.sort().map((p) => `  ${p}`),
  );
}
const unpacked = Object.keys(allowList).filter((n) => !packed.includes(n));
if (unpacked.length > 0) fail(`Not packed: ${unpacked.join(", ")}`);

fs.copyFileSync(
  path.join(HERE, PUBLISH_SCRIPT),
  path.join(outDir, PUBLISH_SCRIPT),
);
const sums = [...tarballs, PUBLISH_SCRIPT]
  .map((file) => `${sha256(path.join(outDir, file))}  ${file}\n`)
  .join("");
const sumsPath = path.join(outDir, "SHA256SUMS");
fs.writeFileSync(sumsPath, sums);

console.log([...report, "", "SHA256SUMS:", sums].join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    ["```", ...report, "", sums + "```", ""].join("\n"),
  );
}
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `sums_sha256=${sha256(sumsPath)}\n`,
  );
}
