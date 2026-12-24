import { afterEach, beforeEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => {
  return {
    getServerSession: vi.fn(),
    getKeyStore: vi.fn(),
    listLiveKeys: vi.fn(),
    resolveActiveGenerationModel: vi.fn(),
  };
});

vi.mock("next-auth", () => ({
  getServerSession: mocks.getServerSession,
}));

vi.mock("@/lib/auth.js", () => ({
  authOptions: {},
}));

vi.mock("@/lib/byok-wire.js", () => ({
  getKeyStore: mocks.getKeyStore,
}));

vi.mock("../../../lib/wire.server", () => ({
  resolveActiveGenerationModel: mocks.resolveActiveGenerationModel,
}));

const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.OPENAI_API_KEY = "";
  process.env.ANTHROPIC_API_KEY = "";
  process.env.COHERE_API_KEY = "";

  mocks.getKeyStore.mockReturnValue({ listLiveKeys: mocks.listLiveKeys });

  mocks.resolveActiveGenerationModel.mockReturnValue("test-model");
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...originalEnv };
});

test("hasByokKey correctly reflects per-provider status rather than an aggregate", async () => {
  mocks.getServerSession.mockResolvedValue({ user: { sub: "test-user-1" } });

  mocks.listLiveKeys.mockResolvedValue({
    success: true,
    value: [{ provider: "openai" }],
  });

  const { GET } = await import("../route");

  const res = await GET();
  expect(res.status).toBe(200);

  const payload = await res.json();
  expect(mocks.listLiveKeys.mock.calls).toEqual([["test-user-1"]]);

  const openaiCap = payload.capabilities.find(
    (c: { provider: string }) => c.provider === "openai",
  );
  const anthropicCap = payload.capabilities.find(
    (c: { provider: string }) => c.provider === "anthropic",
  );

  expect(openaiCap.hasByokKey).toBe(true);
  expect(anthropicCap.hasByokKey).toBe(false);
  expect(openaiCap.status).toBe("byok_key");
  expect(anthropicCap.status).toBe("no_keys_configured");
});

test("a key lookup Result error returns HTTP 500", async () => {
  mocks.getServerSession.mockResolvedValue({ user: { sub: "test-user-1" } });

  mocks.listLiveKeys.mockResolvedValue({
    success: false,
    error: new Error("db down"),
  });

  const { GET } = await import("../route");

  const res = await GET();
  expect(res.status).toBe(500);

  const payload = await res.json();
  expect(payload.error).toBe("Unable to check BYOK key status");
});

test("metadata-store error messages are not returned to the client", async () => {
  mocks.getServerSession.mockResolvedValue({ user: { sub: "test-user-1" } });

  const internal =
    "SQLITE_ERROR: no such table metadata_keys at /var/db/byok.sqlite";
  mocks.listLiveKeys.mockResolvedValue({
    success: false,
    error: new Error(internal),
  });

  const { GET } = await import("../route");

  const res = await GET();
  expect(res.status).toBe(500);

  const body = JSON.stringify(await res.json());
  // Population guard: the redaction claims below are vacuous on an empty
  // body — {} contains none of the secrets either. Prove the route said
  // something before proving it did not say the wrong thing.
  expect(body.length).toBeGreaterThan(2);
  expect(body).toContain("error");
  expect(body).not.toContain(internal);
  expect(body).not.toContain("SQLITE_ERROR");
  expect(body).not.toContain("/var/db/byok.sqlite");
});

test("no answer may be stored by a cache", async () => {
  const { GET } = await import("../route");
  const answers = [];
  mocks.getServerSession.mockResolvedValue(null);
  answers.push(await GET());
  mocks.getServerSession.mockResolvedValue({ user: { sub: "test-user-1" } });
  mocks.listLiveKeys.mockResolvedValue({ success: true, value: [] });
  answers.push(await GET());
  mocks.listLiveKeys.mockResolvedValue({ success: false, error: new Error() });
  answers.push(await GET());

  expect(answers.map((res) => res.headers.get("cache-control"))).toEqual([
    "no-store",
    "no-store",
    "no-store",
  ]);
});

test.each([
  ["signed out", null],
  ["signed in", { user: { sub: "test-user-1" } }],
])("says whether architecture changes are on, %s", async (_, session) => {
  mocks.getServerSession.mockResolvedValue(session);
  mocks.listLiveKeys.mockResolvedValue({ success: true, value: [] });
  const { GET } = await import("../route");

  for (const [setting, expected] of [
    ["on", true],
    ["", false],
    ["true", false],
  ] as const) {
    process.env.ARCHITECTURE_CHANGES = setting;
    const payload = await (await GET()).json();
    expect(payload.architectureChanges).toBe(expected);
  }
});
