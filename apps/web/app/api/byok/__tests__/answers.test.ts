// @vitest-environment node
/**
 * What the own-key routes answer and log, and their limits. The store and the
 * provider adapter run for real unless a case makes one of them fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { MockInstance } from "vitest";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth.js", () => ({ authOptions: {} }));
const operator = vi.hoisted(() => ({
  provider: vi.fn(() => ({})),
  key: vi.fn(() => "operator-key"),
  quota: vi.fn(async () => ({ ok: true as const })),
}));
vi.mock("@/lib/wire.shared", () => ({
  createLLMProvider: operator.provider,
  resolveWebLlmApiKey: operator.key,
}));
vi.mock("../../../../lib/enforce-quota", () => ({
  enforceDailyQuota: operator.quota,
}));

import { getServerSession } from "next-auth";
import { clearByokCache, getKeyStore } from "@/lib/byok-wire.js";
import { POST as encrypt } from "../encrypt/route";
import { POST as revoke } from "../revoke/route";
import { GET as status } from "../status/route";
import { POST as chat } from "../../llm/chat/route";

// Made-up values. MARKER stands for anything that must not leave the server.
const MARKER = "MARKER0do0not0show";
const API_KEY = `sk-${MARKER}-wxyz`;

let account = 0;
let user = "";
const signIn = (sub: string | null) =>
  vi
    .mocked(getServerSession)
    .mockResolvedValue(sub ? ({ user: { sub } } as never) : null);

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost/api/byok", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": "203.0.113.7",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const expectNoOperator = () => {
  expect(operator.provider).not.toHaveBeenCalled();
  expect(operator.key).not.toHaveBeenCalled();
  expect(operator.quota).not.toHaveBeenCalled();
};

const save = (body: unknown = { apiKey: API_KEY, provider: "openai" }) =>
  encrypt(post(body));
const remove = (body: unknown = { provider: "openai" }) => revoke(post(body));
const messages = [{ role: "user", content: "hi" }];
const ask = (extra: Record<string, unknown> = {}) =>
  chat(post({ messages, byokProvider: "openai", ...extra }));

const fetchMock = vi.fn<typeof fetch>();
const DONE_STREAM =
  'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
let logs: MockInstance[] = [];
const logged = () =>
  logs
    .flatMap((spy) => spy.mock.calls)
    .flat()
    .map((value) =>
      value instanceof Error
        ? `${value.message} ${value.stack}`
        : JSON.stringify(value),
    )
    .join("\n");

/** The answer's status and parsed body, checked for the marker. */
async function read(response: Response) {
  const text = await response.text();
  expect(text).not.toContain(MARKER);
  expect([...response.headers.values()].join()).not.toContain(MARKER);
  expect(logged()).not.toContain(MARKER);
  return { status: response.status, body: JSON.parse(text) };
}

const failed = (kind: string) => ({
  success: false as const,
  error: { kind, message: `${MARKER} from the store`, provider: "openai" },
});

beforeEach(async () => {
  account += 1;
  user = `answers-${account}`;
  signIn(user);
  vi.stubEnv(
    "SERVER_ENCRYPTION_SECRET",
    Buffer.alloc(32, 7).toString("base64"),
  );
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("BYOK_DB_PATH", ":memory:");
  vi.stubGlobal("fetch", fetchMock);
  logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(DONE_STREAM));
  operator.provider.mockClear();
  operator.key.mockClear();
  operator.quota.mockClear();
  await clearByokCache();
});

afterEach(async () => {
  await clearByokCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("save", () => {
  it("answers invalid_key_format without any of the key", async () => {
    const answer = await read(
      await save({ apiKey: `${MARKER} not a key`, provider: "openai" }),
    );
    expect(answer).toEqual({
      status: 422,
      body: {
        error: "invalid_key_format",
        message: "API key does not match expected format for openai",
      },
    });
  });

  it.each([
    "metadata_store_error",
    "encryption_failed",
    "audit_log_error",
  ] as const)("answers store_unavailable for %s", async (kind) => {
    vi.spyOn(getKeyStore(), "saveKey").mockResolvedValue(failed(kind) as never);
    const answer = await read(await save());
    expect(answer.status).toBe(503);
    expect(answer.body.error).toBe("store_unavailable");
  });

  it("answers store_unavailable when the store throws", async () => {
    vi.spyOn(getKeyStore(), "saveKey").mockRejectedValue(new Error(MARKER));
    const answer = await read(await save());
    expect(answer.status).toBe(503);
    expect(answer.body.error).toBe("store_unavailable");
    expect(logged()).toContain("Error");
  });

  it("refuses a provider that is not listed", async () => {
    const answer = await read(
      await save({ apiKey: API_KEY, provider: MARKER }),
    );
    expect(answer.status).toBe(400);
  });
});

describe("remove", () => {
  it("answers no_key when there is none", async () => {
    const answer = await read(await remove());
    expect(answer.status).toBe(404);
    expect(answer.body.error).toBe("no_key");
  });

  it.each(["findLiveKey", "revokeKey"] as const)(
    "answers store_unavailable when %s fails or throws",
    async (method) => {
      await save();
      const spy = vi.spyOn(getKeyStore(), method);
      spy.mockResolvedValue(failed("metadata_store_error") as never);
      const returned = await read(await remove());
      spy.mockRejectedValue(new Error(MARKER));
      const thrown = await read(await remove());
      for (const answer of [returned, thrown]) {
        expect(answer.status).toBe(503);
        expect(answer.body.error).toBe("store_unavailable");
      }
    },
  );
});

describe("status", () => {
  it("lists provider, last four and dates, and no stored value", async () => {
    await save();
    const response = await status();
    const stored = await getKeyStore().findLiveKey(user, "openai");
    const text = await response.clone().text();
    expect(stored.success && stored.value).toBeTruthy();
    if (stored.success && stored.value) {
      expect(text).not.toContain(stored.value.ciphertext);
      expect(text).not.toContain(stored.value.keyId);
    }
    expect(await response.json()).toEqual({
      hasKeys: true,
      keys: [
        {
          provider: "openai",
          lastFour: "wxyz",
          createdAt: expect.any(String),
          lastUsedAt: null,
        },
      ],
    });
  });

  it("answers an empty list for a user without keys", async () => {
    await save();
    signIn(`${user}-other`);
    expect((await read(await status())).body).toEqual({
      hasKeys: false,
      keys: [],
    });
  });

  it("answers store_unavailable when the store fails or throws", async () => {
    const spy = vi.spyOn(getKeyStore(), "listLiveKeys");
    spy.mockResolvedValue(failed("metadata_store_error") as never);
    const returned = await read(await status());
    spy.mockRejectedValue(new Error(MARKER));
    const thrown = await read(await status());
    for (const answer of [returned, thrown]) {
      expect(answer.status).toBe(503);
      expect(answer.body.error).toBe("store_unavailable");
    }
  });
});

describe("caching", () => {
  it("marks every answer as not to be stored", async () => {
    const answers = [
      await save(),
      await status(),
      await remove(),
      await remove(),
      await save("not json"),
    ];
    signIn(null);
    answers.push(await save(), await status(), await remove());
    signIn(user);
    answers.push(
      await encrypt(post({}, { origin: "https://elsewhere.example" })),
    );
    for (const answer of answers) {
      expect(answer.headers.get("cache-control")).toBe("no-store");
    }
    expect(answers.at(-1)!.status).toBe(403);
  });
});

describe.each([
  ["save", encrypt],
  ["remove", revoke],
])("%s body", (_name, route) => {
  it("refuses a body over 8 KiB before it is parsed", async () => {
    const answer = await read(await route(post(`${MARKER}`.repeat(500))));
    expect(answer.status).toBe(413);
  });

  it.each(["null", "[1]", `"${MARKER}"`, "7"])(
    "answers 400 for the body %s",
    async (body) => {
      expect((await read(await route(post(body)))).status).toBe(400);
    },
  );

  it("answers 400 for text that is not JSON", async () => {
    expect((await read(await route(post(MARKER)))).status).toBe(400);
  });
});

describe("the limit for save and remove", () => {
  it("is ten a minute for each user, whatever their address", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await save()).status).toBe(201);
      expect((await remove()).status).toBe(200);
    }
    for (const route of [save, remove]) {
      const response = await route();
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const answer = await read(response);
      expect(answer.status).toBe(429);
      expect(answer.body.error).toBe("rate_limited");
    }
    // A second user behind the same address is not affected.
    signIn(`${user}-other`);
    expect((await save()).status).toBe(201);
    expect((await remove()).status).toBe(200);
  });
});

describe("a failed chat with the user's own key", () => {
  const provider = (code: number) => async () => {
    await save();
    fetchMock.mockResolvedValue(new Response(MARKER, { status: code }));
  };
  const thrown = (name: string) => async () => {
    await save();
    fetchMock.mockRejectedValue(Object.assign(new Error(MARKER), { name }));
  };

  it.each([
    ["no key", async () => {}, 404, "no_key"],
    [
      "a key that cannot be read",
      async () => {
        await getKeyStore().saveKey({
          keyId: `key-${account}`,
          userId: user,
          provider: "openai",
          ciphertext: MARKER,
          secretVersion: 1,
          lastFour: "wxyz",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
      },
      409,
      "key_unreadable",
    ],
    [
      "a store that fails",
      async () => {
        vi.spyOn(getKeyStore(), "findLiveKey").mockResolvedValue(
          failed("metadata_store_error") as never,
        );
      },
      503,
      "store_unavailable",
    ],
    ["a 401 from the provider", provider(401), 502, "provider_error"],
    ["a 429 from the provider", provider(429), 502, "provider_error"],
    ["a 500 from the provider", provider(500), 502, "provider_error"],
    ["a network failure", thrown("TypeError"), 502, "provider_error"],
    ["a timeout", thrown("TimeoutError"), 502, "provider_error"],
    [
      "something thrown",
      async () => {
        vi.spyOn(getKeyStore(), "findLiveKey").mockRejectedValue(
          new Error(MARKER),
        );
      },
      503,
      "store_unavailable",
    ],
  ] as const)(
    "after %s: fixed answer, no operator key, no daily count",
    async (_name, arrange, code, error) => {
      await arrange();
      const answer = await read(await ask());
      expect(answer.status).toBe(code);
      expect(answer.body.error).toBe(error);
      expectNoOperator();
    },
  );

  it("does not repeat an unlisted provider name", async () => {
    const answer = await read(await ask({ byokProvider: MARKER }));
    expect(answer).toEqual({
      status: 400,
      body: { error: "Unsupported BYOK provider" },
    });
    expect(operator.quota).not.toHaveBeenCalled();
  });

  it("ends a stream that breaks with one fixed error event", async () => {
    await save();
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error(MARKER));
          },
        }),
      ),
    );
    const response = await ask();
    expect(await response.text()).toBe(
      'data: {"type":"error","message":"The answer from the model provider was cut off"}\n\n',
    );
    expect(logged()).not.toContain(MARKER);
    expectNoOperator();
  });

  it("cancels the provider call when the browser leaves", async () => {
    await save();
    let cancelled: boolean | undefined;
    const browser = new AbortController();
    fetchMock.mockImplementation(async (_url, init) => {
      browser.abort();
      cancelled = init!.signal!.aborted;
      throw init!.signal!.reason;
    });
    const response = await chat(
      new NextRequest("http://localhost/api/llm/chat", {
        method: "POST",
        body: JSON.stringify({ messages, byokProvider: "openai" }),
        signal: browser.signal,
      }),
    );
    expect(cancelled).toBe(true);
    expect(response.status).toBe(502);
    expectNoOperator();
  });

  it.each(["anthropic", "cohere"])(
    "answers that %s is not available yet, and sends nothing",
    async (provider) => {
      const find = vi.spyOn(getKeyStore(), "findLiveKey");
      const answer = await read(await ask({ byokProvider: provider }));
      expect(answer).toEqual({
        status: 422,
        body: {
          error: "provider_unavailable",
          message:
            "Chat with your own key is not available for this provider yet.",
        },
      });
      expect(find).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expectNoOperator();
    },
  );

  it.each<[string, Record<string, unknown>, string]>([
    ["a model that is not listed", { model: MARKER }, "unknown_model"],
    ["a model that is not text", { model: 4 }, "unknown_model"],
    ["a temperature above 2", { temperature: 2.1 }, "invalid_request"],
    ["a temperature below 0", { temperature: -0.1 }, "invalid_request"],
    ["a temperature as text", { temperature: "1" }, "invalid_request"],
    ["a null temperature", { temperature: null }, "invalid_request"],
    ["no tokens", { maxTokens: 0 }, "invalid_request"],
    ["a null limit", { maxTokens: null }, "invalid_request"],
    ["too many tokens", { maxTokens: 8193 }, "invalid_request"],
    ["part of a token", { maxTokens: 1.5 }, "invalid_request"],
    ["tokens as text", { maxTokens: "9" }, "invalid_request"],
  ])("refuses %s", async (_name, extra, error) => {
    await save();
    const answer = await read(await ask(extra));
    expect(answer.status).toBe(400);
    expect(answer.body.error).toBe(error);
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoOperator();
  });
});

describe("a chat with the user's own key", () => {
  const sentBody = () => JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));

  it("sends the default model and no sampling setting", async () => {
    await save();
    await ask({ temperature: 0.7, maxTokens: 8192 });
    expect(sentBody()).toEqual({
      model: "gpt-6-luna",
      messages,
      stream: true,
      max_completion_tokens: 8192,
    });
  });

  it("sends a listed model and the default limit when none is asked", async () => {
    await save();
    await ask({ model: "gpt-6.2-sol", temperature: 0 });
    expect(sentBody()).toEqual({
      model: "gpt-6.2-sol",
      messages,
      stream: true,
      max_completion_tokens: 8192,
    });
  });

  it("sends the limit that is asked", async () => {
    await save();
    await ask({ maxTokens: 100 });
    expect(sentBody().max_completion_tokens).toBe(100);
  });

  it("passes on that an answer was cut", async () => {
    await save();
    fetchMock.mockResolvedValue(
      new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
      ),
    );
    expect(await (await ask()).text()).toBe(
      'data: {"type":"chunk","content":"ok"}\n\ndata: {"type":"done","cut":"length"}\n\n',
    );
  });

  it("answers the chat events only, without provider headers", async () => {
    await save();
    fetchMock.mockResolvedValue(
      new Response(DONE_STREAM, {
        headers: { "Set-Cookie": `a=${MARKER}`, "x-request-id": MARKER },
      }),
    );
    const response = await ask();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-request-id")).toBeNull();
    expect(await response.text()).toBe(
      'data: {"type":"chunk","content":"ok"}\n\ndata: {"type":"done"}\n\n',
    );
    expect(logged()).not.toContain(MARKER);
    expectNoOperator();
  });
});

describe("answers to a store failure of any kind", () => {
  it.each<[string, number, string]>([
    ["key_not_found", 404, "no_key"],
    ["key_revoked", 404, "no_key"],
    ["invalid_ciphertext", 409, "key_unreadable"],
    ["decryption_failed", 409, "key_unreadable"],
    ["rate_limit_exceeded", 429, "rate_limited"],
    ["encryption_failed", 503, "store_unavailable"],
    ["metadata_store_error", 503, "store_unavailable"],
    ["audit_log_error", 503, "store_unavailable"],
    ["unauthenticated", 503, "store_unavailable"],
  ])("is fixed for %s", async (kind, code, error) => {
    vi.spyOn(getKeyStore(), "findLiveKey").mockResolvedValue(
      failed(kind) as never,
    );
    const answer = await read(await ask());
    expect(answer.status).toBe(code);
    expect(answer.body.error).toBe(error);
    expect(answer.body.message).not.toContain("from the store");
    expectNoOperator();
  });
});

describe("a signed-out caller", () => {
  it.each([
    ["save", () => save()],
    ["status", () => status()],
    ["remove", () => remove()],
    ["own-key chat", () => ask()],
  ])("gets 401 from %s", async (_name, call) => {
    signIn(null);
    // The operator has a key, so an operator chat would be let in.
    expect(operator.key()).toBeTruthy();
    const answer = await read(await call());
    expect(answer.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the log line for something thrown", () => {
  it("names the kind, the code and the frames, never the message", async () => {
    const error = Object.assign(new Error(`${MARKER}\n    at ${MARKER}:1:1`), {
      code: "SOME_CODE_1",
    });
    vi.spyOn(getKeyStore(), "saveKey").mockRejectedValue(error);
    await read(await save());
    expect(logged()).toContain("SOME_CODE_1");
    expect(logged()).toContain("answers.test.ts");
  });

  it("leaves out a code that is not a plain name", async () => {
    vi.spyOn(getKeyStore(), "saveKey").mockRejectedValue(
      Object.assign(new Error("x"), { code: `SOME ${MARKER}` }),
    );
    await read(await save());
  });

  it.each([
    ["save", () => save()],
    ["own-key chat", () => ask()],
  ])("shows a missing secret from %s", async (_name, call) => {
    vi.stubEnv("SERVER_ENCRYPTION_SECRET", "");
    const answer = await read(await call());
    expect(answer.status).toBe(503);
    expect(answer.body.error).toBe("store_unavailable");
    expect(logged()).toContain("BYOK_SECRET_MISSING");
  });

  it.each([
    ["save", () => save()],
    ["own-key chat", () => ask()],
  ])("shows an unusable secret from %s", async (_name, call) => {
    // `read` checks that the value, which holds the marker, is not logged.
    vi.stubEnv("SERVER_ENCRYPTION_SECRET", `${MARKER} unusable`);
    const answer = await read(await call());
    expect(answer.status).toBe(503);
    expect(answer.body.error).toBe("store_unavailable");
    expect(logged()).toContain("BYOK_SECRET_INVALID");
    expect(logged()).not.toContain("BYOK_SECRET_MISSING");
  });
});

describe("the window of the limit for save and remove", () => {
  afterEach(() => vi.useRealTimers());

  it("is one minute, and is checked before the body is read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 10; i++) await remove();
    vi.advanceTimersByTime(59_000);
    expect((await remove(`"${"x".repeat(9000)}"`)).status).toBe(429);
    vi.advanceTimersByTime(1_001);
    expect((await remove()).status).toBe(404);
  });
});
