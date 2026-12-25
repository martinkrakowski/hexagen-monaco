// @vitest-environment node
/** The routes that build a project, through their handlers and a real counter. */
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { encode } from "next-auth/jwt";
import { ExportError } from "@hexagen/project-generation";
import type { enforceDailyQuota } from "../../../lib/enforce-quota";
import * as quota from "../../../lib/quota-store";
import { logger } from "../../../lib/structured-logger";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/wire.server", () => ({
  getGenerateProject: () => ({ execute }),
}));

import { POST as generate } from "../generate/route";
import { POST as exportZip } from "../export/zip/route";
import { POST as exportGithub } from "../export/github/route";
import { GET as quotaStatus } from "../free-tier/quota/route";

// What `enforceDailyQuota` must not accept; `typecheck:test` reads these.
type Metered = Parameters<typeof enforceDailyQuota>[1];
// @ts-expect-error builds have their own counting
void ("project" satisfies Metered);
// @ts-expect-error builds have their own counting
void ("export" satisfies Metered);
// @ts-expect-error scans go through openScanQuota
void ("scan" satisfies Metered);
// @ts-expect-error bootstrap goes through openBootstrapQuota
void ("bootstrap" satisfies Metered);

const SECRET = "test-only-secret";
const NOON = Date.parse("2030-03-01T12:00:00Z");
const DAY = 86_400_000;
const manifest = { system: "s" };
const repo = { repoName: "app", isPrivate: true };
type Form = [
  string,
  (r: NextRequest) => Promise<Response>,
  Record<string, unknown>,
  quota.BuildQuotaKind,
];
const JSON_FORM: Form = ["generate json", generate, { manifest }, "project"];
const ZIP_FORMS: Form[] = [
  ["generate zip", generate, { manifest, outputFormat: "zip" }, "export"],
  ["export zip", exportZip, { manifest }, "export"],
];
const GITHUB_FORMS: Form[] = [
  [
    "generate github",
    generate,
    // Counts as an export although it asks for JSON.
    {
      manifest,
      destination: "github",
      outputFormat: "json",
      githubConfig: repo,
    },
    "export",
  ],
  ["export github", exportGithub, { manifest, ...repo }, "export"],
];
const FILE_FORMS = [JSON_FORM, ...ZIP_FORMS];
const FORMS = [...FILE_FORMS, ...GITHUB_FORMS];

const built = {
  success: true,
  value: {
    project: { name: "p", rootName: "p", files: new Map() },
    zipBuffer: Buffer.from("zip"),
    destinationUrl: "https://example.invalid/r",
  },
};
const failure = (code?: ExportError["code"]) => ({
  success: false,
  error: new ExportError("failed", code),
});

let dir: string;
let store: quota.QuotaStore;
let account = 0;
let user: string;

async function send(
  [, handler, body]: Form,
  options: {
    as?: string | null;
    token?: Record<string, unknown>;
    headers?: Record<string, string>;
    raw?: string;
  } = {},
) {
  const sub = options.as === undefined ? user : options.as;
  const headers = new Headers(options.headers);
  if (sub) {
    const token = await encode({
      token: {
        sub,
        accessToken: "fake-token",
        login: "octocat",
        githubScope: "repo",
        ...options.token,
      },
      secret: SECRET,
    });
    headers.set("cookie", `next-auth.session-token=${token}`);
  }
  const response = await handler(
    new NextRequest("http://localhost/api/x", {
      method: "POST",
      headers,
      body: options.raw ?? JSON.stringify(body),
    }),
  );
  const text = await response.text();
  return {
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    body: text.startsWith("{") ? JSON.parse(text) : {},
  };
}
const status = async (...args: Parameters<typeof send>) =>
  (await send(...args)).status;
const used = (kind: quota.QuotaKind, subject = `user:${user}`) =>
  store.peek(subject, kind).used;
const limits = (kind: string, own: string, total = "100") => {
  vi.stubEnv(`QUOTA_USER_${kind.toUpperCase()}`, own);
  vi.stubEnv(`QUOTA_GLOBAL_${kind.toUpperCase()}`, total);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOON });
  vi.stubEnv("NEXTAUTH_SECRET", SECRET);
  dir = mkdtempSync(path.join(tmpdir(), "build-limits-"));
  store = quota.createQuotaStore(path.join(dir, "quota.db"));
  vi.spyOn(quota, "getQuotaStore").mockImplementation(() => store);
  execute.mockReset().mockResolvedValue(built);
  user = `builder-${++account}`;
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(FORMS)("the daily limit of %s", (...form) => {
  const kind = form[3];
  const noun = kind === "export" ? "project exports" : "project generations";

  it("holds per account, for all accounts, and until the next day", async () => {
    limits(kind, "2", "3");
    assert.equal(await status(form), 200);
    assert.equal(await status(form), 200);
    const own = await send(form);
    assert.equal(own.status, 429);
    assert.deepEqual(
      [own.body.kind, own.body.limit, own.body.resetAt],
      [kind, 2, Date.parse("2030-03-02T00:00:00Z")],
    );
    assert.equal(own.retryAfter, "43200");
    assert.match(own.body.error, new RegExp(`2 ${noun}.*midnight UTC\\.$`));

    assert.equal(await status(form, { as: `${user}-other` }), 200);
    const total = await send(form, { as: `${user}-other` });
    assert.equal(total.status, 429);
    assert.equal(total.body.limit, undefined);
    assert.match(total.body.error, new RegExp(`of ${noun} for today`));
    assert.equal(execute.mock.calls.length, 3);

    vi.setSystemTime(NOON + DAY);
    assert.equal(await status(form), 200);
  });

  it("is closed by 0, with or without a working counter", async () => {
    for (const [own, total] of [
      ["0", "5"],
      ["5", "0"],
    ]) {
      limits(kind, own, total);
      const closed = await send(form);
      assert.equal(closed.status, 429);
      assert.equal(
        closed.body.error,
        `The free service is not accepting ${noun} at the moment.`,
      );
      assert.deepEqual(
        [closed.body.kind, closed.body.resetAt, closed.retryAfter],
        [kind, NOON + DAY / 2, "43200"],
      );
    }
    store.close();
    assert.equal(await status(form), 429);
    assert.equal(execute.mock.calls.length, 0);
    store = quota.createQuotaStore(":memory:");
  });
});

it.each(["", "many", "-1"])("the setting %j means the default", (value) => {
  for (const kind of ["project", "export"] as const) limits(kind, value, value);
  assert.deepEqual(
    [quota.userLimit("project"), quota.totalLimit("project")],
    [50, 1000],
  );
  assert.deepEqual(
    [quota.userLimit("export"), quota.totalLimit("export")],
    [10, 200],
  );
});

it("counts generations and exports apart, and neither as a generation", async () => {
  limits("project", "1");
  limits("export", "1");
  assert.equal(await status(JSON_FORM), 200);
  assert.equal(await status(ZIP_FORMS[1]), 200);
  assert.equal(await status(JSON_FORM, { as: `${user}-b` }), 200);
  assert.equal(await status(ZIP_FORMS[1], { as: `${user}-c` }), 200);
  assert.equal(await status(JSON_FORM, { as: `${user}-c` }), 200);
  assert.equal(used("generation"), 0);

  // A ZIP request whose answer is JSON counts as an export too.
  execute.mockResolvedValue({
    ...built,
    value: { ...built.value, zipBuffer: undefined },
  });
  assert.equal(await status(ZIP_FORMS[0], { as: `${user}-d` }), 200);
  assert.equal(used("export", `user:${user}-d`), 1);

  const answer = await quotaStatus(
    new NextRequest("http://localhost/api/free-tier/quota", {
      headers: {
        cookie: `next-auth.session-token=${await encode({ token: { sub: user }, secret: SECRET })}`,
      },
    }),
  );
  const body = await answer.json();
  assert.deepEqual(Object.keys(body).sort(), [
    "bootstrap",
    "chat",
    "export",
    "generation",
    "project",
    "scan",
  ]);
  assert.deepEqual([body.project.used, body.project.limit], [1, 1]);
  assert.equal(body.export.used, 1);
});

it("does not count a refused request", async () => {
  const big = JSON.stringify({ manifest: "x".repeat(2 * 1024 * 1024) });
  const badAnswers = {
    manifest,
    ...repo,
    wizardData: { addOnsAnswers: "no" },
  };
  for (const [name, handler, body, kind] of FORMS) {
    const form: Form = [name, handler, body, kind];
    assert.equal(await status(form, { raw: "{" }), 400, name);
    assert.equal(await status(form, { raw: big }), 413, name);
    assert.equal(await status(form, { as: null }), 401, name);
  }
  assert.equal(await status(["", exportZip, {}, "export"]), 400, "no manifest");
  for (const handler of [generate, exportZip, exportGithub]) {
    assert.equal(await status(["", handler, badAnswers, "export"]), 400);
  }
  for (const [index, form] of GITHUB_FORMS.entries()) {
    // Past the minute limit, which counts the requests refused above.
    vi.setSystemTime(NOON + 61_000 * (index + 1));
    const token = (claims: Record<string, unknown>) =>
      status(form, { token: claims });
    assert.equal(await token({ accessToken: undefined }), 401);
    assert.equal(await token({ githubScope: "read:user" }), 403);
    // The exporter's own rule, applied before anything is built.
    for (const repoName of ["a/b", "..", 5, undefined]) {
      const target = { repoName, isPrivate: true };
      const body = { ...form[2], ...target, githubConfig: target };
      const answer = await send([form[0], form[1], body, "export"]);
      assert.equal(answer.status, 400, `${form[0]} ${repoName}`);
      assert.match(answer.body.error, /Invalid repository name/);
    }
  }
  assert.equal(execute.mock.calls.length, 0);
  assert.deepEqual([used("project"), used("export")], [0, 0]);
});

const FAILURES = {
  "a failure without a code": () => Promise.resolve(failure()),
  "a thrown failure": () => Promise.reject(new Error("boom")),
  "a missing workflow scope": () =>
    Promise.resolve(failure("workflow-scope-missing")),
};

describe.each(Object.entries(FAILURES))("after %s", (_, run) => {
  it.each(FILE_FORMS)("%s gives the unit back", async (...form) => {
    execute.mockImplementation(run);
    await send(form);
    assert.equal(execute.mock.calls.length, 1);
    assert.deepEqual([used(form[3]), used(form[3], "total")], [0, 0]);
  });
  it.each(GITHUB_FORMS)("%s keeps it counted", async (...form) => {
    execute.mockImplementation(run);
    await send(form);
    assert.equal(execute.mock.calls.length, 1);
    assert.deepEqual([used("export"), used("export", "total")], [1, 1]);
  });
});

describe.each([
  "manifest-invalid",
  "invalid-target",
  "repository-not-found",
] as const)("after %s, raised before any write,", (code) => {
  it.each(GITHUB_FORMS)("%s gives the unit back", async (...form) => {
    execute.mockResolvedValue(failure(code));
    await send(form);
    assert.equal(execute.mock.calls.length, 1);
    assert.deepEqual([used("export"), used("export", "total")], [0, 0]);
  });
});

it("gives back at most as many units a day as the account's limit", async () => {
  limits("export", "2");
  // As small as the exports', so that a row shared by the kinds would show.
  limits("project", "2");
  execute.mockResolvedValue(failure());
  const counts = [];
  for (let run = 0; run < 4; run++) {
    await send(ZIP_FORMS[1]);
    counts.push([used("export"), used("export", "total")]);
  }
  assert.deepEqual(counts, [
    [0, 0],
    [0, 0],
    [1, 1],
    [2, 2],
  ]);
  assert.equal(await status(ZIP_FORMS[1]), 429);
  // The cap is per kind and per account.
  await send(JSON_FORM);
  await send(ZIP_FORMS[1], { as: `${user}-other` });
  assert.equal(used("project"), 0);
  assert.equal(used("export", `user:${user}-other`), 0);
});

it("logs a refund that failed, and leaves the build counted", async () => {
  const log = vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(store, "refund").mockImplementation(() => {
    throw new Error("disk");
  });
  execute.mockResolvedValue(failure());
  assert.equal(await status(ZIP_FORMS[1]), 500);
  assert.equal(log.mock.calls[0][0], "[quota] refund failed");
  assert.equal(used("export"), 1);
});

it.each(["проект", "日本", "a\nb"])(
  "answers a ZIP for the project name %j",
  async (name) => {
    execute.mockResolvedValue({
      ...built,
      value: { ...built.value, project: { name, rootName: name } },
    });
    for (const form of ZIP_FORMS) {
      const as = `${user}-${form[0]}`;
      assert.equal(await status(form, { as }), 200, form[0]);
      assert.equal(used("export", `user:${as}`), 1);
    }
  },
);

it("gives a unit back to the day it was counted on", async () => {
  vi.setSystemTime(Date.parse("2030-03-01T23:59:59Z"));
  execute.mockImplementation(async () => {
    vi.setSystemTime(NOON + DAY);
    store.consume(`user:${user}`, "export");
    return failure();
  });
  await send(ZIP_FORMS[1]);
  assert.deepEqual([used("export"), used("export", "total")], [1, 1]);
});

it("lets 10 builds a minute through, per account and over all three routes", async () => {
  const forged = (n: number) => ({
    headers: { "x-forwarded-for": `10.0.0.${n}`, "x-real-ip": `10.1.0.${n}` },
  });
  for (let n = 0; n < 10; n++) {
    assert.equal(await status(FORMS[n % FORMS.length], forged(n)), 200);
  }
  for (const [name, handler, body, kind] of FORMS) {
    const other = { ...body, userId: "other", sub: "other" };
    const answer = await send([name, handler, other, kind], forged(99));
    assert.equal(answer.status, 429, name);
    assert.equal(answer.retryAfter, "60");
    assert.match(answer.body.error, /Too many requests/);
  }
  assert.equal(execute.mock.calls.length, 10);
  assert.equal(await status(JSON_FORM, { as: `${user}-other` }), 200);
  vi.setSystemTime(NOON + 61_000);
  assert.equal(await status(JSON_FORM), 200);
});

it("builds without a working counter, logs it, and keeps the minute limit", async () => {
  const alert = vi.spyOn(logger, "error").mockImplementation(() => {});
  store.close();
  for (let n = 0; n < 9; n++) {
    assert.equal(await status(FORMS[n % FORMS.length]), 200);
  }
  execute.mockResolvedValue(failure());
  assert.equal(await status(JSON_FORM), 500);
  assert.equal(await status(JSON_FORM), 429);
  assert.equal(alert.mock.calls.length, 10);
  assert.match(String(alert.mock.calls[0][0]), /ALERT.*request let through/);
  store = quota.createQuotaStore(":memory:");
});

it.each(FORMS)(
  "%s: of two requests for the last unit, one passes",
  async (...form) => {
    limits(form[3], "1");
    execute.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(built), 20)),
    );
    const answers = await Promise.all([status(form), status(form)]);
    assert.deepEqual(answers.sort(), [200, 429]);
    assert.equal(execute.mock.calls.length, 1);
  },
);
