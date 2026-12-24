// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth.js", () => ({ authOptions: {} }));

import { getServerSession } from "next-auth";
import { clearByokCache, getKeyStore } from "@/lib/byok-wire.js";
import { POST as encrypt } from "../encrypt/route";
import { POST as proxy } from "../proxy/route";
import { POST as revoke } from "../revoke/route";
import { GET as status } from "../status/route";
import { POST as chat } from "../../llm/chat/route";

// Made-up, obviously non-secret test values.
const API_KEY = `sk-ant-${"x".repeat(36)}wxyz`;
const STALE = "v2:1:a-value-an-old-browser-still-holds";

const signIn = (sub: string | null) =>
  vi
    .mocked(getServerSession)
    .mockResolvedValue(sub ? ({ user: { sub } } as never) : null);

const post = (body: unknown) =>
  new NextRequest("http://localhost/api/byok", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const save = () => encrypt(post({ apiKey: API_KEY, provider: "anthropic" }));
const callProxy = () =>
  proxy(post({ provider: "anthropic", payload: { n: 1 }, ciphertext: STALE }));
const callChat = (extra: Record<string, unknown> = {}) =>
  chat(
    post({
      messages: [{ role: "user", content: "hi" }],
      byokProvider: "anthropic",
      ...extra,
    }),
  );
const hasKeys = async () => (await (await status()).json()).hasKeys;

describe("own-key routes", () => {
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response('{"ok":true}'),
  );

  beforeEach(async () => {
    vi.stubEnv(
      "SERVER_ENCRYPTION_SECRET",
      Buffer.alloc(32, 7).toString("base64"),
    );
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("BYOK_DB_PATH", ":memory:");
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    fetchMock.mockClear();
    await clearByokCache();
  });

  afterEach(async () => {
    await clearByokCache();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("calls the provider with the stored key and ignores a sent ciphertext", async () => {
    signIn("user-use");
    const saved = await save();
    expect(saved.status).toBe(201);
    // No stored or encrypted value comes back.
    expect(await saved.json()).toEqual({
      keyId: expect.any(String),
      provider: "anthropic",
      lastFour: "wxyz",
      createdAt: expect.any(String),
    });
    expect(await hasKeys()).toBe(true);

    const proxied = await callProxy();
    expect(proxied.status).toBe(200);
    expect(await proxied.json()).toEqual({ data: { ok: true } });

    for (const extra of [{}, { byokCiphertext: STALE }]) {
      const streamed = await callChat(extra);
      expect(streamed.status).toBe(200);
      expect(streamed.headers.get("x-byok-rotated-ciphertext")).toBeNull();
      expect(await streamed.text()).toBe('{"ok":true}');
    }

    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) {
      const auth = { Authorization: `Bearer ${API_KEY}` };
      expect(init?.headers).toMatchObject(auth);
      expect(String(init?.body)).not.toContain(STALE);
    }
  });

  it("revokes only the signed-in user's key, and takes a new one after", async () => {
    signIn(null);
    expect((await callChat()).status).toBe(401);
    signIn("user-owner");
    await save();
    signIn("user-other");
    expect((await revoke(post({ provider: "anthropic" }))).status).toBe(404);
    expect((await callProxy()).status).toBe(404);
    expect((await callChat()).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();

    signIn("user-owner");
    expect(await hasKeys()).toBe(true);
    const revoked = await revoke(post({ provider: "anthropic" }));
    expect(await revoked.json()).toEqual({ revoked: true });
    expect((await callProxy()).status).toBe(404);
    expect((await callChat()).status).toBe(404);
    expect(await hasKeys()).toBe(false);
    expect((await revoke(post({ provider: "anthropic" }))).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();

    expect((await save()).status).toBe(201);
    expect((await callProxy()).status).toBe(200);
  });

  it("answers 400 to a chat when the stored key cannot be decrypted", async () => {
    signIn("user-garbled");
    await getKeyStore().saveKey({
      keyId: "key-garbled",
      userId: "user-garbled",
      provider: "anthropic",
      ciphertext: "made-up-unreadable-value",
      secretVersion: 1,
      lastFour: "wxyz",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect((await callChat()).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores a user id sent in the body", async () => {
    signIn("user-victim");
    await save();
    signIn("user-attacker");
    const userId = "user-victim";
    const body = { provider: "anthropic", payload: {}, userId };

    expect((await proxy(post(body))).status).toBe(404);
    expect((await revoke(post(body))).status).toBe(404);
    expect((await callChat({ userId })).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
    signIn("user-victim");
    expect(await hasKeys()).toBe(true);
  });

  it("answers 500, not revoked, when revoking fails twice", async () => {
    signIn("user-stuck");
    await save();
    const stuck = vi
      .spyOn(getKeyStore(), "revokeKey")
      .mockResolvedValue({ success: true, value: false } as never);

    const response = await revoke(post({ provider: "anthropic" }));

    expect(stuck).toHaveBeenCalledTimes(2);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "The key could not be revoked",
    });
    expect(await hasKeys()).toBe(true);
  });
});
