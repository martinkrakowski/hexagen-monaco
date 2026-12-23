import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServerPathHider, type HideServerPaths } from "../server-paths";

describe("createServerPathHider", () => {
  let root = "";
  let linked = "";
  let hide: HideServerPaths;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "server-paths-")));
    await mkdir(path.join(root, "app", "work", "repo"), { recursive: true });
    linked = path.join(root, "linked");
    await symlink(path.join(root, "app"), linked);
    hide = await createServerPathHider(
      [path.join(linked, "work", "repo"), path.join(linked, "work")],
      [linked],
    );
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("writes every folder as a dot, as given and as resolved", () => {
    for (const app of [linked, path.join(root, "app")]) {
      expect(hide(`Workspace: ${app}/work/repo\nnext`)).toBe(
        "Workspace: .\nnext",
      );
      expect(hide(`(${app}/work/repo/src/a.ts:3)`)).toBe("(./src/a.ts:3)");
      expect(hide(`HOME=${app}/work/home`)).toBe("HOME=./home");
      expect(hide(`Command failed: ${app}/node_modules/.bin/lint`)).toBe(
        "Command failed: ./node_modules/.bin/lint",
      );
      expect(hide(`file://${app}/work/repo/a.ts, "${app}".`)).toBe(
        'file://./a.ts, ".".',
      );
    }
  });

  it("writes the Node program by its name", async () => {
    const node = path.basename(process.execPath);
    for (const program of [
      process.execPath,
      await realpath(process.execPath),
    ]) {
      expect(hide(`spawn "${program}" "${linked}/lint.js" ENOENT`)).toBe(
        `spawn "${node}" "./lint.js" ENOENT`,
      );
    }
  });

  it("leaves a folder that only shares the beginning of the name", () => {
    for (const text of [
      `${linked}-old/a.ts`,
      `${linked}2`,
      `${linked}.bak`,
      `${linked}é/a.ts`,
    ]) {
      expect(hide(text)).toBe(text);
    }
  });

  it("leaves a path of the repository that ends like a short folder", async () => {
    const short = await createServerPathHider([], ["/app"]);
    for (const text of [
      "src/app/page.tsx",
      "./app/page.tsx",
      "@/app/page",
      "**/app/**",
      "[slug]/app",
      "",
      "# Report\n\nAll good.",
    ]) {
      expect(short(text)).toBe(text);
    }
    expect(short("at /app/server.js")).toBe("at ./server.js");
  });

  it("drops the start of a folder that a cut text ends with", () => {
    const whole = `see ${linked}/work/repo`;
    for (let length = 5; length < whole.length; length += 1) {
      expect(hide(whole.slice(0, length), true)).toBe("see ");
    }
    expect(hide("see this", true)).toBe("see this");
  });

  it("keeps the end of a path in the repository that a cut text ends with", async () => {
    const app = await createServerPathHider([], ["/app"]);
    for (const text of ["see src/app", "see ./ap", "see src/", "see @/app"]) {
      expect(app(text, true)).toBe(text);
    }
    expect(app("see /ap", true)).toBe("see ");
  });

  it("drops it as well when the cut falls inside a character", async () => {
    const dir = "/srv/größe/日本";
    const unicode = await createServerPathHider([dir], []);
    const whole = Buffer.from(`see ${dir}`);
    for (let length = 5; length < whole.length; length += 1) {
      const text = whole.subarray(0, length).toString("utf8");
      expect(unicode(text, true)).toBe("see ");
    }
  });

  it("does not treat the filesystem root as a folder to hide", async () => {
    const none = await createServerPathHider(["/"], ["/"]);
    expect(none("/usr/bin and /")).toBe("/usr/bin and /");
  });
});
