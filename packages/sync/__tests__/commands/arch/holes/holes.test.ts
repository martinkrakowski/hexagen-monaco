import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CEILING_REL,
  ceilingRaised,
  parseCeiling,
} from "../../../../src/commands/arch/holes/ceiling.js";
import {
  runHoles,
  updateCeiling,
} from "../../../../src/commands/arch/holes/index.js";
import {
  renderHoles,
  toHolesJson,
} from "../../../../src/commands/arch/holes/outcome.js";

const MANIFEST = `system: acme-app
scope: acme
architecture: modular-monolith
generator:
  sync:
    layers:
      application:
        folder: src/app
bounded_contexts:
  - name: billing
    type: core
    description: Billing
`;
const STUB = "// @generated in-port stub\nexport interface PayPort {}\n";
const DONE = "export interface PayPort { pay(): void }\n";
const PORTS = "packages/billing/src/app/ports/in";

let root: string;

async function put(rel: string, text: string): Promise<void> {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}
const putCeiling = (n: number): Promise<void> =>
  put(CEILING_REL, JSON.stringify({ schemaVersion: 1, ceiling: n }));

function git(...args: string[]): void {
  execFileSync(
    "git",
    ["-c", "user.email=t@example.test", "-c", "user.name=t", ...args],
    { cwd: root, stdio: "pipe" },
  );
}
function commitAll(message: string): void {
  git("add", "-A");
  git("commit", "-q", "-m", message);
}

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-holes-")),
  );
  await put(".architecture/manifest.yaml", MANIFEST);
  await put(`${PORTS}/Pay.in-port.ts`, STUB);
  await put(`${PORTS}/Refund.in-port.ts`, STUB.replace("Pay", "Refund"));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

describe("runHoles", () => {
  it("lists holes from the configured layer folder and exits 0 when nothing refuses them", async () => {
    const outcome = await runHoles({ root });
    expect(outcome).toMatchObject({
      status: "holes",
      exitCode: 0,
      reason: null,
    });
    expect(outcome.report?.holes.map((h) => [h.file, h.name, h.line])).toEqual([
      [`${PORTS}/Pay.in-port.ts`, "PayPort", 2],
      [`${PORTS}/Refund.in-port.ts`, "RefundPort", 2],
    ]);
  });

  it("does not read tests, doubles or declaration files", async () => {
    for (const rel of [
      "__tests__/A.in-port.ts",
      "doubles/B.in-port.ts",
      "C.test.ts",
      "D.spec.ts",
      "E.d.ts",
    ]) {
      await put(`${PORTS}/${rel}`, STUB);
    }
    expect((await runHoles({ root })).report?.filesScanned).toBe(2);
  });

  it("is clean once every scaffold is implemented", async () => {
    await put(`${PORTS}/Pay.in-port.ts`, DONE);
    await put(`${PORTS}/Refund.in-port.ts`, DONE);
    expect(await runHoles({ root, strict: true })).toMatchObject({
      status: "clean",
      exitCode: 0,
    });
  });

  it("--strict refuses any hole, also one below the ceiling", async () => {
    await putCeiling(5);
    expect(await runHoles({ root, strict: true })).toMatchObject({
      status: "refused",
      exitCode: 1,
    });
  });

  it("refuses above the ceiling and accepts at it", async () => {
    await putCeiling(2);
    expect((await runHoles({ root })).exitCode).toBe(0);
    await putCeiling(1);
    expect(await runHoles({ root })).toMatchObject({
      status: "refused",
      exitCode: 1,
    });
  });

  it("could not run: no manifest, a broken one, a broken ceiling, an unparseable file, nothing to read", async () => {
    const expectCouldNotRun = async (reason: RegExp): Promise<void> => {
      const outcome = await runHoles({ root });
      expect(outcome).toMatchObject({ status: "could-not-run", exitCode: 2 });
      expect(outcome.reason).toMatch(reason);
    };
    await put(CEILING_REL, '{"schemaVersion":1,"ceiling":"many"}');
    await expectCouldNotRun(/scaffold-ceiling\.json must be/);
    await fs.rm(path.join(root, CEILING_REL));
    await put(`${PORTS}/Pay.in-port.ts`, "export interface {");
    await expectCouldNotRun(/Pay\.in-port\.ts does not parse/);
    await fs.rm(path.join(root, "packages"), { recursive: true });
    await expectCouldNotRun(/nothing was checked/);
    await put(".architecture/manifest.yaml", `${MANIFEST}bogus_key: 1\n`);
    await expectCouldNotRun(/^manifest: /);
    await fs.rm(path.join(root, ".architecture"), { recursive: true });
    await expectCouldNotRun(/no \.architecture\/manifest\.yaml/);
  });
});

describe("the ceiling only goes down", () => {
  it("--update-ceiling sets, keeps and lowers it, and refuses to raise it", async () => {
    const read = async (): Promise<number> =>
      parseCeiling(await fs.readFile(path.join(root, CEILING_REL), "utf8"), "");
    expect((await updateCeiling({ root })).exitCode).toBe(0);
    expect(await read()).toBe(2);
    await put(`${PORTS}/Pay.in-port.ts`, DONE);
    expect((await updateCeiling({ root })).exitCode).toBe(0);
    expect(await read()).toBe(1);
    await put(`${PORTS}/Pay.in-port.ts`, STUB);
    expect((await updateCeiling({ root })).exitCode).toBe(1);
    expect(await read()).toBe(1);
  });

  it("--base refuses a ceiling raised or removed by hand, against where the branch left the ref", async () => {
    git("init", "-q", "-b", "main");
    await putCeiling(4);
    commitAll("ceiling 4");
    git("checkout", "-q", "-b", "work");
    expect((await runHoles({ root, base: "main" })).exitCode).toBe(0);

    await putCeiling(5);
    expect(await runHoles({ root, base: "main" })).toMatchObject({
      status: "refused",
      exitCode: 1,
      reason: expect.stringContaining("raised from 4 to 5"),
    });
    await fs.rm(path.join(root, CEILING_REL));
    expect(await runHoles({ root, base: "main" })).toMatchObject({
      exitCode: 1,
      reason: expect.stringContaining("removed"),
    });

    // main lowers its ceiling afterwards: this branch raised nothing.
    git("checkout", "-q", "--", CEILING_REL);
    git("checkout", "-q", "main");
    await putCeiling(2);
    commitAll("ceiling 2");
    git("checkout", "-q", "work");
    expect(await runHoles({ root, base: "main" })).toMatchObject({
      exitCode: 0,
      report: { ceiling: 4, baseCeiling: 4 },
    });
  });

  it("--base accepts the commit that introduces it, and cannot run on an unknown ref", async () => {
    git("init", "-q", "-b", "main");
    commitAll("no ceiling");
    await putCeiling(9);
    expect((await runHoles({ root, base: "main" })).exitCode).toBe(0);
    for (const base of ["nowhere", "--all"]) {
      expect(await runHoles({ root, base })).toMatchObject({ exitCode: 2 });
    }
  });

  it("compares as a pure rule", () => {
    expect(ceilingRaised(3, 3)).toBeNull();
    expect(ceilingRaised(2, 3)).toBeNull();
    expect(ceilingRaised(null, null)).toBeNull();
    expect(ceilingRaised(4, 3)).toMatch(/raised from 3 to 4/);
  });
});

describe("output", () => {
  it("JSON is one line with schemaVersion and command first", async () => {
    const line = toHolesJson(await runHoles({ root }));
    expect(line).not.toContain("\n");
    const value = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(value).slice(0, 4)).toEqual([
      "schemaVersion",
      "command",
      "status",
      "exitCode",
    ]);
    expect(value).toMatchObject({
      schemaVersion: 1,
      command: "arch holes",
      total: 2,
      ceiling: null,
      filesScanned: 2,
    });
  });

  it("a run that could not happen reports null counts, never zero", async () => {
    await fs.rm(path.join(root, ".architecture"), { recursive: true });
    const outcome = await runHoles({ root });
    expect(JSON.parse(toHolesJson(outcome))).toMatchObject({
      status: "could-not-run",
      exitCode: 2,
      total: null,
      holes: null,
      filesScanned: null,
    });
    expect(renderHoles(outcome)).toMatch(/^Could not look/);
  });

  it("human text groups by context and says how far the ceiling can drop", async () => {
    await putCeiling(3);
    const text = renderHoles(await runHoles({ root }));
    expect(text).toContain("billing (2)");
    expect(text).toContain(`in-port PayPort  ${PORTS}/Pay.in-port.ts:2`);
    expect(text).toContain("it can go down to 2");
  });
});
