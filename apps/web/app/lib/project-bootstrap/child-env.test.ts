// @vitest-environment node
import { afterEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { devNull } from "node:os";
import path from "node:path";
import { bootstrapChildEnv } from "./child-env";

const STAGING = path.join(path.sep, "staging");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function onPlatform(platform: NodeJS.Platform): void {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
}

const listed = {
  HOME: STAGING,
  TMPDIR: STAGING,
  NODE_ENV: "production",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_SYSTEM: devNull,
  GIT_CEILING_DIRECTORIES: STAGING,
};

describe("bootstrapChildEnv", () => {
  it("returns exactly the listed keys and values", () => {
    onPlatform("linux");
    vi.stubEnv("PATH", "/opt/tools/bin");
    vi.stubEnv("NODE_ENV", "development");

    assert.deepEqual(bootstrapChildEnv(STAGING), {
      ...listed,
      PATH: "/opt/tools/bin",
    });
  });

  it("uses a default PATH when the process has none", () => {
    onPlatform("linux");
    vi.stubEnv("PATH", undefined);

    assert.equal(
      bootstrapChildEnv(STAGING).PATH,
      "/usr/local/bin:/usr/bin:/bin",
    );
  });

  it("adds the three Windows keys on Windows", () => {
    onPlatform("win32");
    vi.stubEnv("PATH", "/opt/tools/bin");
    vi.stubEnv("SystemRoot", "D:\\Windows");

    assert.deepEqual(bootstrapChildEnv(STAGING), {
      ...listed,
      PATH: "/opt/tools/bin",
      SystemRoot: "D:\\Windows",
      ComSpec: path.join("D:\\Windows", "System32", "cmd.exe"),
      NoDefaultCurrentDirectoryInExePath: "1",
    });
  });
});
