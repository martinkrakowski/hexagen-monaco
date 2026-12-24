import { timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { bearerMatches, readTokenDigest } from "../src/token.js";
import { DIGEST, TOKEN } from "./support.js";

vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return { ...real, timingSafeEqual: vi.fn(real.timingSafeEqual) };
});

const folder = mkdtempSync(join(tmpdir(), "scan-worker-token-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function file(name: string, content: string): string {
  const path = join(folder, name);
  writeFileSync(path, content);
  return path;
}

describe("the digest file", () => {
  it("is read as 32 bytes, also through a link", () => {
    const path = file("good", DIGEST);
    const link = join(folder, "link");
    symlinkSync(path, link);
    expect(readTokenDigest(path).toString("hex")).toBe(DIGEST);
    expect(readTokenDigest(link).toString("hex")).toBe(DIGEST);
  });

  it.each([
    ["no setting", undefined],
    ["a missing file", join(folder, "none")],
    ["a folder", folder],
    ["an empty file", file("empty", "")],
    ["a short digest", file("short", DIGEST.slice(1))],
    ["a long digest", file("long", `${DIGEST}a`)],
    ["a trailing newline", file("newline", `${DIGEST}\n`)],
    ["other characters", file("other", "g".repeat(64))],
  ])("is refused for %s", (_name, path) => {
    expect(() => readTokenDigest(path)).toThrow(/token digest/);
  });
});

describe("the call token", () => {
  const digest = Buffer.from(DIGEST, "hex");

  it("is accepted only as the right bearer token", () => {
    expect(bearerMatches(`Bearer ${TOKEN}`, digest)).toBe(true);
    for (const header of [
      undefined,
      "",
      TOKEN,
      `Basic ${TOKEN}`,
      "Bearer ",
      `Bearer ${TOKEN}x`,
      `Bearer ${TOKEN.slice(1)}`,
      `Bearer ${TOKEN} extra`,
      `Bearer ${DIGEST}`,
    ]) {
      expect(bearerMatches(header, digest)).toBe(false);
    }
  });

  it("is compared in constant time, whatever its length", () => {
    const compare = vi.mocked(timingSafeEqual);
    for (const header of [undefined, "Bearer x", `Bearer ${"y".repeat(500)}`]) {
      compare.mockClear();
      expect(bearerMatches(header, digest)).toBe(false);
      expect(compare).toHaveBeenCalledTimes(1);
      const lengths = compare.mock.calls[0]!.map((part) => part.byteLength);
      expect(lengths).toEqual([32, 32]);
    }
  });
});
