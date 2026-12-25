// @vitest-environment node
/**
 * Every route that calls a model on the operator's key, or runs a scan, through
 * the real counter: a route that does not ask it fails here.
 */
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { encode } from "next-auth/jwt";
import { getQuotaStore } from "../../../lib/quota-store";

const model = vi.hoisted(() => ({
  provider: vi.fn(() => ({
    complete: vi.fn(async () => ({ success: false, error: new Error("off") })),
  })),
  selector: vi.fn(() => ({})),
  suggest: vi.fn(async () => ({ kind: "suggestions", suggestions: [] })),
}));
const session = vi.hoisted(() => ({ sub: "" }));

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { sub: session.sub } })),
}));
vi.mock("@/lib/auth.js", () => ({ authOptions: {} }));
vi.mock("@/lib/byok-wire.js", () => ({
  getProxyRequestUseCase: () => ({
    streamExecute: async () => ({
      success: true,
      value: { stream: new ReadableStream({ start: (c) => c.close() }) },
    }),
  }),
}));
vi.mock("@/lib/wire.shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wire.shared")>()),
  createLLMProvider: model.provider,
  resolveWebLlmApiKey: () => "server-key",
}));
vi.mock("@/lib/wire.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wire.server")>()),
  createLLMProviderSelector: model.selector,
  createWebLLMAdapter: async () => null,
  createStage1RefinerConfig: () => null,
  createStage6ReviewerConfig: () => null,
  createStage6ValidatorConfig: () => null,
  createJevDecisionAdvice: () => null,
  getGovernanceSuggestions: () => ({ suggest: model.suggest }),
}));

import { ExecuteLooseSpecConversionUseCase } from "@hexagen/agentic-interaction";
import { POST as exportZip } from "../export/zip/route";
import { POST as generateProject } from "../generate/route";
import { POST as bootstrap } from "../projects/bootstrap/route";
import { POST as chat } from "../llm/chat/route";
import { POST as extract } from "../plan/extract-decisions/route";
import { POST as suggestions } from "../governance/suggestions/route";
import { POST as generate } from "../manifest/generate/route";
import { POST as generateLocal } from "../manifest/generate/local/route";
import { POST as generateStage } from "../manifest/generate/stage/route";
import { POST as generateSpec } from "../manifest/generate/spec/route";
import { POST as convertSpec } from "../manifest/generate/spec/convert/route";
import { POST as scanZip } from "../projects/scan/route";
import { POST as scanGithub } from "../projects/scan/github/route";
import { POST as scanArtifacts } from "../projects/scan/artifacts/route";

const TEST_SECRET = "test-only-secret";

/** A real NextAuth session cookie for `sub`, so the token is truly verified. */
async function sessionCookie(sub: string): Promise<string> {
  const token = await encode({ token: { sub }, secret: TEST_SECRET });
  return `next-auth.session-token=${token}`;
}

type Handler = (request: NextRequest) => Promise<Response>;
type Route = [string, Handler, Record<string, unknown>];

const messages = [{ role: "user", content: "hi" }];
const DESCRIPTION = "A shop that takes orders";
const CONFIG = "bounded_contexts:\n  - name: orders\n";

const MODEL_ROUTES: [...Route, "generation" | "chat"][] = [
  ["llm/chat", chat, { messages }, "chat"],
  ["plan/extract-decisions", extract, { transcript: "t" }, "chat"],
  [
    "governance/suggestions",
    suggestions,
    { manifestYaml: "system: x" },
    "chat",
  ],
  ["manifest/generate", generate, { description: DESCRIPTION }, "generation"],
  [
    "manifest/generate/local",
    generateLocal,
    { description: DESCRIPTION },
    "generation",
  ],
  [
    "manifest/generate/stage",
    generateStage,
    { description: DESCRIPTION },
    "generation",
  ],
  ["manifest/generate/spec", generateSpec, { config: CONFIG }, "generation"],
  [
    "manifest/generate/spec/convert",
    convertSpec,
    { looseSpec: "s" },
    "generation",
  ],
];

const SCAN_ROUTES: Route[] = [
  ["projects/scan", scanZip, {}],
  ["projects/scan/github", scanGithub, {}],
  ["projects/scan/artifacts", scanArtifacts, {}],
];

let requests = 0;

async function post(body: unknown): Promise<NextRequest> {
  requests += 1;
  return new NextRequest("http://localhost/api/x", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      cookie: await sessionCookie(session.sub),
      // A new address each time keeps the per-IP limiter out of the way.
      "x-forwarded-for": `10.0.${Math.floor(requests / 250)}.${requests % 250}`,
    },
    body: JSON.stringify(body),
  });
}

/** Read the whole answer, so a stream's work is over before the assertions. */
async function call(handler: Handler, body: unknown) {
  const response = await handler(await post(body));
  return { status: response.status, text: await response.text() };
}

const used = (kind: "generation" | "chat") =>
  getQuotaStore().peek(`user:${session.sub}`, kind).used;

function noModelCall(): void {
  assert.equal(model.provider.mock.calls.length, 0);
  assert.equal(model.selector.mock.calls.length, 0);
  assert.equal(model.suggest.mock.calls.length, 0);
}

let account = 0;

beforeEach(() => {
  account += 1;
  session.sub = `account-${account}`;
  vi.stubEnv("NEXTAUTH_SECRET", TEST_SECRET);
  vi.stubEnv("BROWNFIELD_GITHUB_SCAN", "1");
  vi.stubEnv("BROWNFIELD_UPLOAD_SCAN", "1");
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(MODEL_ROUTES)("%s", (_name, handler, body, kind) => {
  it("counts one call for the signed-in account", async () => {
    await call(handler, body);
    assert.equal(used(kind), 1);
  });

  it("refuses at the limit without a model call", async () => {
    vi.stubEnv(`QUOTA_USER_${kind.toUpperCase()}`, "0");
    const { status, text } = await call(handler, body);
    assert.equal(status, 429);
    assert.match(text, /resets at midnight UTC/);
    noModelCall();
  });

  it("refuses without a model call when the counter fails", async () => {
    vi.spyOn(getQuotaStore(), "consume").mockImplementation(() => {
      throw new Error("db unavailable");
    });
    const { status } = await call(handler, body);
    assert.equal(status, 503);
    noModelCall();
  });
});

describe.each(SCAN_ROUTES)("%s", (_name, handler, body) => {
  it("refuses at the limit", async () => {
    vi.stubEnv("QUOTA_USER_SCAN", "0");
    const { status, text } = await call(handler, body);
    assert.equal(status, 429);
    assert.match(text, /resets at midnight UTC/);
  });

  it("refuses when the counter fails", async () => {
    vi.spyOn(getQuotaStore(), "peek").mockImplementation(() => {
      throw new Error("db unavailable");
    });
    const { status, text } = await call(handler, body);
    assert.equal(status, 503);
    assert.doesNotMatch(text, /quota_exhausted/);
  });
});

describe("what counts", () => {
  it("counts a loose spec twice", async () => {
    await call(convertSpec, { looseSpec: "s" });
    await call(generateSpec, { config: CONFIG });
    assert.equal(used("generation"), 2);
  });

  it("does not count a message sent with the user's own key", async () => {
    const { status } = await call(chat, {
      messages,
      byokCiphertext: "c",
      byokProvider: "openai",
    });
    assert.equal(status, 200);
    assert.equal(used("chat"), 0);
  });
});

const long = "a".repeat(20_000);

describe("a request refused before any model call is not counted", () => {
  it("spec, unreadable config", async () => {
    // This route reaches a model through the selected port only.
    const port = { sendRequest: vi.fn(), streamStructuredRequest: vi.fn() };
    model.selector.mockReturnValueOnce(port);
    await call(generateSpec, { config: "a: 1" });
    assert.equal(used("generation"), 0);
    assert.equal(model.selector.mock.calls.length, 1);
    assert.equal(port.sendRequest.mock.calls.length, 0);
    assert.equal(port.streamStructuredRequest.mock.calls.length, 0);
  });

  it.each([
    ["generate, short description", generate, { description: "d" }],
    ["local, short description", generateLocal, { description: "d" }],
    ...(
      [
        ["generate", generate],
        ["local", generateLocal],
        ["stage", generateStage],
      ] as const
    ).flatMap(([name, handler]) =>
      ["additionalContext", "platform", "deployment"].map(
        (field) =>
          [
            `${name}, long ${field}`,
            handler,
            { description: DESCRIPTION, [field]: long },
          ] as const,
      ),
    ),
  ] as const)("%s", async (_name, handler, body) => {
    const { status } = await call(handler, body);
    assert.equal(status, 400);
    assert.equal(used("generation"), 0);
    noModelCall();
  });
});

const named = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ name: `context-${i}` }));

const specOf = (count: number) =>
  `bounded_contexts:\n${named(count)
    .map((c) => `  - name: ${c.name}\n`)
    .join("")}`;

/** A model that accepts `count` contexts at the classification stage. */
function modelAccepting(count: number) {
  const answers = [
    '{"type":"intent","value":"a shop"}',
    '{"type":"noun","value":"Order"}',
    named(count)
      .map(({ name }) =>
        JSON.stringify({
          status: "accepted",
          name,
          type: "core",
          responsibility: "Orders",
          aggregateRoots: ["Order"],
          useCaseNames: ["CreateOrder"],
          eventsPublished: [],
          reasoning: "core",
        }),
      )
      .join("\n"),
  ];
  let sent = 0;
  const perContextCall = vi.fn();
  model.selector.mockReturnValueOnce({
    sendRequest: async () => ({
      success: true,
      value: { content: answers[Math.min(sent++, answers.length - 1)] },
    }),
    streamStructuredRequest: perContextCall,
  });
  return perContextCall;
}

const overLimit = /13.*12|12.*13/;
const contextRefusal = /13 \(limit: 12\)|bounded contexts at a time/;

describe("a generation takes at most 12 bounded contexts", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refuses 13 on spec, uncounted", async () => {
    const { status, text } = await call(generateSpec, { config: specOf(13) });
    assert.equal(status, 400);
    assert.match(text, overLimit);
    assert.equal(used("generation"), 0);
  });

  it.each([
    [
      "api/generate",
      generateProject,
      { manifest: { system: "x", bounded_contexts: named(13) } },
    ],
    [
      "export/zip",
      exportZip,
      { manifest: { system: "x", bounded_contexts: named(13) } },
    ],
    [
      "projects/bootstrap",
      bootstrap,
      {
        system: "x",
        scope: "x",
        architecture: "modular-monolith",
        contexts: named(13),
      },
    ],
  ] as const)(
    "does not apply to %s, which makes no model call",
    async (_name, handler, body) => {
      const { text } = await call(handler, body);
      assert.doesNotMatch(text, /bounded contexts at a time/);
      assert.equal(model.provider.mock.calls.length, 0);
    },
  );

  it.each([
    ["generate", generate],
    ["generate/local", generateLocal],
    ["generate/stage", generateStage],
  ] as const)(
    "stops %s before the per-context calls and gives the unit back",
    async (_name, handler) => {
      const total = getQuotaStore().peek("total", "generation").used;
      const perContextCall = modelAccepting(13);
      const { text } = await call(handler, { description: DESCRIPTION });
      assert.match(text, overLimit);
      assert.equal(perContextCall.mock.calls.length, 0);
      assert.equal(used("generation"), 0);
      // Model calls were made: the total for all accounts keeps the count.
      assert.equal(getQuotaStore().peek("total", "generation").used, total + 1);
    },
  );

  function converting(count: number) {
    vi.spyOn(
      ExecuteLooseSpecConversionUseCase.prototype,
      "execute",
    ).mockImplementation(async (_spec, options) => {
      options?.onChunk?.("partial-reply");
      return {
        success: true,
        value: { configJson: "{}", config: { bounded_contexts: named(count) } },
      } as never;
    });
  }

  it("refuses a conversion that yields 13, and gives the unit back", async () => {
    converting(13);
    const { text } = await call(convertSpec, { looseSpec: "s" });
    assert.match(text, overLimit);
    assert.doesNotMatch(text, /"done"|partial-reply/);
    assert.equal(used("generation"), 0);
  });

  it("sends the reply of an accepted conversion", async () => {
    converting(12);
    const { text } = await call(convertSpec, { looseSpec: "s" });
    assert.match(text, /partial-reply/);
    assert.match(text, /"done"/);
  });

  it.each([
    ["generate", generate],
    ["generate/local", generateLocal],
    ["generate/stage", generateStage],
    ["spec/convert", convertSpec],
  ] as const)(
    "gives only one unit a day back, so a second %s run counts",
    async (_name, handler) => {
      for (const attempt of [0, 1]) {
        if (handler === convertSpec) converting(13);
        else modelAccepting(13);
        await call(handler, { description: DESCRIPTION, looseSpec: "s" });
        assert.equal(used("generation"), attempt);
      }
    },
  );

  it("takes the limit from its setting", async () => {
    vi.stubEnv("QUOTA_USER_CONTEXTS", "13");
    const { status } = await call(generateSpec, { config: specOf(13) });
    assert.equal(status, 200);
    assert.equal(used("generation"), 1);
  });
});
