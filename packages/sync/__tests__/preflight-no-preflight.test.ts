import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// preflight.ts calls promisify(execFile) at import time, so the mock must exist
// before the module is imported.
const execFileMock = vi.hoisted(() =>
  vi.fn(
    (
      _file: string,
      _args: string[],
      _opts: unknown,
      cb: (err: null, result: { stdout: string; stderr: string }) => void,
    ) => cb(null, { stdout: "", stderr: "" }),
  ),
);
const readSpies = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: execFileMock,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  readSpies.readFileSync.mockImplementation(actual.readFileSync);
  return {
    ...actual,
    default: { ...actual, readFileSync: readSpies.readFileSync },
    readFileSync: readSpies.readFileSync,
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  readSpies.readFile.mockImplementation(actual.readFile);
  return {
    ...actual,
    default: { ...actual, readFile: readSpies.readFile },
    readFile: readSpies.readFile,
  };
});

import { ensureDependenciesBuilt } from "../src/preflight.js";
import { SyncEngine } from "../src/sync-engine.js";

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    errorWithException: vi.fn(),
  };
}

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    dryRun: false,
    workspaceRoot: "/tmp/x",
    logger: makeLogger(),
    ...overrides,
  } as never;
}

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

function stubPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { ...realPlatform, value });
}

describe("ensureDependenciesBuilt", () => {
  beforeEach(() => {
    execFileMock.mockClear();
    readSpies.readFileSync.mockClear();
    readSpies.readFile.mockClear();
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", realPlatform);
    vi.unstubAllEnvs();
  });

  it("does not start a build unless --trust is set", async () => {
    for (const options of [undefined, {}, { trust: false }]) {
      await expect(
        ensureDependenciesBuilt(makeConfig(), options),
      ).rejects.toThrow(/--trust.*--no-preflight/);
    }

    expect(execFileMock).not.toHaveBeenCalled();
    expect(readSpies.readFileSync).not.toHaveBeenCalled();
    expect(readSpies.readFile).not.toHaveBeenCalled();
  });

  it("an environment variable does not stand in for --trust", async () => {
    vi.stubEnv("HEXAGEN_TRUST", "1");
    vi.stubEnv("TRUST", "1");
    vi.stubEnv("npm_config_trust", "1");

    await expect(ensureDependenciesBuilt(makeConfig())).rejects.toThrow(
      "--trust",
    );
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("--trust starts the build with an argument array and no shell", async () => {
    stubPlatform("linux");
    const workspaceRoot = "/tmp/a dir $(x); 'y' & z";

    await ensureDependenciesBuilt(makeConfig({ workspaceRoot }), {
      trust: true,
    });

    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0].slice(0, 3)).toEqual([
      "npx",
      ["turbo", "run", "build"],
      { shell: false, cwd: workspaceRoot, maxBuffer: 10 * 1024 * 1024 },
    ]);
  });

  it("on win32 the build starts npx through node with no shell", async () => {
    stubPlatform("win32");

    await ensureDependenciesBuilt(makeConfig(), { trust: true });

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args, options] = execFileMock.mock.calls[0];
    expect(file).toBe(process.execPath);
    expect(args[0].endsWith("npx-cli.js")).toBe(true);
    expect(args.slice(1)).toEqual(["turbo", "run", "build"]);
    expect(options).toMatchObject({ shell: false, cwd: "/tmp/x" });
  });

  it("--no-preflight still skips the build", async () => {
    const logger = makeLogger();

    await ensureDependenciesBuilt(makeConfig({ logger }), {
      skip: true,
      trust: false,
    });

    expect(execFileMock).not.toHaveBeenCalled();
    expect(logger.info.mock.calls[0][0]).toContain("--no-preflight");
  });

  it("--check still does not build", async () => {
    // --check reaches the preflight as dryRun.
    for (const trust of [false, true]) {
      await ensureDependenciesBuilt(makeConfig({ dryRun: true }), { trust });
    }

    expect(execFileMock).not.toHaveBeenCalled();
  });
});

describe("SyncEngine — a run without trust", () => {
  let tmpDir: string;

  beforeEach(() => {
    execFileMock.mockClear();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "hexagen-sync-trust-"));
    mkdirSync(path.join(tmpDir, ".architecture"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("a refused build leaves no sync lock", async () => {
    const engine = new SyncEngine(
      {
        dryRun: false,
        force: false,
        forceRoot: false,
        allowDirty: true,
        strict: false,
        mode: "self-regen",
        logger: makeLogger(),
      },
      {
        targetRoot: tmpDir,
        manifest: { bounded_contexts: [] },
        trust: false,
      },
    );

    await expect(engine.run()).rejects.toThrow("--trust");

    expect(execFileMock).not.toHaveBeenCalled();
    expect(existsSync(path.join(tmpDir, ".architecture", ".sync.lock"))).toBe(
      false,
    );
    expect(existsSync(path.join(tmpDir, "package.json"))).toBe(false);
  });
});
