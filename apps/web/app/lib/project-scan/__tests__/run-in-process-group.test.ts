// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalScanRunner } from "../local-scan-runner.adapter";
import { runInProcessGroup, type ExecFailure } from "../run-in-process-group";

vi.mock("../limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../limits")>()),
  SCAN_TIMEOUT_MS: 3_000,
}));

// The outer process starts the inner one as `hexagen scan` starts its linter.
// Both ignore SIGTERM where `deaf` is asked for.
const SCRIPT = `
const fs = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");
const [role, dir, flag] = process.argv.slice(2);
const note = (name) => {
  fs.writeFileSync(dir + "/part", process.pid + "\\n" + process.cwd());
  fs.renameSync(dir + "/part", dir + "/" + name);
};
if (flag === "deaf") process.on("SIGTERM", () => {});
if (role === "outer") {
  note("outer");
  if (flag === "1" || flag === "2") spawn(process.execPath, [__filename, "flood", dir, flag], { stdio: "inherit" });
  const args = [__filename, "inner", dir, flag];
  if (flag === "leave") spawn(process.execPath, args, { stdio: "inherit" }).unref();
  else spawnSync(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
} else if (role === "inner") {
  note("inner");
  setTimeout(() => {}, 60_000);
} else {
  setTimeout(process.exit, 60_000);
  setInterval(() => {
    if (!fs.existsSync(dir + "/inner")) return;
    fs.writeSync(Number(flag), "x".repeat(4096));
    process.exit();
  }, 10);
}
`;

let dir: string;
let script: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "process-group-"));
  script = path.join(dir, "proc.cjs");
  await writeFile(script, SCRIPT);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const name of ["outer", "inner"]) {
    try {
      const pid = parseInt(readFileSync(path.join(dir, name), "utf8"), 10);
      process.kill(pid, "SIGKILL");
    } catch {
      // Never started, or already gone.
    }
  }
  await rm(dir, { recursive: true, force: true });
});

const run = (args: string[], timeout = 20_000, maxBuffer = 1024) =>
  runInProcessGroup(process.execPath, args, {
    cwd: dir,
    env: process.env,
    timeout,
    maxBuffer,
  });
const outer = (flag: string, timeout?: number) =>
  run([script, "outer", dir, flag], timeout);
const failureOf = (running: Promise<unknown>): Promise<ExecFailure> =>
  running.then(
    () => expect.unreachable("the command did not fail"),
    (error: ExecFailure) => error,
  );

async function started(name: string): Promise<{ pid: number; cwd: string }> {
  const file = path.join(dir, name);
  await vi.waitUntil(() => existsSync(file), { timeout: 10_000 });
  const [pid, cwd] = readFileSync(file, "utf8").split("\n");
  return { pid: Number(pid), cwd };
}

async function expectGone(pid: number): Promise<void> {
  const probe = () => expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  await vi.waitFor(probe, { timeout: 5_000 });
}

describe.skipIf(process.platform === "win32")("runInProcessGroup", () => {
  it.each([
    ["with the usual signal handling", ""],
    ["when both ignore SIGTERM", "deaf"],
  ])(
    "ends the command and what it started at the time limit, %s",
    async (_name, flag) => {
      const kill = vi.spyOn(process, "kill");
      const failure = await failureOf(outer(flag, 3_000));
      expect(failure.killed).toBe(true);
      expect(kill).toHaveBeenCalledTimes(1);
      await expectGone((await started("outer")).pid);
      await expectGone((await started("inner")).pid);
    },
  );

  it("settles when the signal cannot be sent", async () => {
    vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    const failure = await failureOf(outer("deaf", 3_000));
    expect(failure.killed).toBe(true);
  });

  it.each(["1", "2"])(
    "ends both when stream %s passes its limit",
    async (stream) => {
      const failure = await failureOf(outer(stream));
      expect(failure.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
      await expectGone((await started("inner")).pid);
    },
  );

  it("ends what is left when the command is ended from outside", async () => {
    const failure = failureOf(outer(""));
    const inner = await started("inner");
    process.kill((await started("outer")).pid, "SIGKILL");
    expect((await failure).killed).toBe(false);
    await expectGone(inner.pid);
  });

  it("returns normal ends as execFile does, and sends no signal", async () => {
    const kill = vi.spyOn(process, "kill");
    const end = (status: number) =>
      run([
        "-e",
        `process.stdout.write("out"); process.stderr.write("err"); process.exitCode = ${status}`,
      ]);
    const output = { stdout: "out", stderr: "err" };
    await expect(end(0)).resolves.toEqual(output);
    for (const code of [1, 2]) {
      await expect(end(code)).rejects.toMatchObject({ ...output, code });
    }
    await expect(
      runInProcessGroup(path.join(dir, "absent"), [], {
        cwd: dir,
        env: process.env,
        timeout: 20_000,
        maxBuffer: 1024,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(kill).not.toHaveBeenCalled();
  });

  it("sends no signal after the exit, and gives up on a pipe held open", async () => {
    const kill = vi.spyOn(process, "kill");
    const failure = await failureOf(outer("leave", 3_000));
    expect(failure).toMatchObject({ killed: true, code: undefined });
    expect(kill).not.toHaveBeenCalled();
  });

  it("gives the child only the environment it was handed", async () => {
    vi.stubEnv("ONLY_IN_THE_SERVER", "1");
    const { stdout } = await runInProcessGroup(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      {
        cwd: dir,
        env: { HANDED: "1", NODE_ENV: "test" },
        timeout: 20_000,
        maxBuffer: 64 * 1024,
      },
    );
    const seen: unknown = JSON.parse(stdout);
    expect(seen).toHaveProperty("HANDED", "1");
    expect(seen).not.toHaveProperty("ONLY_IN_THE_SERVER");
  });

  it("keeps a character that two chunks split", async () => {
    const code = `fs.writeSync(1, Buffer.from([0xe2, 0x82]));
      setTimeout(() => fs.writeSync(1, Buffer.from([0xac])), 200);`;
    await expect(run(["-e", code])).resolves.toMatchObject({ stdout: "€" });
  });

  it("accepts output of exactly the limit and no more", async () => {
    const write = ["-e", `process.stdout.write("12345678")`];
    await expect(run(write, 20_000, 8)).resolves.toMatchObject({
      stdout: "12345678",
    });
    await expect(run(write, 20_000, 7)).rejects.toMatchObject({
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      stdout: "1234567",
    });
  });

  it("leaves no process or folder after a scan past its limit", async () => {
    const bin = path.join(dir, "scan.cjs");
    const argv = JSON.stringify(["outer", dir, "deaf"]);
    await writeFile(
      bin,
      `process.argv.splice(2, Infinity, ...${argv}); require(${JSON.stringify(script)});`,
    );
    const zip = new JSZip().file("package.json", "{}");
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    const runner = new LocalScanRunner(dir, undefined, () => bin);
    const outcome = await runner.scanZip({ zip: bytes, projectName: "Demo" });
    const inner = await started("inner");
    expect(existsSync(path.dirname(inner.cwd))).toBe(false);
    expect(outcome).toMatchObject({ failure: { code: "timeout" } });
    await expectGone((await started("outer")).pid);
    await expectGone(inner.pid);
  });
});
