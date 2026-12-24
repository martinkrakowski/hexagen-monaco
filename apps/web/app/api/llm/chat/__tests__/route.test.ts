import { describe, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { UserSecretVaultPort } from "@hexagen/web-driver";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";

vi.mock(
  "next-auth/jwt",
  async () =>
    (await import("../../../../../test-support/signed-in")).signedInJwt,
);
// Mock the route's boundaries: an anonymous session, server-key resolution +
// provider wiring, the BYOK use case (whose module transitively imports SQLite),
// and the server-chat use case (its stream is irrelevant to the rate-limit path
// under test). The shared fixed-window limiter and the in-memory free-tier
// quota store run for real.
vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => null) }));
vi.mock("@/lib/auth.js", () => ({ authOptions: {} }));
vi.mock("@/lib/wire.shared", () => ({
  createLLMProvider: vi.fn(() => ({})),
  resolveWebLlmApiKey: vi.fn(() => "server-key"),
}));
vi.mock("@/lib/byok-wire.js", () => ({ getProxyRequestUseCase: vi.fn() }));
const fetchWithCsrf = vi.hoisted(() =>
  vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/csrf-fetch", () => ({ fetchWithCsrf }));
vi.mock("@hexagen/agentic-interaction", () => ({
  HandleServerChatUseCase: class {
    async handleRequest() {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }
  },
}));

import { POST } from "../route";
import { getProxyRequestUseCase } from "@/lib/byok-wire.js";
import { createLLMProvider } from "@/lib/wire.shared";
import { useCloudLLM } from "../../../../../features/governance-assistant/hooks/useCloudLlm";

// An anonymous chat POST with NO forwarding headers (no X-Forwarded-For /
// X-Real-IP) and only a distinguishing User-Agent — the header-less case where
// the route must NOT collapse callers into one shared rate-limit bucket.
function headerlessPost(userAgent: string): NextRequest {
  return new NextRequest("http://localhost/api/llm/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": userAgent,
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
}

describe("POST /api/llm/chat — anonymous rate-limit keying", () => {
  it("keys header-less anonymous callers per-caller, not into one shared 'anon' bucket", async () => {
    // No X-Forwarded-For / X-Real-IP: the route must hand the shared limiter the
    // authenticated principal (undefined here) — NOT a route-local "anon"
    // sentinel — so the limiter derives its own per-caller key (a User-Agent /
    // Accept-Language fingerprint when no IP is present). Passing "anon" would
    // collapse every header-less anonymous caller into ONE bucket, letting a
    // single caller exhaust the window for all of them.

    // Caller A fills its OWN window: 10 allowed, the 11th confirms it is full.
    let aRes: Response | null = null;
    for (let i = 0; i < 11; i++) aRes = await POST(headerlessPost("agent-A"));
    assert.strictEqual(aRes!.status, 429);

    // A distinct header-less caller must be unaffected. A shared "anon" bucket
    // would already be exhausted by A, throttling B on its first request.
    const bRes = await POST(headerlessPost("agent-B"));
    assert.strictEqual(bRes.status, 200);
  });
});

function chatPost(messages: unknown[], agent: string): NextRequest {
  return new NextRequest("http://localhost/api/llm/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": agent },
    body: JSON.stringify({ messages }),
  });
}

describe("POST /api/llm/chat — message checks", () => {
  const text = (length: number) => ({
    role: "user",
    content: "a".repeat(length),
  });

  it.each([
    ["an unlisted role", [{ role: "tool", content: "hi" }]],
    ["non-text content", [{ role: "user", content: ["hi"] }]],
    ["a null entry", [null]],
    [
      "a later system message",
      [
        { role: "user", content: "u" },
        { role: "system", content: "s" },
      ],
    ],
    [
      "a second system message",
      [
        { role: "system", content: "s" },
        { role: "system", content: "t" },
      ],
    ],
    ["too many messages", Array.from({ length: 201 }, () => text(1))],
    ["an oversized message", [text(200_001)]],
    ["an oversized total", [text(150_000), text(150_000), text(150_000)]],
  ])("answers 400 for %s", async (name, messages) => {
    const response = await POST(chatPost(messages, name));
    assert.strictEqual(response.status, 400);
  });

  it("accepts the three listed roles, including an empty turn", async () => {
    const response = await POST(
      chatPost(
        [
          { role: "system", content: "s" },
          { role: "user", content: "u" },
          { role: "assistant", content: "" },
        ],
        "listed-roles",
      ),
    );
    assert.strictEqual(response.status, 200);
  });
});

function rawPost(body: string, agent: string): NextRequest {
  return new NextRequest("http://localhost/api/llm/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": agent },
    body,
  });
}

describe("POST /api/llm/chat — what the web chat sends", () => {
  // A request names `provider` also for the operator's model; only
  // `byokProvider` selects the user's own key.
  it("answers the hook's request with the operator's model", async () => {
    fetchWithCsrf.mockResolvedValue(
      new Response(JSON.stringify({ error: "stop here" }), { status: 400 }),
    );
    const vault = {
      retrieve: async () => ({ success: true, value: "made-up-value" }),
    } as unknown as UserSecretVaultPort;
    const { result } = renderHook(() => useCloudLLM());
    act(() => result.current.setVault(vault));
    await act(() =>
      result.current.sendMessage("hi", { provider: "openai", model: "m" }),
    );
    const sent = String(fetchWithCsrf.mock.calls[0][1].body);
    assert.strictEqual(JSON.parse(sent).provider, "openai");
    vi.mocked(createLLMProvider).mockClear();

    const response = await POST(rawPost(sent, "web-chat"));

    assert.strictEqual(response.status, 200);
    assert.strictEqual(vi.mocked(createLLMProvider).mock.calls.length, 1);
    assert.strictEqual(vi.mocked(getProxyRequestUseCase).mock.calls.length, 0);
  });
});

describe("POST /api/llm/chat — body and failures", () => {
  it("refuses a body over 2 MiB before it is parsed", async () => {
    const response = await POST(
      rawPost("x".repeat(2 * 1024 * 1024 + 1), "too-large"),
    );
    assert.strictEqual(response.status, 413);
  });

  it("accepts the largest messages it allows, in three-byte characters", async () => {
    const content = "\u20ac".repeat(200_000);
    const response = await POST(
      chatPost(
        [
          { role: "user", content },
          { role: "assistant", content },
        ],
        "largest",
      ),
    );
    assert.strictEqual(response.status, 200);
  });

  it.each(["null", "[]", '"text"', "7"])(
    "answers 400 for the body %s",
    async (body) => {
      const response = await POST(rawPost(body, `shape-${body}`));
      assert.strictEqual(response.status, 400);
    },
  );

  it("answers a fixed text for a thrown error and logs its name only", async () => {
    const marker = "MARKER0do0not0show";
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(createLLMProvider).mockImplementationOnce(() => {
      throw new TypeError(marker);
    });
    const response = await POST(
      chatPost([{ role: "user", content: "hi" }], "thrown"),
    );
    assert.strictEqual(response.status, 500);
    assert.deepStrictEqual(await response.json(), {
      error: "The request could not be completed.",
    });
    assert.deepStrictEqual(log.mock.calls, [
      ["[Server Chat] Error handling request:", "TypeError"],
    ]);
    log.mockRestore();
  });
});

describe("POST /api/llm/chat — limit and body order", () => {
  it("answers 429 to a limited caller without reading the body", async () => {
    for (let i = 0; i < 10; i++) await POST(headerlessPost("limited"));
    const pull = vi.fn(
      (controller: ReadableStreamDefaultController<Uint8Array>) => {
        controller.close();
      },
    );
    const request = new NextRequest("http://localhost/api/llm/chat", {
      method: "POST",
      headers: { "User-Agent": "limited" },
      // No buffering, so `pull` runs only when the body is read.
      body: new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 }),
      duplex: "half",
    });

    const response = await POST(request);

    assert.strictEqual(response.status, 429);
    assert.strictEqual(pull.mock.calls.length, 0);
    assert.strictEqual(request.bodyUsed, false);
  });

  it("serves a signed-in caller under the limit", async () => {
    vi.mocked(getServerSession).mockResolvedValueOnce({
      user: { sub: "signed-in-under-limit" },
    });
    const response = await POST(headerlessPost("signed-in"));
    assert.strictEqual(response.status, 200);
  });
});
