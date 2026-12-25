import { describe, it, beforeEach, afterEach, vi } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGitReader, git } from "../../../src/commands/report/exec-git.js";
import { collectRatchetTrend } from "../../../src/commands/report/ratchet-trend.js";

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

  /**
   * Makes `repo` a partial clone whose origin is `url`, without the blob of
   * `marker.txt`: a read that needs the blob asks git to fetch it.
   */
  async function dropBlob(url: string): Promise<void> {
    const blob = run(repo, ["rev-parse", `${commit}:marker.txt`]);
    await rm(
      path.join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
    );
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialclone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", url],
    ] as const) {
      run(repo, ["config", key, value]);
    }
  }

  it.skipIf(process.platform === "win32")(
    "log does not start a program named in the repository config",
    async () => {
      const ran = path.join(root, "program-ran");
      const script = await markerScript(ran);
      // Following a renamed and edited file compares both blobs.
      run(repo, ["mv", "marker.txt", "renamed.txt"]);
      await writeFile(path.join(repo, "renamed.txt"), "marker\nmore\n");
      run(repo, ["commit", "-q", "-a", "-m", "rename marker"]);
      await dropBlob("ssh://example.invalid/repo.git");
      run(repo, ["config", "core.sshCommand", script]);

      const rows = createGitReader(repo).logFollow("renamed.txt");

      assert.equal(existsSync(ran), false);
      // Without the old contents, the history is that of the current path.
      assert.deepEqual(
        rows.map((row) => row.subject),
        ["rename marker"],
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "show does not start a program named in the repository config",
    async () => {
      const ran = path.join(root, "program-ran");
      const script = await markerScript(ran);
      await dropBlob(`ext::${script}`);
      run(repo, ["config", "protocol.ext.allow", "always"]);

      const text = createGitReader(repo).show(commit, "marker.txt");

      assert.equal(existsSync(ran), false);
      assert.equal(text, null);
    },
  );

  it("leaves out a version a partial clone does not hold, without fetching it", async () => {
    const baseline = (files: string[]) =>
      JSON.stringify({
        version: 1,
        entries: files.map((file) => ({ rule: "r", file, specifier: "s" })),
      });
    const commitBaseline = async (files: string[]) => {
      await writeFile(path.join(repo, "baseline.json"), baseline(files));
      run(repo, ["add", "baseline.json"]);
      run(repo, ["commit", "-q", "-m", `entries ${files.length}`]);
    };
    await commitBaseline(["a.ts", "b.ts"]);
    const old = run(repo, ["rev-parse", "HEAD:baseline.json"]);
    await commitBaseline(["a.ts"]);
    // An origin that has the object, which this clone then drops.
    const origin = path.join(root, "origin.git");
    run(root, ["clone", "-q", "--bare", "--no-hardlinks", repo, origin]);
    const stored = path.join(
      repo,
      ".git",
      "objects",
      old.slice(0, 2),
      old.slice(2),
    );
    await rm(stored, { force: true });
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialclone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", origin],
    ] as const) {
      run(repo, ["config", key, value]);
    }

    const packs = async () =>
      readdir(path.join(repo, ".git", "objects", "pack"));
    const packsBefore = await packs();

    const trend = collectRatchetTrend(createGitReader(repo), "baseline.json");

    // Git stores what it fetches in a new pack.
    assert.deepEqual(await packs(), packsBefore);
    assert.deepEqual(
      trend.map((point) => point.entryCount),
      [1],
    );
    assert.equal(existsSync(stored), false);
  });

  it.skipIf(process.platform === "win32")(
    "does not start a diff program or a converter for a diff",
    async () => {
      const ran = path.join(root, "program-ran");
      const script = await markerScript(ran);
      await writeFile(
        path.join(repo, ".git", "info", "attributes"),
        "marker.txt diff=named\n",
      );
      await writeFile(path.join(repo, "marker.txt"), "changed\n");
      run(repo, ["commit", "-q", "-a", "-m", "change marker"]);

      for (const key of ["diff.external", "diff.named.textconv"]) {
        run(repo, ["config", key, script]);

        const diff = git(repo, ["diff", "HEAD~1", "HEAD"]);
        const shown = git(repo, ["show", "HEAD"]);

        assert.equal(existsSync(ran), false);
        assert.match(diff ?? "", /^\+changed$/m);
        assert.match(shown ?? "", /^\+changed$/m);
        run(repo, ["config", "--unset", key]);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves a folder inside another owner's checkout to git's ownership check",
    async () => {
      const folder = path.join(repo, "folder");
      await mkdir(folder);
      // A stand-in that has the real git treat every owner as someone else.
      const real = execFileSync("/bin/sh", ["-c", "command -v git"], {
        encoding: "utf8",
      }).trim();
      const bin = path.join(root, "bin");
      await mkdir(bin);
      await writeFile(
        path.join(bin, "git"),
        `#!/bin/sh\nGIT_TEST_ASSUME_DIFFERENT_OWNER=1 exec '${real}' "$@"\n`,
      );
      await chmod(path.join(bin, "git"), 0o755);
      vi.stubEnv("PATH", bin);

      assert.equal(git(repo, ["rev-parse", "HEAD"])?.trim(), commit);
      assert.equal(git(folder, ["rev-parse", "HEAD"]), null);
    },
  );

  it.skipIf(process.platform === "win32")(
    "passes the real path of a linked repository to safe.directory",
    async () => {
      const link = path.join(root, "link");
      await symlink(repo, link);
      const { argv } = await record(link);

      assert.ok(argv.includes(`safe.directory=${realpathSync.native(repo)}`));
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not start the repository's ssh program for a command that contacts a remote",
    async () => {
      const ran = path.join(root, "program-ran");
      const script = await markerScript(ran);
      for (const [key, value] of [
        ["remote.origin.url", "ssh://example.invalid/repo.git"],
        ["core.sshCommand", script],
        ["protocol.ssh.allow", "always"],
      ] as const) {
        run(repo, ["config", key, value]);
      }

      const listed = git(repo, ["ls-remote", "origin"]);

      assert.equal(existsSync(ran), false);
      assert.equal(listed, null);
    },
  );

  it("a parent GIT_DIR does not redirect the read", async () => {
    const other = path.join(root, "other");
    run(root, ["init", "-q", "-b", "main", other]);
    run(other, ["commit", "-q", "--allow-empty", "-m", "other"]);
    vi.stubEnv("GIT_DIR", path.join(other, ".git"));
    // A count git cannot parse: a read that inherited it would fail.
    vi.stubEnv("GIT_CONFIG_COUNT", "invalid");

    const rows = createGitReader(repo).logFollow("marker.txt");

    assert.deepEqual(
      rows.map((row) => row.hash),
      [commit],
    );
  });

  /** What a stand-in `git` receives from one `git()` call on `directory`. */
  async function record(
    directory: string,
    extra?: NodeJS.ProcessEnv,
  ): Promise<{ argv: string[]; seen: string[] }> {
    const bin = path.join(root, "bin");
    const argvFile = path.join(root, "argv");
    const envFile = path.join(root, "env");
    await mkdir(bin);
    await writeFile(
      path.join(bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\n/usr/bin/env > '${envFile}'\n`,
    );
    await chmod(path.join(bin, "git"), 0o755);
    // The stand-in needs nothing else from the search path.
    vi.stubEnv("PATH", bin);

    git(directory, ["rev-parse", "HEAD"], extra);

    return {
      argv: (await readFile(argvFile, "utf8")).split("\n"),
      seen: (await readFile(envFile, "utf8")).split("\n"),
    };
  }

  it.skipIf(process.platform === "win32")(
    "passes the repository to safe.directory and does not read a global config",
    async () => {
      const { argv, seen } = await record(repo, {
        GIT_NO_LAZY_FETCH: "0",
        GIT_DIR: "elsewhere",
        GIT_SSH_COMMAND: "elsewhere",
        GIT_ALLOW_PROTOCOL: "ext",
        GIT_TRACE: "elsewhere",
      });

      assert.equal(argv[0], "--no-pager");
      assert.ok(argv.includes(`safe.directory=${realpathSync.native(repo)}`));
      assert.ok(argv.includes("safe.bareRepository=explicit"));
      assert.ok(argv.includes("log.showSignature=false"));
      assert.ok(argv.includes("core.sshCommand=false"));
      assert.ok(argv.includes("protocol.allow=never"));
      assert.ok(seen.includes("GIT_ALLOW_PROTOCOL="));
      assert.ok(!argv.some((arg) => arg.includes("git-log")));
      assert.ok(!seen.some((line) => line.startsWith("HOME=")));
      assert.ok(seen.includes("GIT_CONFIG_GLOBAL=/dev/null"));
      assert.ok(seen.includes("GIT_NO_LAZY_FETCH=1"));
      for (const name of ["GIT_DIR", "GIT_SSH_COMMAND", "GIT_TRACE"]) {
        assert.ok(!seen.some((line) => line.startsWith(`${name}=`)));
      }
    },
  );
});
