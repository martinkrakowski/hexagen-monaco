import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectWorkspaces } from "../../../src/commands/shared/detect-workspaces.js";

let base: string;
let root: string;

async function writePackage(dir: string, name: string): Promise<void> {
  await fs.mkdir(path.join(dir, "src", "domain"), { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name }));
}

async function detect(workspaces: string[]) {
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "demo", workspaces }),
  );
  return detectWorkspaces(root);
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-workspaces-"));
  root = path.join(base, "project");
  await writePackage(path.join(root, "packages", "billing"), "@demo/billing");
  await writePackage(path.join(base, "neighbour"), "@other/neighbour");
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe("detectWorkspaces", () => {
  it.each([
    "../*",
    "../neighbour",
    "../missing",
    "packages/../../*",
    "./../neighbour",
    "../../*",
  ])("refuses the pattern %s", async (pattern) => {
    await expect(detect([pattern])).rejects.toThrow(
      `Workspace pattern '${pattern}' points outside the project.`,
    );
  });

  it.each(["linked", "linked/*"])(
    "refuses the pattern %s when the folder is a link out of the project",
    async (pattern) => {
      await fs.symlink(base, path.join(root, "linked"), "junction");
      await expect(detect([pattern])).rejects.toThrow(/outside the project/);
    },
  );

  it.each([
    "packages/*",
    "./packages/*",
    "packages/billing",
    "./packages/billing/",
    "/packages/*",
    "packages/../packages/*",
  ])("finds the package for the pattern %s", async (pattern) => {
    const { packages } = await detect([pattern]);
    expect(packages).toEqual([
      {
        name: "billing",
        root: "packages/billing",
        packageName: "@demo/billing",
        layers: { domain: ["src/domain"] },
      },
    ]);
  });

  it("skips a folder that does not exist", async () => {
    const { packages } = await detect(["packages/*", "tools/*", "docs"]);
    expect(packages.map((pkg) => pkg.root)).toEqual(["packages/billing"]);
  });
});
