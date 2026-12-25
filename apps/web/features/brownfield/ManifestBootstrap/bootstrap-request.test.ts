/**
 * The contract between S4's payload and the bootstrap route, checked against
 * the real route handler rather than a copy of its rules. Only the CLI binary
 * is a stand-in: a script that writes the two files the route reads back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import type { BrownfieldManifestDraft } from "../BrownfieldFlow/types";
import {
  MANIFEST_LIMITS,
  createManifestDraft,
  toRatificationPayload,
  validateManifestDraft,
} from "../ManifestRatify/manifest-draft";
import {
  MANIFEST_FILE_PATH,
  describeBootstrapFailure,
  readManifestFile,
} from "./bootstrap-request";

const resolveHexagenBinMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/project-scan/hexagen-bin", () => ({
  resolveHexagenBin: resolveHexagenBinMock,
}));
vi.mock("next-auth/jwt", () => ({
  getToken: async () => ({ sub: "account" }),
}));
vi.mock("@/lib/monorepo-root", () => ({
  findMonorepoRoot: () => "/workspace",
}));
vi.mock("../../../lib/rate-limiter", () => ({
  checkRateLimit: () => ({ allowed: true }),
}));

import { POST } from "../../../app/api/projects/bootstrap/route";
import * as quotaStore from "../../../lib/quota-store";

/** A counter of its own for each test. */
let store: quotaStore.QuotaStore;

/** Echoes the answers it was given into manifest.yaml, as JSON. */
const CLI_SOURCE = `
const fs = require("node:fs");
const path = require("node:path");
const at = (name) => process.argv[process.argv.indexOf(name) + 1];
const answers = fs.readFileSync(at("--answers"), "utf8");
const dir = path.join(at("--root"), ".architecture");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "manifest.yaml"), answers);
fs.writeFileSync(path.join(dir, "arch-lint-baseline.json"), "{}");
fs.writeFileSync(path.join(__dirname, "answers.json"), answers);
`;

let cliDir: string;

beforeEach(async () => {
  store = quotaStore.createQuotaStore(":memory:");
  vi.spyOn(quotaStore, "getQuotaStore").mockImplementation(() => store);
  cliDir = await mkdtemp(path.join(tmpdir(), "hexagen-fake-cli-"));
  const file = path.join(cliDir, "cli.cjs");
  await writeFile(file, CLI_SOURCE, "utf8");
  resolveHexagenBinMock.mockReturnValue(file);
});

afterEach(async () => {
  vi.restoreAllMocks();
  store.close();
  await rm(cliDir, { recursive: true, force: true });
});

function post(payload: unknown): Promise<Response> {
  return POST(
    new NextRequest("http://localhost/api/projects/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

function draftOf(
  overrides: Partial<BrownfieldManifestDraft> = {},
): BrownfieldManifestDraft {
  return {
    system: "  Acme Platform ",
    scope: "@Acme",
    architecture: "modular-monolith",
    contexts: [
      {
        name: "orders",
        include: true,
        type: "core",
        description: " Order capture ",
        dependsOn: ["billing"],
      },
      {
        name: "billing",
        include: true,
        type: "supporting",
        description: "",
        dependsOn: [],
      },
      {
        name: "scratch",
        include: false,
        type: "core",
        description: "",
        dependsOn: [],
      },
    ],
    ...overrides,
  };
}

function withFirstContext(
  overrides: Partial<BrownfieldManifestDraft["contexts"][number]>,
): BrownfieldManifestDraft {
  const [first] = draftOf().contexts;
  if (!first) throw new Error("the draft has no context");
  return draftOf({ contexts: [{ ...first, dependsOn: [], ...overrides }] });
}

describe("the ratified payload against the real route", () => {
  it("reaches the CLI with every ratified value and none of the excluded", async () => {
    const response = await post(toRatificationPayload(draftOf()));

    expect(response.status).toBe(200);
    expect(
      store.peek(quotaStore.userSubject("account"), "bootstrap").used,
    ).toBe(1);
    const answers: unknown = JSON.parse(
      await readFile(path.join(cliDir, "answers.json"), "utf8"),
    );
    expect(answers).toMatchObject({
      system: "Acme Platform",
      scope: "acme",
      architecture: "modular-monolith",
      contexts: [
        {
          name: "orders",
          type: "core",
          description: "Order capture",
          dependsOn: ["billing"],
        },
        { name: "billing", type: "supporting" },
      ],
    });
    expect((answers as { contexts: unknown[] }).contexts).toHaveLength(2);
  });

  it("returns a body the screen can read the manifest out of", async () => {
    const response = await post(toRatificationPayload(draftOf()));

    expect(readManifestFile(await response.json())).toContain("Acme Platform");
  });

  it("accepts the seed S4 starts from, unedited", async () => {
    const seed = createManifestDraft(
      {
        contexts: [
          {
            packageRoot: "packages/orders",
            contextName: "orders",
            layerDirectories: {},
          },
        ],
      },
      "Acme Platform",
    );

    expect((await post(toRatificationPayload(seed))).status).toBe(200);
  });

  const many = (count: number) =>
    draftOf({
      contexts: Array.from({ length: count }, (_, index) => ({
        name: `context-${index}`,
        include: true,
        type: "core",
        description: "",
        dependsOn: [],
      })),
    });

  const accepted: Array<[string, BrownfieldManifestDraft]> = [
    [
      "the longest system name",
      draftOf({ system: "s".repeat(MANIFEST_LIMITS.systemChars) }),
    ],
    [
      "the longest context name",
      withFirstContext({ name: "n".repeat(MANIFEST_LIMITS.contextNameChars) }),
    ],
    [
      "the longest description",
      withFirstContext({
        description: "d".repeat(MANIFEST_LIMITS.descriptionChars),
      }),
    ],
    ["the most contexts", many(MANIFEST_LIMITS.contexts)],
  ];
  it.each(accepted)("both S4 and the route accept %s", async (_, draft) => {
    expect(validateManifestDraft(draft)).toEqual([]);
    expect((await post(toRatificationPayload(draft))).status).toBe(200);
  });

  const refused: Array<[string, BrownfieldManifestDraft]> = [
    [
      "a system name one character too long",
      draftOf({ system: "s".repeat(MANIFEST_LIMITS.systemChars + 1) }),
    ],
    ["a tab in the system name", draftOf({ system: "Acme\tPlatform" })],
    [
      "a context name one character too long",
      withFirstContext({
        name: "n".repeat(MANIFEST_LIMITS.contextNameChars + 1),
      }),
    ],
    ["a slash in a context name", withFirstContext({ name: "shop/orders" })],
    [
      "a backslash in a context name",
      withFirstContext({ name: "shop\\orders" }),
    ],
    [
      "a description one character too long",
      withFirstContext({
        description: "d".repeat(MANIFEST_LIMITS.descriptionChars + 1),
      }),
    ],
    [
      "a tab in a description",
      withFirstContext({ description: "Order\tcapture" }),
    ],
    ["one context too many", many(MANIFEST_LIMITS.contexts + 1)],
  ];
  it.each(refused)(
    "both S4 and the route refuse %s, S4 first",
    async (_, draft) => {
      expect(validateManifestDraft(draft)).toHaveLength(1);
      expect((await post(toRatificationPayload(draft))).status).toBe(400);
      expect(existsSync(path.join(cliDir, "answers.json"))).toBe(false);
    },
  );
});

describe("the size of the whole request", () => {
  const bytesOf = (draft: BrownfieldManifestDraft) =>
    new TextEncoder().encode(JSON.stringify(toRatificationPayload(draft)))
      .length;

  const problemIdsOf = (draft: BrownfieldManifestDraft) =>
    validateManifestDraft(draft).map((problem) => problem.id);

  /** Every context depends on every other: each value is within its bound. */
  function denselyConnected(count: number): BrownfieldManifestDraft {
    const names = Array.from({ length: count }, (_, index) => `ctx-${index}`);
    return draftOf({
      contexts: names.map((name) => ({
        name,
        include: true,
        type: "core",
        description: "",
        dependsOn: names.filter((other) => other !== name),
      })),
    });
  }

  /** The same draft, topped up with description text to an exact size. */
  function sizedTo(bytes: number): BrownfieldManifestDraft {
    const draft = denselyConnected(150);
    let missing = bytes - bytesOf(draft);
    const contexts = draft.contexts.map((context) => {
      const length = Math.min(missing, MANIFEST_LIMITS.descriptionChars);
      missing -= length;
      return { ...context, description: "d".repeat(length) };
    });
    return { ...draft, contexts };
  }

  it("both S4 and the route accept a request of exactly the limit", async () => {
    const draft = sizedTo(MANIFEST_LIMITS.requestBytes);
    expect(bytesOf(draft)).toBe(MANIFEST_LIMITS.requestBytes);
    expect(validateManifestDraft(draft)).toEqual([]);
    expect((await post(toRatificationPayload(draft))).status).toBe(200);
  });

  it("both S4 and the route refuse one byte more, S4 first", async () => {
    const draft = sizedTo(MANIFEST_LIMITS.requestBytes + 1);
    expect(problemIdsOf(draft)).toEqual(["request-too-large"]);
    expect((await post(toRatificationPayload(draft))).status).toBe(413);
  });

  it("S4 refuses a draft whose edges alone exceed the limit", async () => {
    const draft = denselyConnected(MANIFEST_LIMITS.contexts);
    expect(problemIdsOf(draft)).toEqual(["request-too-large"]);
    expect((await post(toRatificationPayload(draft))).status).toBe(413);
  });

  it("counts bytes, not characters", () => {
    const draft = denselyConnected(100);
    const wide = {
      ...draft,
      contexts: draft.contexts.map((context) => ({
        ...context,
        description: "é".repeat(MANIFEST_LIMITS.descriptionChars),
      })),
    };
    expect(JSON.stringify(toRatificationPayload(wide)).length).toBeLessThan(
      MANIFEST_LIMITS.requestBytes,
    );
    expect(problemIdsOf(wide)).toEqual(["request-too-large"]);
  });
});

describe("readManifestFile", () => {
  it("takes manifest.yaml and not the baseline beside it", () => {
    expect(
      readManifestFile({
        files: [
          { path: ".architecture/arch-lint-baseline.json", contents: "{}" },
          { path: MANIFEST_FILE_PATH, contents: "system: acme\n" },
        ],
      }),
    ).toBe("system: acme\n");
  });

  it.each([
    ["null", null],
    ["no files", {}],
    ["an empty list", { files: [] }],
    ["a null entry", { files: [null] }],
    ["another file only", { files: [{ path: "a.yaml", contents: "x" }] }],
    [
      "blank contents",
      { files: [{ path: MANIFEST_FILE_PATH, contents: " " }] },
    ],
    [
      "non-text contents",
      { files: [{ path: MANIFEST_FILE_PATH, contents: 1 }] },
    ],
  ])("answers null for %s", (_, body) => {
    expect(readManifestFile(body)).toBeNull();
  });
});

describe("describeBootstrapFailure", () => {
  it("quotes the route's own sentence for a rejected request", () => {
    const failure = describeBootstrapFailure(
      400,
      { error: "contexts[0].name is required" },
      null,
    );
    expect(failure.detail).toBe("contexts[0].name is required");
  });

  it.each([401, 403])(
    "does not show the guard's bare code on a %i",
    (status) => {
      const failure = describeBootstrapFailure(
        status,
        { error: "guard-code" },
        null,
      );
      expect(JSON.stringify(failure)).not.toContain("guard-code");
    },
  );

  it("turns Retry-After into a wait, and copes without one", () => {
    expect(describeBootstrapFailure(429, null, "17").hint).toContain(
      "about 17 seconds",
    );
    expect(describeBootstrapFailure(429, null, null).hint).toContain(
      "Wait a moment",
    );
  });

  it("a daily-limit refusal is not described as a per-minute limit", () => {
    const sentence =
      "You've reached the free-tier daily limit of 10 bootstraps. It resets at midnight UTC.";
    const failure = describeBootstrapFailure(
      429,
      { error: sentence, kind: "bootstrap" },
      "3600",
    );

    expect(failure.detail).toBe(sentence);
    expect(JSON.stringify(failure)).not.toContain("per minute");
  });

  it("a refusal while two bootstraps are running is not described as the daily limit", () => {
    const failure = describeBootstrapFailure(
      429,
      { error: "server sentence", reason: "busy" },
      "30",
    );

    expect(failure.title).toContain("as many manifests as it will at once");
    expect(failure.detail).toBe("server sentence");
    expect(failure.hint).toContain("about 30 seconds");
    expect(JSON.stringify(failure)).not.toContain("daily limit");
  });

  it("a counter that cannot be read is not described as the CLI being missing", () => {
    const failure = describeBootstrapFailure(
      503,
      { error: "server sentence", reason: "quota-unavailable" },
      null,
    );

    expect(failure.title).toContain("daily limit could not be checked");
    expect(failure.detail).toBe("server sentence");
    expect(failure.hint).toContain("Try again later");
    expect(JSON.stringify(failure)).not.toContain("rarely helps");
  });

  it.each([400, 401, 403, 413, 418, 429, 500, 503, 504])(
    "says the answers are kept on a %i",
    (status) => {
      expect(describeBootstrapFailure(status, null, null).hint).toContain(
        "The answers you confirmed are still here.",
      );
    },
  );
});
