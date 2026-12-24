/**
 * `hexagen ontology plan` from the BUILT CLI in a published layout. The JSON
 * shape below is what a consumer may rely on.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import { z } from "zod";
import {
  assertBuiltArtifactsPresent,
  cleanupFixture,
  createPublishedLayoutFixture,
  describeResult,
  runHexagen,
  VALID_MANIFEST,
  type ContractFixture,
} from "../helpers/published-layout.js";

const MANIFEST = `${VALID_MANIFEST}ontology:
  source: .architecture/ontology.yaml
  out_dir: packages/shared/src/generated
`;
const ONTOLOGY = `schema_version: "1.0"
access:
  roles:
    owner: [general]
entities:
  - name: Customer
    bounded_context: shared
    sensitivity_group: general
    identity_keys: []
    provenance: [seed]
    properties:
      id: { type: uuid }
      email: { type: string }
links: []
kinetic_actions: []
`;

const kind = z.enum(["added", "modified", "removed"]);
const list = <T extends z.ZodRawShape>(shape: T) =>
  z.array(z.object(shape).strict());
const PLAN = z
  .object({
    schema_version: z.literal("1.0"),
    status: z.enum(["unchanged", "changed"]),
    artefacts: list({ path: z.string(), kind }),
    rls_policies: list({ policy_name: z.string(), table: z.string(), kind }),
    mcp_tools: list({
      name: z.string(),
      tool_kind: z.enum(["read", "kinetic"]),
      kind,
    }),
    kinetic_actions: list({ name: z.string(), kind }),
    certified_elements: list({
      element_kind: z.enum(["entity", "property", "link", "kinetic_action"]),
      name: z.string(),
      status_before: z.literal("certified"),
      reason: z.enum(["changed", "removed"]),
    }),
    consequences: list({
      kind: z.enum([
        "widened_access_group",
        "new_destructive_migration",
        "approval_gate_removed",
      ]),
      subject: z.string(),
      detail: z.string(),
    }),
  })
  .strict();

/** Fails the process, loudly, when anything tries to reach the network. */
const NO_NETWORK = `import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";
const refuse = () => {
  process.stderr.write("network used\\n");
  process.exit(70);
};
net.Socket.prototype.connect = refuse;
net.Server.prototype.listen = refuse;
dgram.createSocket = refuse;
dns.lookup = refuse;
`;

describe("hexagen ontology plan (built CLI)", () => {
  let fix: ContractFixture;
  const source = () => path.join(fix.root, ".architecture", "ontology.yaml");

  beforeAll(async () => {
    await assertBuiltArtifactsPresent();
    fix = await createPublishedLayoutFixture(MANIFEST, "hexagen-plan-cli-");
    await fs.writeFile(source(), ONTOLOGY);
    await fs.writeFile(path.join(fix.root, "old.yaml"), ONTOLOGY);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: fix.root, env, timeout: 30_000 });
    git("init", "-q");
    git("add", ".architecture");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "one",
    );
    await fs.writeFile(
      source(),
      ONTOLOGY.replace(
        "links: []",
        `  - name: Order
    bounded_context: shared
    sensitivity_group: general
    identity_keys: []
    provenance: [seed]
    properties:
      id: { type: uuid }
links: []`,
      ),
    );
  }, 120_000);
  afterAll(() => cleanupFixture(fix.root));

  it("--json matches its schema and prints the same bytes twice", async () => {
    const args = ["ontology", "plan", "--from-ref", "HEAD", "--json"];
    const first = await runHexagen(fix, args);
    assert.equal(first.code, 0, describeResult(first));
    const plan = PLAN.parse(JSON.parse(first.stdout));
    assert.equal(plan.status, "changed");
    assert.ok(plan.rls_policies.some((policy) => policy.table === "order"));
    const again = await runHexagen(fix, args);
    assert.equal(again.stdout, first.stdout);
  });

  it("the command opens no socket", async () => {
    const preload = path.join(fix.root, "no-network.mjs");
    await fs.writeFile(preload, NO_NETWORK);
    const before = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--import ${pathToFileURL(preload).href}`;
    try {
      for (const from of [
        ["--from-ref", "HEAD"],
        ["--from-file", "old.yaml"],
      ]) {
        const result = await runHexagen(fix, ["ontology", "plan", ...from]);
        assert.equal(result.code, 0, describeResult(result));
        assert.match(result.stdout, /add table order/);
      }
    } finally {
      if (before === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = before;
    }
  });

  const environment = (): NodeJS.ProcessEnv =>
    Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );

  it("--json is one line", async () => {
    const result = await runHexagen(fix, [
      "ontology",
      "plan",
      "--from-ref",
      "HEAD",
      "--json",
    ]);
    assert.equal(result.stdout.trimEnd().split("\n").length, 1);
  });

  // Git sets GIT_DIR itself for a hook of a linked worktree.
  it("a pre-commit hook of a linked worktree plans its own folder", async () => {
    const top = await fs.mkdtemp(path.join(fix.root, "hooked-"));
    const env = environment();
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd, env, timeout: 60_000, stdio: "pipe" },
      );
    const main = path.join(top, "main");
    const project = async (folder: string, ontology: string) => {
      await fs.mkdir(path.join(folder, ".architecture"), { recursive: true });
      await fs.writeFile(
        path.join(folder, ".architecture", "manifest.yaml"),
        MANIFEST,
      );
      await fs.writeFile(
        path.join(folder, ".architecture", "ontology.yaml"),
        ontology,
      );
    };
    await project(main, ONTOLOGY);
    await project(path.join(main, "sub"), ONTOLOGY);
    git(top, "init", "-q", "main");
    git(main, "add", "-A");
    git(main, "commit", "-qm", "one");
    const linked = path.join(top, "linked");
    git(main, "worktree", "add", "-q", linked);
    const posix = (file: string) => `"${file.replaceAll("\\", "/")}"`;
    await fs.writeFile(
      path.join(main, ".git", "hooks", "pre-commit"),
      `#!/bin/sh
cd sub && ${posix(process.execPath)} ${posix(fix.cli)} ontology plan --from-ref HEAD > ${posix(path.join(top, "said"))} 2>&1
echo "$? \${GIT_DIR:+set}" > ${posix(path.join(top, "code"))}
`,
      { mode: 0o755 },
    );
    await project(
      path.join(linked, "sub"),
      ONTOLOGY.replace("      email: { type: string }\n", ""),
    );
    git(linked, "commit", "-qam", "two");
    const code = await fs.readFile(path.join(top, "code"), "utf8");
    const said = await fs.readFile(path.join(top, "said"), "utf8");
    assert.equal(code.trim(), "1 set", said);
    assert.match(said, /drop column customer\.email/);
  }, 120_000);

  /** Run `plan` and report how the process ended and what it left behind. */
  async function stopped(
    args: string[],
    env: NodeJS.ProcessEnv,
    started: (child: ChildProcess) => Promise<void> = async () => {},
  ) {
    const temporary = await fs.mkdtemp(path.join(fix.root, "temporary-"));
    const child = spawn(
      process.execPath,
      [...args, fix.cli, "ontology", "plan", "--from-ref", "HEAD"],
      {
        cwd: fix.root,
        env: { ...environment(), ...env, TMPDIR: temporary },
        stdio: "ignore",
      },
    );
    const ended = new Promise<NodeJS.Signals | null>((resolve) =>
      child.on("exit", (_code, signal) => resolve(signal)),
    );
    await started(child);
    return { signal: await ended, left: await fs.readdir(temporary) };
  }

  // Windows has no signals to send.
  describe.skipIf(process.platform === "win32")("a stop signal", () => {
    it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
      "%s while the folder exists removes it and ends the process",
      async (signal) => {
        const preload = path.join(fix.root, `stop-${signal}.mjs`);
        // Sent when the loader reads from the folder, which then waits.
        await fs.writeFile(
          preload,
          `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFile;
fs.readFile = async (file, ...rest) => {
  if (String(file).includes("hexagen-plan-")) {
    process.kill(process.pid, "${signal}");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return read(file, ...rest);
};
syncBuiltinESMExports();
`,
        );
        const result = await stopped(
          ["--import", pathToFileURL(preload).href],
          {},
        );
        assert.deepEqual(result, { signal, left: [] });
      },
    );

    it("during a slow git leaves no folder", async () => {
      const programs = await fs.mkdtemp(path.join(fix.root, "programs-"));
      const real = execFileSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
      }).trim();
      const marker = path.join(programs, "called");
      await fs.writeFile(
        path.join(programs, "git"),
        `#!/bin/sh\n: > "${marker}"\nsleep 2\nexec "${real}" "$@"\n`,
        { mode: 0o755 },
      );
      const result = await stopped(
        [],
        { PATH: `${programs}${path.delimiter}${process.env.PATH}` },
        async (child) => {
          for (let i = 0; i < 1500; i += 1) {
            if (await fs.stat(marker).catch(() => null)) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          child.kill("SIGTERM");
        },
      );
      assert.deepEqual(result, { signal: "SIGTERM", left: [] });
    });
  });

  it("says it never connects to a database", async () => {
    const help = await runHexagen(fix, ["ontology", "plan", "--help"]);
    assert.equal(help.code, 0, describeResult(help));
    const text = help.stdout.replace(/\s+/g, " ");
    assert.match(text, /changes nothing in the project/);
    assert.match(text, /never connects to a database/);
    assert.match(text, /--from-file[^-].*today's manifest/);
  });

  it.each([
    [["--from-ref", "HEAD", "--from-file", "old.yaml"]],
    [[]],
    [["--out", "x"]],
  ])("a usage error exits 2: %j", async (args) => {
    const result = await runHexagen(fix, ["ontology", "plan", ...args]);
    assert.equal(result.code, 2, describeResult(result));
    assert.equal(result.stdout, "");
  });
});
