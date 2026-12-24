import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { removeInstalledPackages, scanChildEnv } from "./scan-child";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "hexagen-scan-child-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

describe("removeInstalledPackages", () => {
  it("removes every node_modules folder and nothing else", async () => {
    const project = path.join(base, "project");
    for (const dir of [
      ["node_modules", "a"],
      ["packages", "one", "node_modules", "a"],
      ["app name", "x", "app", "Node_Modules", "a"],
    ]) {
      await mkdir(path.join(project, ...dir), { recursive: true });
      await writeFile(path.join(project, ...dir, "x.js"), "");
    }
    await writeFile(path.join(project, "package.json"), "{}");
    await writeFile(path.join(project, "packages", "one", "a.ts"), "");

    await removeInstalledPackages(project);

    const left = await readdir(project, { recursive: true });
    assert.deepEqual(left.sort(), [
      "app name",
      path.join("app name", "x"),
      path.join("app name", "x", "app"),
      "package.json",
      "packages",
      path.join("packages", "one"),
      path.join("packages", "one", "a.ts"),
    ]);
  });

  it("does not look inside other links", async () => {
    const project = path.join(base, "project");
    const target = path.join(base, "target");
    await mkdir(project);
    await mkdir(path.join(target, "node_modules"), { recursive: true });
    await symlink(target, path.join(project, "linked"), "junction");

    await removeInstalledPackages(project);

    assert.equal(existsSync(path.join(target, "node_modules")), true);
  });

  it("rejects when the folder cannot be read", async () => {
    await assert.rejects(removeInstalledPackages(path.join(base, "missing")));
  });

  it("removes a node_modules link and keeps what it points at", async () => {
    const project = path.join(base, "project");
    const target = path.join(base, "target");
    await mkdir(project);
    await mkdir(target);
    await writeFile(path.join(target, "keep.txt"), "");
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    await symlink(target, path.join(project, "node_modules"), "junction");

    await removeInstalledPackages(project);

    assert.equal(existsSync(path.join(project, "node_modules")), false);
    assert.equal(existsSync(path.join(target, "keep.txt")), true);
  });

  it("accepts a project without node_modules", async () => {
    await removeInstalledPackages(base);
    assert.equal(existsSync(base), true);
  });
});

describe("scanChildEnv", () => {
  it("passes a fixed set of names", () => {
    vi.stubEnv("SCAN_CHILD_TEST_VALUE", "server only");
    const env = scanChildEnv(path.join(base, "project"));

    assert.deepEqual(
      Object.keys(env).sort(),
      [
        "GIT_CEILING_DIRECTORIES",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_KEY_0",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_CONFIG_VALUE_0",
        "HOME",
        "NODE_ENV",
        "PATH",
        ...(process.platform === "win32"
          ? ["ComSpec", "NoDefaultCurrentDirectoryInExePath", "SystemRoot"]
          : []),
      ].sort(),
    );
  });

  it("keeps HOME outside the scanned folder", () => {
    assert.equal(scanChildEnv(path.join(base, "project")).HOME, base);
  });
});
