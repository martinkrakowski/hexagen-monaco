// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { TEST_SUB_COOKIE } from "../../../../../test-support/signed-in";
import { getQuotaStore, userSubject } from "../../../../../lib/quota-store";
import * as slots from "@/lib/project-scan/scan-slots";
import * as stream from "../../../../../features/brownfield/ScanProgress/scan-stream";
import { POST as postUpload } from "../route";
import { POST as postClone } from "../github/route";

const [run, preflight] = vi.hoisted(() => [vi.fn(), vi.fn()]);
vi.mock("@/lib/project-scan/local-scan-runner.adapter", () => ({
  LocalScanRunner: { fromMonorepoRoot: () => ({ run }) },
}));
vi.mock("@/lib/project-scan/clone", async (actual) => ({
  ...(await actual<object>()),
  preflightRepository: preflight,
}));
vi.mock("../../../../../lib/rate-limiter", () => ({
  checkRateLimit: () => ({ allowed: true }),
}));
vi.mock(
  "next-auth/jwt",
  async () =>
    (await import("../../../../../test-support/signed-in")).signedInJwt,
);
const { acquireScanSlot, scanSlotAvailable } = slots;
const REACHABLE = { ok: true, sizeBytes: 1, defaultBranch: "main" };
const newSid = () => crypto.randomUUID();
const used = (sid: string) =>
  getQuotaStore().peek(userSubject(sid), "scan").used;

function request(
  route: string,
  sid: string,
  body?: string,
  signal?: AbortSignal,
) {
  const cookie = `${TEST_SUB_COOKIE}=${sid}`;
  const headers = { host: "localhost", origin: "http://localhost", cookie };
  const init = { method: "POST", headers, body, signal };
  return new NextRequest(`http://localhost${route}`, init);
}
function upload(sid = newSid(), onBody?: () => void) {
  const form = new FormData();
  form.set("name", "Demo");
  form.set("zip", new File(["PK"], "repo.zip"));
  const sent = request("/api/projects/scan", sid);
  const formData = async () => (onBody?.(), form);
  Object.defineProperty(sent, "formData", { value: formData });
  return postUpload(sent);
}
const clone = (sid = newSid(), signal?: AbortSignal) => {
  const body = JSON.stringify({ name: "Demo", repoUrl: "acme/demo" });
  return postClone(request("/api/projects/scan/github", sid, body, signal));
};

let held: ((outcome: unknown) => void)[] = []; // Runs a test ends by hand.
const hold = () => new Promise((end) => held.push(end));
const running = (count: number) =>
  vi.waitFor(() => assert.equal(held.length, count));
const ran = (failure?: object) => ({ kind: "scanned", result: {}, failure });

beforeEach(() => {
  held = [];
  run.mockReset().mockImplementation(hold);
  preflight.mockReset().mockResolvedValue(REACHABLE);
  vi.stubEnv("BROWNFIELD_GITHUB_SCAN", "1");
  vi.stubEnv("BROWNFIELD_UPLOAD_SCAN", "1");
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("hexagen.web.runningScans"));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("scans running at the same time", () => {
  it("refuses a third scan, uncounted, until one of two has ended", async () => {
    const first = upload();
    await clone();
    await running(2);
    const sid = newSid();

    const json = await upload(sid);
    const body = await json.json();
    assert.deepEqual([body.reason, body.kind], ["busy", undefined]);
    assert.match(body.error, /try again/);
    const streamed = await clone(sid);
    const lines = (await streamed.text()).trim().split("\n");
    const frame = stream.parseScanFrame(lines[0]!);
    assert.ok(lines.length === 1 && frame?.kind === "failure");
    assert.equal(`${frame.code} ${frame.reason}`, "scan_could_not_run busy");
    const shown = stream.describePreStreamFailure(429, frame, "60");
    assert.match(shown.detail, /try again/);
    for (const refused of [json, streamed]) {
      assert.equal(refused.status, 429);
      assert.equal(refused.headers.get("retry-after"), "60");
    }
    assert.deepEqual([run.mock.calls.length, used(sid)], [2, 0]);
    held[0]!(ran());
    await vi.waitFor(() => assert.ok(scanSlotAvailable()));
    const next = upload(sid);
    await running(3);
    held.forEach((end) => end(ran()));
    await Promise.all([first, next]);
    assert.equal(used(sid), 1);
  });

  const endings = {
    "a result": () => ran(),
    "a rejected archive": () => ({ kind: "rejected", reason: "invalid-zip" }),
    "a timeout": () => ran({ code: "timeout", step: "scan" }),
    "a runner that throws": () => Promise.reject(new Error("boom")),
    "a charge denied after the slot was taken": null,
  };
  it.each(Object.entries(endings))("frees after %s", async (_, end) => {
    vi.stubEnv("SCAN_MAX_CONCURRENT", "1");
    run.mockImplementation(async () => end?.());
    const store = getQuotaStore();
    if (!end)
      vi.spyOn(store, "consume").mockImplementation((subject, kind) => ({
        ...store.peek(subject, kind),
        allowed: false,
        limitedBy: "user",
      }));
    for (const post of [upload, clone]) {
      await (await post()).text();
      assert.ok(scanSlotAvailable(), post.name || "clone");
    }
    assert.equal(run.mock.calls.length, end ? 2 : 0);
  });

  it.each([
    ["ends on its signal", true],
    ["ignores its signal", false],
  ])("holds for a runner that %s", async (_, listens) => {
    vi.stubEnv("SCAN_MAX_CONCURRENT", "1");
    run.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      const stop = () => held[0]!({ kind: "cancelled" });
      if (listens) signal.addEventListener("abort", stop);
      return hold();
    });
    const response = await clone();
    await running(1);
    await response.body!.cancel();
    if (!listens) {
      assert.equal(scanSlotAvailable(), false);
      held[0]!(ran());
    }
    await vi.waitFor(() => assert.ok(scanSlotAvailable()));
  });

  it("holds after the request is aborted, until the run ends", async () => {
    vi.stubEnv("SCAN_MAX_CONCURRENT", "1");
    const client = new AbortController();
    await clone(newSid(), client.signal);
    await running(1);
    client.abort();
    assert.equal(run.mock.calls[0]![0].signal.aborted, true);
    assert.equal(scanSlotAvailable(), false);
    held[0]!(ran());
    await vi.waitFor(() => assert.ok(scanSlotAvailable()));
  });

  it("refuses an upload, uncounted, when the last slot goes during its body", async () => {
    vi.stubEnv("SCAN_MAX_CONCURRENT", "1");
    const sid = newSid();
    assert.equal((await upload(sid, acquireScanSlot)).status, 429);
    assert.deepEqual([run.mock.calls.length, used(sid)], [0, 0]);
  });

  it("refuses a clone, uncounted, when the last slot goes during its preflight", async () => {
    vi.stubEnv("SCAN_MAX_CONCURRENT", "1");
    preflight.mockImplementation(async () => (acquireScanSlot(), REACHABLE));
    const sid = newSid();
    assert.equal((await clone(sid)).status, 429);
    assert.deepEqual([run.mock.calls.length, used(sid)], [0, 0]);
  });

  it("with no slot at the start, reads no body and makes no preflight", async () => {
    vi.stubEnv("SCAN_MAX_CONCURRENT", "1");
    acquireScanSlot();
    const onBody = vi.fn();
    assert.equal((await upload(newSid(), onBody)).status, 429);
    assert.equal((await clone()).status, 429);
    assert.equal(onBody.mock.calls.length, 0);
    assert.equal(preflight.mock.calls.length, 0);
  });

  it.each([
    ...[undefined, "", "0", "-1", "1.5", "many"].map((v) => [v, 2] as const),
    ["1", 1] as const,
    ["3", 3] as const,
  ])("reads the setting %j as %i", (setting, limit) => {
    vi.stubEnv("SCAN_MAX_CONCURRENT", setting);
    let taken = 0;
    while (taken < 9 && acquireScanSlot()) taken += 1;
    assert.equal(taken, limit);
  });

  it("reads a number too long to hold as 2, never as no limit", () => {
    vi.stubEnv("SCAN_MAX_CONCURRENT", "9".repeat(400));
    assert.ok(acquireScanSlot() && acquireScanSlot());
    assert.equal(acquireScanSlot(), null);
  });

  it("frees one slot per release, and keeps the count across a reload", async () => {
    const release = acquireScanSlot()!;
    acquireScanSlot();
    release();
    release();
    assert.ok(acquireScanSlot());
    assert.equal(acquireScanSlot(), null);
    vi.resetModules();
    const reloaded = await import("@/lib/project-scan/scan-slots");
    assert.equal(reloaded.scanSlotAvailable(), false);
  });

  it("has a slot in every file that uses the runner", () => {
    const web = path.resolve(__dirname, "../../../../..");
    const all = { recursive: true, encoding: "utf8" } as const;
    const users = ["app", "lib"]
      .flatMap((d) => readdirSync(`${web}/${d}`, all).map((f) => `${d}/${f}`))
      .filter((f) => /\.tsx?$/.test(f) && !/__tests__|\.test\./.test(f))
      .map((file) => [file, readFileSync(`${web}/${file}`, "utf8")] as const)
      .filter(([, text]) => /["/]local-scan-runner\.adapter"/.test(text));
    assert.ok(users.length >= 2);
    users.forEach(([file, text]) =>
      assert.match(text, /\bacquireScanSlot\(/, file),
    );
  });
});
