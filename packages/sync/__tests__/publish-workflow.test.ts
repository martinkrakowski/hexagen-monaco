import { afterAll, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

/**
 * publish.yml and its scripts, run against throwaway folders with a fake `npm`
 * and a fake `gh`. Nothing here reaches a registry or GitHub. The inline shell
 * is taken from the workflow file itself, so these tests run what CI runs.
 *
 * Suites that execute a script or shell are skipped on Windows: the workflow
 * runs on Linux, and the fakes are shebang scripts. The wiring suite reads the
 * YAML only and runs everywhere.
 */

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const SCRIPTS = path.join(REPO_ROOT, "scripts/ci");
const posixOnly = describe.skipIf(process.platform === "win32");

type Step = {
  id?: string;
  name: string;
  if?: string;
  "continue-on-error"?: boolean;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  shell?: string;
  with?: Record<string, unknown>;
};
type Job = {
  if?: string;
  needs?: string;
  environment?: string;
  permissions: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
};
// A Windows checkout may end lines with CRLF.
const workflow = yaml.load(
  fs
    .readFileSync(path.join(REPO_ROOT, ".github/workflows/publish.yml"), "utf8")
    .replace(/\r\n/g, "\n"),
) as {
  on: object;
  permissions: object;
  concurrency: object;
  jobs: Record<string, Job>;
};

function runBlock(job: string, stepName: string): string {
  const step = workflow.jobs[job].steps.find((s) => s.name === stepName);
  assert.ok(step?.run, `no run step "${stepName}" in job ${job}`);
  return step.run;
}

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publish-workflow-"));
  temps.push(dir);
  return dir;
}

function write(root: string, file: string, content: string, mode = 0o644) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, { mode });
}

function run(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: "",
      GITHUB_STEP_SUMMARY: "",
      ...env,
    },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

const bash = (script: string, cwd: string, env: Record<string, string>) =>
  run("bash", ["-eo", "pipefail", "-c", script], cwd, env);

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

posixOnly("check-release-ref.sh", () => {
  let repo: string;
  let inMain: string;
  let outside: string;
  beforeAll(() => {
    repo = tempDir();
    for (const dir of ["packages/sync", "tools/arch-linter"]) {
      write(repo, `${dir}/package.json`, `{"version":"1.2.3"}`);
    }
    git(repo, "init", "--quiet", "--initial-branch=main");
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "-m", "in main");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    inMain = git(repo, "rev-parse", "HEAD");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "outside main");
    outside = git(repo, "rev-parse", "HEAD");
  });

  const check = (commit: string, event: string, type: string, name: string) => {
    git(repo, "checkout", "--quiet", commit);
    return run("bash", [path.join(SCRIPTS, "check-release-ref.sh")], repo, {
      EVENT_NAME: event,
      REF_TYPE: type,
      REF_NAME: name,
    });
  };

  it("accepts a matching tag on a commit in origin/main", () => {
    assert.equal(check(inMain, "push", "tag", "v1.2.3").status, 0);
  });

  it("refuses a commit that is not in origin/main", () => {
    const result = check(outside, "push", "tag", "v1.2.3");
    assert.equal(result.status, 1);
    assert.match(result.output, /not in origin\/main/);
  });

  it("refuses a tag that does not name the package version", () => {
    assert.equal(check(inMain, "push", "tag", "v1.2.4").status, 1);
  });

  it("refuses a branch push", () => {
    // Named like the version tag, so only the ref type can refuse it.
    const result = check(inMain, "push", "branch", "v1.2.3");
    assert.equal(result.status, 1);
    assert.match(result.output, /got push on branch v1\.2\.3/);
  });

  it("lets a manual run build a branch outside main", () => {
    assert.equal(
      check(outside, "workflow_dispatch", "branch", "topic").status,
      0,
    );
  });
});

/** A fixture repository with both packages staged and the real scripts. */
function stagedRepo(version: string, extraSyncFile?: string): string {
  const repo = tempDir();
  for (const script of ["pack-release.mjs", "publish-tarballs.mjs"]) {
    write(
      repo,
      `scripts/ci/${script}`,
      fs.readFileSync(path.join(SCRIPTS, script), "utf8"),
    );
  }
  write(
    repo,
    "scripts/ci/publish-files.json",
    JSON.stringify({
      "@hexagen-monaco/sync": {
        files: ["package.json", "dist/cli.js"],
        declarationsOf: "src",
        copiesOf: { "dist/templates/": "templates" },
      },
      "@hexagen-monaco/arch-linter": {
        files: ["package.json", "dist/cli.js"],
      },
    }),
  );
  write(repo, "src/a.ts", "");
  write(repo, "templates/x/file.txt", "x");
  git(repo, "init", "--quiet");
  git(repo, "add", "src", "templates");

  for (const [dir, name] of [
    ["sync", "@hexagen-monaco/sync"],
    ["arch", "@hexagen-monaco/arch-linter"],
  ]) {
    write(
      repo,
      `${dir}/publish/package.json`,
      JSON.stringify({ name, version }),
    );
    write(repo, `${dir}/publish/dist/cli.js`, `// ${name}`);
  }
  write(repo, "sync/publish/dist/a.d.ts", "");
  write(repo, "sync/publish/dist/templates/x/file.txt", "x");
  if (extraSyncFile) write(repo, `sync/publish/${extraSyncFile}`, "extra");
  return repo;
}

function pack(repo: string) {
  const out = path.join(repo, "runner-temp/release");
  const outputs = path.join(repo, "outputs");
  const result = run(
    "node",
    ["scripts/ci/pack-release.mjs", out, "arch", "sync"],
    repo,
    { GITHUB_OUTPUT: outputs },
  );
  const sums =
    result.status === 0
      ? fs.readFileSync(outputs, "utf8").match(/sums_sha256=(\w+)/)![1]
      : "";
  return { ...result, out, sums };
}

posixOnly("pack-release.mjs", () => {
  it("packs listed, declared and copied files and writes the sums", () => {
    const packed = pack(stagedRepo("1.2.3"));
    assert.equal(packed.status, 0, packed.output);
    assert.deepEqual(fs.readdirSync(packed.out).sort(), [
      "SHA256SUMS",
      "hexagen-monaco-arch-linter-1.2.3.tgz",
      "hexagen-monaco-sync-1.2.3.tgz",
      "publish-tarballs.mjs",
    ]);
    const contents = (tarball: string) =>
      execFileSync("tar", ["-tzf", path.join(packed.out, tarball)], {
        encoding: "utf8",
      })
        .split("\n")
        .filter(Boolean)
        .sort();
    assert.deepEqual(contents("hexagen-monaco-sync-1.2.3.tgz"), [
      "package/dist/a.d.ts",
      "package/dist/cli.js",
      "package/dist/templates/x/file.txt",
      "package/package.json",
    ]);
    assert.deepEqual(contents("hexagen-monaco-arch-linter-1.2.3.tgz"), [
      "package/dist/cli.js",
      "package/package.json",
    ]);
  });

  for (const [gone, message] of [
    ["dist/a.d.ts", "missing: all declarations of src"],
    [
      "dist/templates",
      "missing: all copies of templates under dist/templates/",
    ],
  ]) {
    it(`refuses a tarball with nothing from a rule: ${gone}`, () => {
      const repo = stagedRepo("1.2.3");
      fs.rmSync(path.join(repo, "sync/publish", gone), { recursive: true });
      const packed = pack(repo);
      assert.equal(packed.status, 1);
      assert.ok(packed.output.includes(message), packed.output);
    });
  }

  for (const extra of [
    "dist/extra.js",
    "dist/untracked.d.ts",
    "dist/templates/x/untracked.txt",
  ]) {
    it(`refuses an extra file in a tarball: ${extra}`, () => {
      const packed = pack(stagedRepo("1.2.3", extra));
      assert.equal(packed.status, 1);
      assert.ok(packed.output.includes(`not allowed: ${extra}`), packed.output);
    });
  }

  it("refuses a tarball without a listed file", () => {
    const repo = stagedRepo("1.2.3");
    fs.rmSync(path.join(repo, "arch/publish/dist/cli.js"));
    const packed = pack(repo);
    assert.equal(packed.status, 1);
    assert.match(packed.output, /missing: dist\/cli\.js/);
  });
});

posixOnly("publish job: verifying the download", () => {
  const verify = (repo: string, expected: string) =>
    bash(runBlock("publish", "Verify the downloaded files"), repo, {
      RUNNER_TEMP: path.join(repo, "runner-temp"),
      EXPECTED_SHA256: expected,
    });

  const packed = () => {
    const repo = stagedRepo("1.2.3");
    return { repo, ...pack(repo) };
  };

  it("accepts the files as packed", () => {
    const { repo, sums } = packed();
    const result = verify(repo, sums);
    assert.equal(result.status, 0, result.output);
  });

  it("fails on a changed tarball", () => {
    const { repo, out, sums } = packed();
    fs.appendFileSync(path.join(out, "hexagen-monaco-sync-1.2.3.tgz"), "x");
    assert.notEqual(verify(repo, sums).status, 0);
  });

  it("fails when SHA256SUMS itself was rewritten to match", () => {
    const { repo, out, sums } = packed();
    const script = path.join(out, "publish-tarballs.mjs");
    const before = fs.readFileSync(script);
    fs.appendFileSync(script, "// changed");
    const hash = (data: Buffer) =>
      crypto.createHash("sha256").update(data).digest("hex");
    const file = path.join(out, "SHA256SUMS");
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf8")
        .replace(hash(before), hash(fs.readFileSync(script))),
    );
    const result = verify(repo, sums);
    assert.notEqual(result.status, 0);
    assert.match(result.output, /not the file the build job hashed/);
  });

  for (const unlisted of ["extra.js", ".npmrc", "nested/file"]) {
    it(`fails on a downloaded file the sums do not list: ${unlisted}`, () => {
      const { repo, out, sums } = packed();
      write(out, unlisted, "");
      const result = verify(repo, sums);
      assert.notEqual(result.status, 0);
      assert.match(result.output, /not listed in SHA256SUMS/);
    });
  }

  it("fails on a downloaded name that contains a newline", () => {
    const { repo, out, sums } = packed();
    write(out, "publish-tarballs.mjs\nextra", "");
    assert.notEqual(verify(repo, sums).status, 0);
  });

  it("fails when the build job reported no hash", () => {
    assert.notEqual(verify(packed().repo, "").status, 0);
  });
});

/**
 * `npm view` answers from NPM_STATE ({ "<spec>": integrity | { code } }, absent
 * means E404); `npm publish` is only recorded.
 */
const FAKE_NPM = `#!/usr/bin/env node
const fs = require("node:fs");
const [command, ...args] = process.argv.slice(2);
if (command === "publish") {
  fs.appendFileSync(process.env.NPM_LOG, args.join(" ") + "\\n");
  process.exit(0);
}
const answer = JSON.parse(process.env.NPM_STATE)[args[0]] ?? { code: "E404" };
console.log(JSON.stringify(typeof answer === "string" ? answer : { error: answer }));
process.exit(typeof answer === "string" ? 0 : 1);
`;

posixOnly("publish-tarballs.mjs", () => {
  const SYNC = "@hexagen-monaco/sync";
  const ARCH = "@hexagen-monaco/arch-linter";

  function release(version: string) {
    const repo = stagedRepo(version);
    const { out, output, status } = pack(repo);
    assert.equal(status, 0, output);
    write(repo, "bin/npm", FAKE_NPM, 0o755);
    const integrity = (file: string) =>
      "sha512-" +
      crypto
        .createHash("sha512")
        .update(fs.readFileSync(path.join(out, file)))
        .digest("base64");
    const log = path.join(repo, "npm.log");

    return {
      sync: integrity(`hexagen-monaco-sync-${version}.tgz`),
      arch: integrity(`hexagen-monaco-arch-linter-${version}.tgz`),
      publish(state: object, tag = `v${version}`) {
        fs.writeFileSync(log, "");
        const result = run(
          "node",
          [path.join(out, "publish-tarballs.mjs"), out],
          repo,
          {
            PATH: `${path.join(repo, "bin")}${path.delimiter}${process.env.PATH}`,
            NPM_LOG: log,
            NPM_STATE: JSON.stringify(state),
            RELEASE_TAG: tag,
          },
        );
        const published = fs.readFileSync(log, "utf8").split("\n");
        return { ...result, published: published.filter(Boolean) };
      },
    };
  }

  const flags = (tag: string) =>
    ` --provenance --access public --ignore-scripts --tag ${tag}`;

  it("publishes a stable version under latest, the linter first", () => {
    const result = release("1.2.3").publish({});
    assert.equal(result.status, 0, result.output);
    assert.equal(result.published.length, 2);
    assert.ok(result.published[0].includes("monaco-arch-linter-1.2.3.tgz"));
    assert.ok(result.published[1].includes("monaco-sync-1.2.3.tgz"));
    for (const line of result.published) {
      assert.ok(line.endsWith(flags("latest")), line);
    }
  });

  it("publishes a pre-release under next", () => {
    const result = release("1.2.3-rc.0").publish({});
    assert.equal(result.status, 0, result.output);
    assert.equal(result.published.length, 2, result.output);
    for (const line of result.published) {
      assert.ok(line.endsWith(flags("next")), line);
    }
  });

  it("skips a version already on npm with the same content", () => {
    const r = release("1.2.3");
    const half = r.publish({ [`${SYNC}@1.2.3`]: r.sync });
    assert.equal(half.status, 0, half.output);
    assert.equal(half.published.length, 1);
    assert.ok(half.published[0].includes("arch-linter"));

    const whole = r.publish({
      [`${SYNC}@1.2.3`]: r.sync,
      [`${ARCH}@1.2.3`]: r.arch,
    });
    assert.equal(whole.status, 0, whole.output);
    assert.deepEqual(whole.published, []);
  });

  it("publishes nothing when a version is on npm with other content", () => {
    const result = release("1.2.3").publish({
      [`${ARCH}@1.2.3`]: "sha512-other",
    });
    assert.equal(result.status, 1);
    assert.match(result.output, /other content/);
    assert.deepEqual(result.published, []);
  });

  it("publishes nothing when the lookup fails other than E404", () => {
    const result = release("1.2.3").publish({
      [`${ARCH}@1.2.3`]: { code: "ECONNREFUSED" },
    });
    assert.equal(result.status, 1);
    assert.match(result.output, /Cannot tell/);
    assert.deepEqual(result.published, []);
  });

  it("publishes nothing when the tag does not name the version", () => {
    const result = release("1.2.3").publish({}, "v1.2.4");
    assert.equal(result.status, 1);
    assert.deepEqual(result.published, []);
  });
});

posixOnly("release job", () => {
  const NOT_FOUND = `echo "release not found" >&2; exit 1`;

  function release(view: string, tag = "v1.2.3") {
    const dir = tempDir();
    write(
      dir,
      "bin/gh",
      `#!/usr/bin/env bash
if [[ "$2" == view ]]; then ${view}; fi
echo "$*" >> "$GH_LOG"
`,
      0o755,
    );
    const log = path.join(dir, "gh.log");
    fs.writeFileSync(log, "");
    const result = bash(
      runBlock("release", "Create the release unless it exists"),
      dir,
      {
        PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`,
        GH_LOG: log,
        TAG: tag,
      },
    );
    return { ...result, calls: fs.readFileSync(log, "utf8") };
  }

  it("marks a release of a pre-release version", () => {
    const result = release(NOT_FOUND, "v1.2.3-rc.0");
    assert.equal(result.status, 0, result.output);
    assert.equal(
      result.calls,
      "release create v1.2.3-rc.0 --verify-tag --generate-notes --prerelease\n",
    );
  });

  it("creates a missing release for a stable version", () => {
    const result = release(NOT_FOUND);
    assert.equal(result.status, 0, result.output);
    assert.equal(
      result.calls,
      "release create v1.2.3 --verify-tag --generate-notes\n",
    );
  });

  it("skips an existing release", () => {
    const result = release("exit 0");
    assert.equal(result.status, 0);
    assert.equal(result.calls, "");
  });

  it("fails on any other lookup error", () => {
    const result = release(`echo "HTTP 502" >&2; exit 1`);
    assert.equal(result.status, 1);
    assert.equal(result.calls, "");
  });
});

describe("publish.yml", () => {
  const { jobs } = workflow;
  const TAG_PUSH =
    "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')";
  const step = (job: string, name: string): Step => {
    const found = jobs[job].steps.find((s) => s.name === name);
    assert.ok(found, `no step "${name}" in job ${job}`);
    return found;
  };
  const action = (job: string, name: string): Step => {
    const found = jobs[job].steps.filter((s) => s.uses?.startsWith(`${name}@`));
    assert.equal(found.length, 1, `${name} in job ${job}`);
    return found[0];
  };

  it("runs on v* tag pushes and on manual runs without inputs", () => {
    assert.deepEqual(workflow.on, {
      push: { tags: ["v*"] },
      workflow_dispatch: null,
    });
  });

  it("keeps manual runs out of the tag runs' concurrency group", () => {
    assert.deepEqual(workflow.concurrency, {
      group:
        "${{ github.event_name == 'push' && 'publish' || format('publish-manual-{0}', github.ref) }}",
      "cancel-in-progress": false,
    });
  });

  it("grants each job only its own permission", () => {
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(Object.keys(jobs), ["build", "publish", "release"]);
    assert.deepEqual(jobs.build.permissions, { contents: "read" });
    assert.deepEqual(jobs.publish.permissions, { "id-token": "write" });
    assert.deepEqual(jobs.release.permissions, { contents: "write" });
    assert.equal(jobs.publish.environment, "npm-publish");
  });

  it("publishes and releases only on a pushed v* tag", () => {
    assert.equal(jobs.publish.if, TAG_PUSH);
    assert.equal(jobs.release.if, TAG_PUSH);
    assert.equal(jobs.publish.needs, "build");
    assert.equal(jobs.release.needs, "publish");
  });

  it("checks out the tag with full history and keeps no credentials", () => {
    assert.deepEqual(action("build", "actions/checkout").with, {
      "fetch-depth": 0,
      "persist-credentials": false,
    });
  });

  it("uses no secret and lets no job or step fail quietly", () => {
    const parsed = JSON.stringify(workflow);
    assert.doesNotMatch(parsed, /\bsecrets\b/);
    assert.doesNotMatch(parsed, /"continue-on-error"/);
  });

  it("runs exactly these publish steps, in order", () => {
    const VERIFY = "Verify the downloaded files";
    // The verify script is pinned too, comments aside.
    const commands = (script = "") =>
      script
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
    const steps = jobs.publish.steps.map((s) =>
      s.name === VERIFY ? { ...s, run: commands(s.run) } : s,
    );
    assert.deepEqual(steps, [
      {
        name: "Setup Node.js",
        uses: "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444",
        with: {
          "node-version": "24.18.0",
          "registry-url": "https://registry.npmjs.org",
          "package-manager-cache": false,
        },
      },
      {
        name: "Download the tarballs",
        uses: "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
        with: { name: "release", path: "${{ runner.temp }}/release" },
      },
      {
        name: VERIFY,
        shell: "bash",
        env: { EXPECTED_SHA256: "${{ needs.build.outputs.sums_sha256 }}" },
        run: commands(String.raw`
          cd "$RUNNER_TEMP/release"
          if [[ -z "$EXPECTED_SHA256" ]] || ! echo "$EXPECTED_SHA256  SHA256SUMS" | sha256sum -c -; then
            echo "::error::SHA256SUMS is not the file the build job hashed ('$EXPECTED_SHA256')"
            exit 1
          fi
          sha256sum -c SHA256SUMS
          grep -q '  publish-tarballs.mjs$' SHA256SUMS
          for file in * .[!.]* ..?*; do
            [[ -e "$file" || -L "$file" ]] || continue
            [[ "$file" != *$'\n'* ]] || exit 1
            if [[ "$file" != SHA256SUMS ]] && ! cut -c 67- SHA256SUMS | grep -qxF -- "$file"; then
              echo "::error::Downloaded file is not listed in SHA256SUMS: $file"
              exit 1
            fi
          done
        `),
      },
      {
        name: "Publish",
        env: { RELEASE_TAG: "${{ github.ref_name }}" },
        run: 'node "$RUNNER_TEMP/release/publish-tarballs.mjs" "$RUNNER_TEMP/release"',
      },
    ]);
  });

  it("runs the ref check, install, every gate and the pack, in order", () => {
    const verify = "node scripts/verify-publish-test-scope.js";
    const roots = "packages/sync tools/arch-linter";
    const expected: [string, string | RegExp][] = [
      ["Verify the release ref", "bash scripts/ci/check-release-ref.sh"],
      ["Install Dependencies", /yarn install --immutable/],
      ["Build All Packages", "yarn turbo run build"],
      ["TypeCheck All Packages", "yarn turbo run typecheck"],
      [
        "TypeCheck Test Sources (publish closure)",
        `${verify} --task typecheck:test ${roots}`,
      ],
      ["Test Published Closure (release gate)", `${verify} ${roots}`],
      [
        "Test Sync Contract Suite (release gate)",
        `${verify} ${roots} --task test:contract`,
      ],
      [
        "Stage @hexagen-monaco/sync",
        "node scripts/prepare-publish-package.js packages/sync",
      ],
      [
        "Stage @hexagen-monaco/arch-linter",
        "node scripts/prepare-publish-package.js tools/arch-linter",
      ],
      [
        "Verify staged manifests are consumer-installable",
        /grep -qE '@hexagen\/\|workspace:'[\s\S]*exit 1/,
      ],
      [
        "Pack and check the tarballs",
        // Publish order: the linter first, because sync depends on it.
        `node scripts/ci/pack-release.mjs "$RUNNER_TEMP/release" tools/arch-linter packages/sync`,
      ],
    ];
    const positions = expected.map(([name, run]) => {
      const found = step("build", name);
      if (typeof run === "string") assert.equal(found.run?.trim(), run, name);
      else assert.match(found.run ?? "", run, name);
      assert.equal(found.if, undefined, name);
      assert.equal(found["continue-on-error"], undefined, name);
      return jobs.build.steps.indexOf(found);
    });
    assert.deepEqual(
      positions,
      [...positions].sort((a, b) => a - b),
    );
    assert.deepEqual(step("build", "Verify the release ref").env, {
      EVENT_NAME: "${{ github.event_name }}",
      REF_TYPE: "${{ github.ref_type }}",
      REF_NAME: "${{ github.ref_name }}",
    });
  });

  it("hands the hash of SHA256SUMS to the publish job", () => {
    assert.equal(step("build", "Pack and check the tarballs").id, "pack");
    assert.deepEqual(jobs.build.outputs, {
      sums_sha256: "${{ steps.pack.outputs.sums_sha256 }}",
    });
    assert.deepEqual(step("publish", "Verify the downloaded files").env, {
      EXPECTED_SHA256: "${{ needs.build.outputs.sums_sha256 }}",
    });
  });

  it("restores no package manager cache", () => {
    for (const job of ["build", "publish"]) {
      const setup = action(job, "actions/setup-node").with;
      assert.equal(setup?.["package-manager-cache"], false, job);
      assert.equal(setup?.cache, undefined, job);
    }
    // An exact list, so a cache action in any form is refused.
    assert.deepEqual(
      jobs.build.steps.flatMap((s) => s.uses?.split("@")[0] ?? []),
      ["actions/checkout", "actions/setup-node", "actions/upload-artifact"],
    );
  });

  it("checks out and installs nothing in the publish job", () => {
    for (const { uses, run } of jobs.publish.steps) {
      assert.doesNotMatch(uses ?? "", /checkout|cache/);
      assert.doesNotMatch(run ?? "", /\b(npm|yarn|pnpm) (i|install|ci)\b/);
    }
  });

  it("pins every action to a commit and keeps expressions out of run", () => {
    for (const s of Object.values(jobs).flatMap((job) => job.steps)) {
      if (s.uses) assert.match(s.uses, /@[0-9a-f]{40}$/);
      assert.ok(!s.run?.includes("${{"), s.name);
    }
  });
});

describe("publish-files.json", () => {
  it("names the two published packages and folders that exist", () => {
    const list = JSON.parse(
      fs.readFileSync(path.join(SCRIPTS, "publish-files.json"), "utf8"),
    ) as Record<
      string,
      { declarationsOf?: string; copiesOf?: Record<string, string> }
    >;
    assert.deepEqual(Object.keys(list).sort(), [
      "@hexagen-monaco/arch-linter",
      "@hexagen-monaco/sync",
    ]);
    const folders = Object.values(list).flatMap((rule) => [
      ...(rule.declarationsOf ? [rule.declarationsOf] : []),
      ...Object.values(rule.copiesOf ?? {}),
    ]);
    assert.ok(folders.length > 0);
    for (const folder of folders) {
      assert.ok(!folder.endsWith("/"), `trailing slash: ${folder}`);
      assert.ok(
        fs.statSync(path.join(REPO_ROOT, folder)).isDirectory(),
        folder,
      );
    }
  });
});
