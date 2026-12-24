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
const API_KEY = `sk-ant-${MARKER}-wxyz`;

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

const save = (body: unknown = { apiKey: API_KEY, provider: "anthropic" }) =>
  encrypt(post(body));
const remove = (body: unknown = { provider: "anthropic" }) =>
  revoke(post(body));
const messages = [{ role: "user", content: "hi" }];
const ask = (extra: Record<string, unknown> = {}) =>
  chat(post({ messages, byokProvider: "anthropic", ...extra }));

const fetchMock = vi.fn<typeof fetch>();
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
  error: { kind, message: `${MARKER} from the store`, provider: "anthropic" },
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
  fetchMock.mockImplementation(async () => new Response("data: [DONE]\n\n"));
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
    const stored = await getKeyStore().findLiveKey(user, "anthropic");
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
          provider: "anthropic",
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
          provider: "anthropic",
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
      500,
      "The request could not be completed.",
    ],
  ] as const)(
    "after %s: fixed answer, no operator key, no daily count",
    async (_name, arrange, code, error) => {
      await arrange();
      const answer = await read(await ask());
      expect(answer.status).toBe(code);
      expect(answer.body.error).toBe(error);
      expect(operator.provider).not.toHaveBeenCalled();
      expect(operator.key).not.toHaveBeenCalled();
      expect(operator.quota).not.toHaveBeenCalled();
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

  it("ends a stream that breaks without the runtime's text", async () => {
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
    const failure = await response.text().then(
      () => "",
      (error: Error) => error.message,
    );
    expect(failure).not.toContain(MARKER);
    expect(logged()).not.toContain(MARKER);
    expect(operator.provider).not.toHaveBeenCalled();
    expect(operator.quota).not.toHaveBeenCalled();
  });
});
