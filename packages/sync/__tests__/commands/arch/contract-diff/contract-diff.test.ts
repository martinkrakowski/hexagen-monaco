import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  renderContractDiff,
  runContractDiff,
  toContractDiffJson,
  type ContractDiffOutcome,
} from "../../../../src/commands/arch/contract-diff/index.js";

const INDEX = `version: "2.0"
description: Split manifest
system: acme-app
scope: acme
architecture: modular-monolith
bounded_contexts:
  - name: billing
    type: core
    file: contexts/billing/context.yaml
`;
const CONTEXT = (port: string): string => `name: billing
type: core
description: Billing
layers:
  application:
    ports:
      in: [${port}]
`;
const SERVICE = "packages/billing/src/service.ts";

let repo: string;
let root: string;

async function put(rel: string, text: string): Promise<void> {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}
function git(...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@example.test", "-c", "user.name=t", ...args],
    { cwd: repo, encoding: "utf8", stdio: "pipe" },
  );
}
function commitAll(message: string): void {
  git("add", "-A");
  git("commit", "-q", "-m", message);
}
const run = (ref = "main"): Promise<ContractDiffOutcome> =>
  runContractDiff(root, ref);

// The project sits in a subfolder of the repository, so a path that is relative
// to the wrong one of the two shows up in every test.
beforeEach(async () => {
  repo = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-contract-diff-")),
  );
  root = path.join(repo, "project");
  await put(".architecture/manifest.yaml", INDEX);
  await put(".architecture/contexts/billing/context.yaml", CONTEXT("Pay"));
  await put("package.json", '{"private":true,"workspaces":["packages/*"]}');
  await put("packages/billing/package.json", '{"name":"@acme/billing"}');
  await put(SERVICE, "export function f(): number { return 1; }\n");
  git("init", "-q", "-b", "main");
  commitAll("base");
  git("checkout", "-q", "-b", "work");
});
afterEach(() => fs.rm(repo, { recursive: true, force: true }));

describe("runContractDiff", () => {
  it("a changed body is implementation only, committed or not", async () => {
    expect(await run()).toMatchObject({ exitCode: 0, filesChanged: 0 });
    await put(SERVICE, "export function f(): number { return 2; }\n");
    expect(await run()).toMatchObject({
      status: "implementation-only",
      exitCode: 0,
      filesChanged: 1,
    });
    commitAll("body");
    expect(await run()).toMatchObject({ exitCode: 0, filesChanged: 1 });
  });

  it("names a port changed in a split manifest", async () => {
    await put(".architecture/contexts/billing/context.yaml", CONTEXT("Charge"));
    const outcome = await run();
    expect(outcome.exitCode).toBe(1);
    expect(outcome.changes?.map((c) => c.detail)).toEqual([
      "changed",
      "in-port billing/Pay removed in the manifest",
      "in-port billing/Charge added in the manifest",
    ]);
  });

  it("sees an untracked port file, a deleted source and a renamed one", async () => {
    const port = "packages/billing/src/application/ports/in/pay.in-port.ts";
    await put(port, "export interface PayPort {}\n");
    expect((await run()).changes).toEqual([
      { area: "in-port", file: port, detail: "added" },
    ]);
    await fs.rm(path.join(root, port));
    git("mv", `project/${SERVICE}`, "project/packages/billing/src/moved.ts");
    expect((await run()).changes).toEqual([
      expect.objectContaining({ area: "public-exports", file: SERVICE }),
    ]);
  });

  it("leaves out what landed on the target branch in the meantime", async () => {
    git("checkout", "-q", "main");
    await put(SERVICE, "export function f(): string { return ''; }\n");
    commitAll("main moves on");
    git("checkout", "-q", "work");
    expect(await run()).toMatchObject({ exitCode: 0, filesChanged: 0 });
  });

  it("cannot run on an unknown ref or a manifest that does not load on either side", async () => {
    for (const ref of ["nowhere", "--all"]) {
      expect(await run(ref)).toMatchObject({
        status: "could-not-run",
        exitCode: 2,
      });
    }
    await put(".architecture/contexts/billing/context.yaml", "name: [");
    expect((await run()).exitCode).toBe(2);
    commitAll("broken");
    await put(".architecture/contexts/billing/context.yaml", CONTEXT("Pay"));
    expect((await run("HEAD")).exitCode).toBe(2);
  });
});

describe("output", () => {
  it("one JSON line; a run that could not happen never reads as implementation only", async () => {
    const line = toContractDiffJson(await run());
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toMatchObject({
      schemaVersion: 1,
      command: "arch diff",
      status: "implementation-only",
      changesContract: false,
      changes: [],
    });
    const failed = await run("nowhere");
    expect(JSON.parse(toContractDiffJson(failed))).toMatchObject({
      status: "could-not-run",
      changesContract: true,
      changes: null,
    });
    expect(renderContractDiff(failed)).toContain(
      "treat it as changing a contract",
    );
  });
});
