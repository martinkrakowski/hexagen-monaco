#!/usr/bin/env node

/**
 * Publishes the tarballs listed in SHA256SUMS. Runs in publish.yml's publish
 * job, which has no checkout and installs nothing: Node built-ins only.
 *
 * Usage:
 *   RELEASE_TAG=v1.2.3 node publish-tarballs.mjs <dir>
 *
 * The caller has already checked <dir> against SHA256SUMS.
 *
 * Every version is looked up before anything is published. A version already on
 * npm with the same integrity value is skipped, so a run can be repeated after
 * half a release; with another value nothing is published. Any lookup failure
 * other than E404 stops the run.
 */

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const PACKAGES = ["@hexagen-monaco/arch-linter", "@hexagen-monaco/sync"];

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

/** The integrity npm holds for `spec`, or null when it has no such version. */
function publishedIntegrity(spec) {
  const result = spawnSync(
    "npm",
    ["view", spec, "dist.integrity", "--json", "--prefer-online"],
    { encoding: "utf8" },
  );
  let answer;
  try {
    answer = JSON.parse(result.stdout);
  } catch {
    answer = undefined;
  }
  if (result.status === 0 && typeof answer === "string") return answer;
  if (result.status !== 0 && answer?.error?.code === "E404") return null;
  return fail(
    `Cannot tell whether ${spec} is on npm (exit ${result.status}):\n${result.stdout}${result.stderr}`,
  );
}

function describeTarball(filePath) {
  const { name, version } = JSON.parse(
    execFileSync("tar", ["-xOzf", filePath, "package/package.json"], {
      encoding: "utf8",
    }),
  );
  const digest = crypto
    .createHash("sha512")
    .update(fs.readFileSync(filePath))
    .digest("base64");
  return { filePath, name, version, integrity: `sha512-${digest}` };
}

const dir = path.resolve(process.argv[2] ?? ".");
const tarballs = fs
  .readFileSync(path.join(dir, "SHA256SUMS"), "utf8")
  .split("\n")
  .map((line) => line.split("  ")[1])
  .filter((file) => file?.endsWith(".tgz"))
  .map((file) => describeTarball(path.join(dir, file)));

const names = tarballs.map((t) => t.name).sort();
if (names.join() !== PACKAGES.join()) {
  fail(`Expected ${PACKAGES.join(" and ")}, found: ${names.join(", ")}`);
}
for (const { name, version } of tarballs) {
  if (`v${version}` !== process.env.RELEASE_TAG) {
    fail(`${name}@${version} does not match tag ${process.env.RELEASE_TAG}`);
  }
}

const pending = [];
const conflicts = [];
for (const tarball of tarballs) {
  const spec = `${tarball.name}@${tarball.version}`;
  const published = publishedIntegrity(spec);
  if (published === null) pending.push(tarball);
  else if (published === tarball.integrity) {
    console.log(`Skipping ${spec}: already on npm with the same content`);
  } else {
    conflicts.push(
      `${spec} is on npm with other content (${published}, built ${tarball.integrity})`,
    );
  }
}
if (conflicts.length > 0) fail(conflicts.join("\n"));

for (const { filePath, name, version } of pending) {
  // A pre-release goes to `next` so it never replaces `latest`.
  const tag = version.includes("-") ? "next" : "latest";
  console.log(`Publishing ${name}@${version} under dist-tag '${tag}'`);
  execFileSync(
    "npm",
    [
      "publish",
      filePath,
      "--provenance",
      "--access",
      "public",
      "--ignore-scripts",
      "--tag",
      tag,
    ],
    { stdio: "inherit" },
  );
}
