import { describe, it, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGitReader } from "../../../src/commands/report/exec-git.js";

const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

function run(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd,
    env,
    input,
    encoding: "utf8",
  }).trim();
}

describe("createGitReader fixed settings", () => {
  let root: string;
  let repo: string;
  let commit: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "hexagen-exec-git-"));
    repo = path.join(root, "repo");
    // An empty file, not the null device: Git for Windows cannot open that.
    env.GIT_CONFIG_GLOBAL = path.join(root, "gitconfig");
    await writeFile(env.GIT_CONFIG_GLOBAL, "");
    run(root, ["init", "-q", "-b", "main", repo]);
    await writeFile(path.join(repo, "marker.txt"), "marker\n");
    run(repo, ["add", "marker.txt"]);
    run(repo, ["commit", "-q", "-m", "add marker"]);
    commit = run(repo, ["rev-parse", "HEAD"]);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("applies its fixed repository setting", () => {
    const bare = path.join(root, "bare.git");
    run(root, ["clone", "-q", "--bare", repo, bare]);
    const reader = createGitReader(bare);
    // The same read works from the ordinary checkout.
    assert.equal(createGitReader(repo).show(commit, "marker.txt"), "marker\n");

    assert.deepEqual(reader.logFollow("marker.txt"), []);
    assert.equal(reader.show(commit, "marker.txt"), null);
  });

  it.skipIf(process.platform === "win32")(
    "applies its fixed log setting",
    async () => {
      const ran = path.join(root, "checker-ran");
      const checker = path.join(root, "checker.sh");
      await writeFile(checker, `#!/bin/sh\n: > '${ran}'\nexit 1\n`);
      await chmod(checker, 0o755);
      // A commit with placeholder header text.
      const raw = run(repo, ["cat-file", "commit", commit]).replace(
        "\n\n",
        "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n marker\n -----END PGP SIGNATURE-----\n\n",
      );
      const signed = run(
        repo,
        ["hash-object", "-t", "commit", "-w", "--stdin"],
        `${raw}\n`,
      );
      run(repo, ["update-ref", "refs/heads/main", signed]);
      run(repo, ["config", "log.showSignature", "true"]);
      run(repo, ["config", "gpg.program", checker]);

      const rows = createGitReader(repo).logFollow("marker.txt");

      assert.equal(existsSync(ran), false);
      assert.deepEqual(
        rows.map((row) => row.hash),
        [signed],
      );
    },
  );
});
