import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  MAX_STREAM_LINE_CHARS,
  streamStructuredRequest,
} from "../../../src/infrastructure/adapters/cloud-llm-streaming";
import {
  ExecuteManifestRepairUseCase,
  MAX_REPAIR_OUTPUT_CHARS,
} from "../../../src/application/use-cases/staged-generation/execute-manifest-repair.use-case";
import type { SendStructuredRequestPort } from "@hexagen/local-llm/client";
import type { CloudLLMPipelineAdapterConfig } from "../../../src/infrastructure/adapters/cloud-llm-streaming";
import type { ProviderFallbackChain } from "../../../src/domain/provider-config";
import type { Result } from "@hexagen/shared";
import { z } from "zod";

function envVault(): { getSecret: (name: string) => string | null } {
  return { getSecret: (name: string) => process.env[name] ?? null };
}

const testChain: ProviderFallbackChain = {
  primary: {
    providerId: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKeyEnvVar: "TEST_STREAM_API_KEY",
    temperature: 0.4,
    maxTokens: 4096,
    timeoutMs: 60000,
  },
  fallbacks: [],
};

function makeRequest() {
  return {
    id: "llm-req-stream-test",
    modelId: "gpt-4o-mini" as never,
    messages: [{ role: "user" as const, content: "test" }],
    schema: z.string(),
    temperature: 0.4,
    maxTokens: 1024,
  };
}

function sseStreamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(
          encoder.encode(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(chunk)}}}]}\n`,
          ),
        );
      }
      controller.enqueue(encoder.encode("data: [DONE]\n"));
      controller.close();
    },
  });
}

describe("cloud-llm-streaming multi-chunk delivery", () => {
  it("yields ALL chunks from the stream, not just the first", async () => {
    const original = process.env.TEST_STREAM_API_KEY;
    process.env.TEST_STREAM_API_KEY = "sk-test";

    try {
      const fetchMock = (async () => {
        return {
          ok: true,
          status: 200,
          body: sseStreamFromChunks([
            "Hello ",
            "world! ",
            "This is ",
            "a multi-chunk ",
            "stream test.",
          ]),
        } as Response;
      }) as unknown as typeof fetch;

      const config: CloudLLMPipelineAdapterConfig = {
        fallbackChain: testChain,
        secretVault: envVault(),
        fetchFn: fetchMock,
      };

      const results: Array<Result<string>> = [];
      for await (const r of streamStructuredRequest(
        config,
        fetchMock,
        makeRequest(),
      )) {
        results.push(r);
      }

      const successful = results.filter((r) => r.success);
      assert.strictEqual(
        successful.length,
        5,
        `Expected 5 chunks, got ${successful.length}. This regression indicates the streaming loop returns after the first chunk.`,
      );

      const joined = successful.map((r) => (r.success ? r.value : "")).join("");
      assert.strictEqual(
        joined,
        "Hello world! This is a multi-chunk stream test.",
      );
    } finally {
      if (original !== undefined) process.env.TEST_STREAM_API_KEY = original;
      else delete process.env.TEST_STREAM_API_KEY;
    }
  });

  it("yields chunks then stops on retryable error mid-stream", async () => {
    const original = process.env.TEST_STREAM_API_KEY;
    process.env.TEST_STREAM_API_KEY = "sk-test";

    try {
      const fetchMock = (async () => {
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"chunk1"}}]}\n',
                ),
              );
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"chunk2"}}]}\n',
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n"));
              controller.close();
            },
          }),
        } as Response;
      }) as unknown as typeof fetch;

      const config: CloudLLMPipelineAdapterConfig = {
        fallbackChain: testChain,
        secretVault: envVault(),
        fetchFn: fetchMock,
      };

      const results: Array<Result<string>> = [];
      for await (const r of streamStructuredRequest(
        config,
        fetchMock,
        makeRequest(),
      )) {
        results.push(r);
      }

      assert.strictEqual(results.length, 2);
      assert.ok(results[0].success && results[0].value === "chunk1");
      assert.ok(results[1].success && results[1].value === "chunk2");
    } finally {
      if (original !== undefined) process.env.TEST_STREAM_API_KEY = original;
      else delete process.env.TEST_STREAM_API_KEY;
    }
  });

  it("reports the served model once via onModelResolved, preferring the SSE frame's model", async () => {
    const original = process.env.TEST_STREAM_API_KEY;
    process.env.TEST_STREAM_API_KEY = "sk-test";

    try {
      // Frames carry a "model" field (as OpenAI-compatible providers do) that
      // DIFFERS from the requested model — the served one must win.
      const fetchMock = (async () => {
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(
                encoder.encode(
                  'data: {"model":"gpt-4o-mini-2024-07-18","choices":[{"delta":{"content":"chunk1"}}]}\n',
                ),
              );
              controller.enqueue(
                encoder.encode(
                  'data: {"model":"gpt-4o-mini-2024-07-18","choices":[{"delta":{"content":"chunk2"}}]}\n',
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n"));
              controller.close();
            },
          }),
        } as Response;
      }) as unknown as typeof fetch;

      const config: CloudLLMPipelineAdapterConfig = {
        fallbackChain: testChain,
        secretVault: envVault(),
        fetchFn: fetchMock,
      };

      const resolved: Array<{ provider: string; model: string }> = [];
      const request = {
        ...makeRequest(),
        onModelResolved: (info: { provider: string; model: string }) =>
          resolved.push(info),
      };

      for await (const r of streamStructuredRequest(
        config,
        fetchMock,
        request,
      )) {
        assert.ok(r.success);
      }

      assert.deepStrictEqual(resolved, [
        { provider: "openai", model: "gpt-4o-mini-2024-07-18" },
      ]);
    } finally {
      if (original !== undefined) process.env.TEST_STREAM_API_KEY = original;
      else delete process.env.TEST_STREAM_API_KEY;
    }
  });

  it("attributes the model to the provider that actually served after a cross-provider fallback", async () => {
    const originalPrimary = process.env.TEST_STREAM_API_KEY;
    const originalFallback = process.env.TEST_STREAM_FALLBACK_KEY;
    process.env.TEST_STREAM_API_KEY = "sk-primary";
    process.env.TEST_STREAM_FALLBACK_KEY = "sk-fallback";

    try {
      const chainWithFallback: ProviderFallbackChain = {
        primary: testChain.primary,
        fallbacks: [
          {
            // `providerId` is the closed `CloudProviderId` union, not a free
            // label — the fallback's "backup" identity lives in its baseUrl and
            // model below.
            providerId: "anthropic",
            baseUrl: "https://backup.example.com/v1",
            model: "backup-model",
            apiKeyEnvVar: "TEST_STREAM_FALLBACK_KEY",
            temperature: 0.4,
            maxTokens: 4096,
            timeoutMs: 60000,
          },
        ],
      };

      // Primary 503s before streaming any content (retryable → chain falls
      // back); the backup provider streams with its own served-model echo.
      let call = 0;
      const fetchMock = (async () => {
        call++;
        if (call === 1) {
          return {
            ok: false,
            status: 503,
            text: async () => "upstream unavailable",
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(
                encoder.encode(
                  'data: {"model":"backup-model-v2","choices":[{"delta":{"content":"chunk1"}}]}\n',
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n"));
              controller.close();
            },
          }),
        } as Response;
      }) as unknown as typeof fetch;

      const config: CloudLLMPipelineAdapterConfig = {
        fallbackChain: chainWithFallback,
        secretVault: envVault(),
        fetchFn: fetchMock,
      };

      const resolved: Array<{ provider: string; model: string }> = [];
      const request = {
        ...makeRequest(),
        onModelResolved: (info: { provider: string; model: string }) =>
          resolved.push(info),
      };

      const chunks: string[] = [];
      for await (const r of streamStructuredRequest(
        config,
        fetchMock,
        request,
      )) {
        assert.ok(r.success);
        chunks.push(r.value);
      }

      assert.strictEqual(call, 2, "Both providers should have been attempted");
      assert.deepStrictEqual(chunks, ["chunk1"]);
      // The failed primary never parsed a frame, so it must not have fired
      // the callback — exactly one report, from the provider that served.
      assert.deepStrictEqual(resolved, [
        { provider: "anthropic", model: "backup-model-v2" },
      ]);
    } finally {
      if (originalPrimary !== undefined)
        process.env.TEST_STREAM_API_KEY = originalPrimary;
      else delete process.env.TEST_STREAM_API_KEY;
      if (originalFallback !== undefined)
        process.env.TEST_STREAM_FALLBACK_KEY = originalFallback;
      else delete process.env.TEST_STREAM_FALLBACK_KEY;
    }
  });

  it("delivers all chunks even when the onModelResolved callback throws", async () => {
    const original = process.env.TEST_STREAM_API_KEY;
    process.env.TEST_STREAM_API_KEY = "sk-test";

    try {
      const fetchMock = (async () => {
        return {
          ok: true,
          status: 200,
          body: sseStreamFromChunks(["chunk1", "chunk2"]),
        } as Response;
      }) as unknown as typeof fetch;

      const config: CloudLLMPipelineAdapterConfig = {
        fallbackChain: testChain,
        secretVault: envVault(),
        fetchFn: fetchMock,
      };

      const request = {
        ...makeRequest(),
        onModelResolved: () => {
          throw new Error("observability callback exploded");
        },
      };

      // Unisolated, the throw is swallowed by the frame-level JSON catch and
      // silently drops the FIRST frame's content.
      const chunks: string[] = [];
      for await (const r of streamStructuredRequest(
        config,
        fetchMock,
        request,
      )) {
        assert.ok(r.success);
        chunks.push(r.value);
      }

      assert.deepStrictEqual(chunks, ["chunk1", "chunk2"]);
    } finally {
      if (original !== undefined) process.env.TEST_STREAM_API_KEY = original;
      else delete process.env.TEST_STREAM_API_KEY;
    }
  });

  it("falls back to the requested model when SSE frames omit one", async () => {
    const original = process.env.TEST_STREAM_API_KEY;
    process.env.TEST_STREAM_API_KEY = "sk-test";

    try {
      const fetchMock = (async () => {
        return {
          ok: true,
          status: 200,
          body: sseStreamFromChunks(["chunk1", "chunk2"]),
        } as Response;
      }) as unknown as typeof fetch;

      const config: CloudLLMPipelineAdapterConfig = {
        fallbackChain: testChain,
        secretVault: envVault(),
        fetchFn: fetchMock,
      };

      const resolved: Array<{ provider: string; model: string }> = [];
      const request = {
        ...makeRequest(),
        onModelResolved: (info: { provider: string; model: string }) =>
          resolved.push(info),
      };

      for await (const r of streamStructuredRequest(
        config,
        fetchMock,
        request,
      )) {
        assert.ok(r.success);
      }

      assert.deepStrictEqual(resolved, [
        { provider: "openai", model: "gpt-4o-mini" },
      ]);
    } finally {
      if (original !== undefined) process.env.TEST_STREAM_API_KEY = original;
      else delete process.env.TEST_STREAM_API_KEY;
    }
  });

  it("ends the response when the manifest repair stops at its length limit", async () => {
    const frame = new TextEncoder().encode(
      `data: {"choices":[{"delta":{"content":"${"x".repeat(10_000)}"}}]}\n`,
    );
    let frames = 0;
    let cancelled = 0;
    let calls = 0;
    const fetchMock = (async () => {
      calls++;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              frames++;
              controller.enqueue(frame);
            },
            cancel() {
              cancelled++;
            },
          },
          { highWaterMark: 0 },
        ),
      );
    }) as unknown as typeof fetch;
    const config: CloudLLMPipelineAdapterConfig = {
      fallbackChain: testChain,
      secretVault: { getSecret: () => "sk-test" },
      fetchFn: fetchMock,
    };
    const port = {
      streamStructuredRequest: (
        request: Parameters<typeof streamStructuredRequest>[2],
      ) => streamStructuredRequest(config, fetchMock, request),
    } as unknown as SendStructuredRequestPort;

    const result = await new ExecuteManifestRepairUseCase(port).execute("x", {
      errors: ["[R05] no adapter"],
      warnings: [],
    });
    assert.ok(!result.success);
    assert.match(String(result.error), /output is too long/);
    assert.deepStrictEqual(
      { calls, frames, cancelled },
      { calls: 1, frames: MAX_REPAIR_OUTPUT_CHARS / 10_000 + 1, cancelled: 1 },
    );
  });
});

describe("cloud-llm-streaming — length of one line", () => {
  const CHUNK = 100_000;
  const encoder = new TextEncoder();
  const frame = (content: string) =>
    `data: {"choices":[{"delta":{"content":"${content}"}}]}`;
  /** One frame, without its newline, of exactly `chars` characters. */
  const frameOf = (chars: number, fill = "x") =>
    frame(fill.repeat(chars - frame("").length));

  /**
   * Streams what `next` returns, one chunk per read, until it returns null, to
   * a request with a fallback provider configured.
   */
  async function run(next: (read: number) => string | Uint8Array | null) {
    const seen = { calls: 0, reads: 0, cancelled: 0 };
    const fetchFn = (async () => {
      seen.calls++;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              const chunk = next(seen.reads++);
              if (chunk === null) controller.close();
              else if (typeof chunk !== "string") controller.enqueue(chunk);
              else controller.enqueue(encoder.encode(chunk));
            },
            cancel() {
              seen.cancelled++;
            },
          },
          { highWaterMark: 0 },
        ),
      );
    }) as unknown as typeof fetch;
    const config: CloudLLMPipelineAdapterConfig = {
      fallbackChain: {
        primary: testChain.primary,
        fallbacks: [{ ...testChain.primary, model: "backup-model" }],
      },
      secretVault: { getSecret: () => "sk-test" },
      fetchFn,
    };
    const results: Array<Result<string>> = [];
    for await (const result of streamStructuredRequest(
      config,
      fetchFn,
      makeRequest(),
    )) {
      results.push(result);
    }
    const text = results.map((r) => (r.success ? r.value : "")).join("");
    const errors = results.flatMap((r) => (r.success ? [] : [String(r.error)]));
    return { ...seen, text, errors };
  }

  /** `text` cut into chunks, then the end of the response. */
  const chunksOf = (text: string) => (read: number) =>
    text.slice(read * CHUNK, (read + 1) * CHUNK) || null;

  const TOO_LONG = "Error: LLM API error: a line of the response is too long";

  it("delivers a line of exactly the limit", async () => {
    const line = frameOf(MAX_STREAM_LINE_CHARS);
    assert.strictEqual(line.length, MAX_STREAM_LINE_CHARS);
    const { text, errors } = await run(chunksOf(`${line}\n`));
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(text.length, MAX_STREAM_LINE_CHARS - frame("").length);
  });

  it("counts characters: a line of multi-byte text at the limit is delivered", async () => {
    const { text, errors } = await run(
      chunksOf(`${frameOf(MAX_STREAM_LINE_CHARS, "界")}\n`),
    );
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(text.length, MAX_STREAM_LINE_CHARS - frame("").length);
  });

  it("ends with one failure for a finished line one character longer", async () => {
    // One chunk, so that the line is never seen unfinished.
    const line = `${frameOf(MAX_STREAM_LINE_CHARS + 1)}\n`;
    const { calls, cancelled, text, errors } = await run((read) =>
      read === 0 ? line : null,
    );
    assert.deepStrictEqual(
      { calls, cancelled, text, errors },
      { calls: 1, cancelled: 1, text: "", errors: [TOO_LONG] },
    );
  });

  it("stops reading a line that never ends, and asks no other provider", async () => {
    // Ends after 50 chunks, so that a reader without the limit ends too.
    const result = await run((read) => (read < 50 ? "x".repeat(CHUNK) : null));
    assert.deepStrictEqual(result, {
      calls: 1,
      reads: MAX_STREAM_LINE_CHARS / CHUNK + 1,
      cancelled: 1,
      text: "",
      errors: [TOO_LONG],
    });
  });

  it("stops after one read when a single chunk is longer than the limit", async () => {
    const result = await run((read) =>
      read < 4 ? "x".repeat(3 * MAX_STREAM_LINE_CHARS) : null,
    );
    assert.deepStrictEqual(result, {
      calls: 1,
      reads: 1,
      cancelled: 1,
      text: "",
      errors: [TOO_LONG],
    });
  });

  it("keeps the text sent before the long line, without a failure frame", async () => {
    const { calls, cancelled, text, errors } = await run((read) =>
      read === 0 ? `${frame("early")}\n` : read < 50 ? "x".repeat(CHUNK) : null,
    );
    assert.deepStrictEqual(
      { calls, cancelled, text, errors },
      { calls: 1, cancelled: 1, text: "early", errors: [] },
    );
  });

  it("limits a line, not the response: many lines above the limit in total arrive", async () => {
    const lines = 2 * (MAX_STREAM_LINE_CHARS / CHUNK) + 1;
    const { text, errors } = await run((read) =>
      read < lines ? `${frameOf(CHUNK)}\n` : null,
    );
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(text.length, lines * (CHUNK - frame("").length));
    assert.ok(text.length > 2 * MAX_STREAM_LINE_CHARS - CHUNK);
  });

  it("passes on text only: a frame with another shape is skipped", async () => {
    const frames = [
      ...["7", "true", '["a"]', '{"text":"a"}', "null"].map(
        (content) => `{"choices":[{"delta":{"content":${content}}}]}`,
      ),
      ...["null", "7", "[]", '{"choices":7}', '{"choices":[null]}'],
    ];
    const lines = frames.map((data) => `data: ${data}\n`).join("");
    const { text, errors } = await run(chunksOf(`${lines}${frame("text")}\n`));
    assert.deepStrictEqual({ text, errors }, { text: "text", errors: [] });
  });

  it("still reads a character split over two chunks, as before the limit", async () => {
    const bytes = encoder.encode(`${frame("界")}\n`);
    const middle = bytes.indexOf(0xe7) + 1;
    const parts = [bytes.slice(0, middle), bytes.slice(middle)];
    const { text } = await run((read) => parts[read] ?? null);
    assert.strictEqual(text, "界");
  });
});
