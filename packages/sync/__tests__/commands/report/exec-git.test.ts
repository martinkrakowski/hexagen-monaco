import { describe, it, beforeEach, afterEach, vi } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGitReader, git } from "../../../src/commands/report/exec-git.js";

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
    vi.unstubAllEnvs();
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
  /** An executable script that leaves `marker` behind when it is started. */
  async function markerScript(marker: string): Promise<string> {
    const script = path.join(root, "marker.sh");
    await writeFile(script, `#!/bin/sh\n: > '${marker}'\nexit 1\n`);
    await chmod(script, 0o755);
    return script;
  }

  it.skipIf(process.platform === "win32")(
    "log does not start a program named in the repository config",
    async () => {
      const ran = path.join(root, "program-ran");
      const script = await markerScript(ran);
      const included = path.join(root, "included");
      await writeFile(included, `[core]\n\tfsmonitor = ${script}\n`);
      for (const key of [
        "core.fsmonitor",
        "core.pager",
        "alias.log",
        "gpg.program",
        "diff.external",
      ]) {
        run(repo, ["config", key, script]);
      }
      run(repo, ["config", "include.path", included]);

      const rows = createGitReader(repo).logFollow("marker.txt");

      assert.equal(existsSync(ran), false);
      assert.deepEqual(
        rows.map((row) => row.hash),
        [commit],
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "show does not start a program named by a filter",
    async () => {
      const ran = path.join(root, "program-ran");
      const script = await markerScript(ran);
      await writeFile(
        path.join(repo, ".gitattributes"),
        "marker.txt filter=lfs\nother.txt filter=named\n",
      );
      run(repo, ["config", "filter.lfs.smudge", script]);
      run(repo, ["config", "filter.named.smudge", script]);

      const text = createGitReader(repo).show(commit, "marker.txt");

      assert.equal(existsSync(ran), false);
      assert.equal(text, "marker\n");
    },
  );

  it("a parent GIT_DIR does not redirect the read", async () => {
    const other = path.join(root, "other");
    run(root, ["init", "-q", "-b", "main", other]);
    run(other, ["commit", "-q", "--allow-empty", "-m", "other"]);
    const ran = path.join(root, "program-ran");
    const script = await markerScript(ran);
    vi.stubEnv("GIT_DIR", path.join(other, ".git"));
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.fsmonitor");
    vi.stubEnv("GIT_CONFIG_VALUE_0", script);

    const rows = createGitReader(repo).logFollow("marker.txt");

    assert.equal(existsSync(ran), false);
    assert.deepEqual(
      rows.map((row) => row.hash),
      [commit],
    );
  });

  it.skipIf(process.platform === "win32")(
    "passes the repository to safe.directory and does not read a global config",
    async () => {
      const bin = path.join(root, "bin");
      const argvFile = path.join(root, "argv");
      const envFile = path.join(root, "env");
      await mkdir(bin);
      await writeFile(
        path.join(bin, "git"),
        `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\n/usr/bin/env > '${envFile}'\n`,
      );
      await chmod(path.join(bin, "git"), 0o755);
      // eslint-disable-next-line turbo/no-undeclared-env-vars
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);

      git(repo, ["rev-parse", "HEAD"], {
        GIT_NO_LAZY_FETCH: "1",
        GIT_DIR: "elsewhere",
      });

      const argv = (await readFile(argvFile, "utf8")).split("\n");
      const seen = (await readFile(envFile, "utf8")).split("\n");
      assert.equal(argv[0], "--no-pager");
      assert.ok(argv.includes(`safe.directory=${repo}`));
      assert.ok(argv.includes("safe.bareRepository=explicit"));
      assert.ok(argv.includes("log.showSignature=false"));
      assert.ok(!argv.some((arg) => arg.includes("git-log")));
      assert.ok(!seen.some((line) => line.startsWith("HOME=")));
      assert.ok(seen.includes("GIT_CONFIG_GLOBAL=/dev/null"));
      assert.ok(seen.includes("GIT_NO_LAZY_FETCH=1"));
      assert.ok(!seen.some((line) => line.startsWith("GIT_DIR=")));
    },
  );
});
