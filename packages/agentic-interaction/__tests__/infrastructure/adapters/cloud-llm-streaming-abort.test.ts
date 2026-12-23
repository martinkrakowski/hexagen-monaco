import { afterEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import type {
  LLMRequest,
  SendStructuredRequestPort,
} from "@hexagen/local-llm/client";
import {
  streamStructuredRequest,
  type CloudLLMPipelineAdapterConfig,
} from "../../../src/infrastructure/adapters/cloud-llm-streaming";
import type { ProviderFallbackChain } from "../../../src/domain/provider-config";
import { ExecuteAdapterAssignmentUseCase } from "../../../src/application/use-cases/staged-generation/execute-adapter-assignment.use-case";
import { ExecuteManifestRepairUseCase } from "../../../src/application/use-cases/staged-generation/execute-manifest-repair.use-case";
import { ExecutePortMappingUseCase } from "../../../src/application/use-cases/staged-generation/execute-port-mapping.use-case";
import { ExecuteValidationReviewUseCase } from "../../../src/application/use-cases/staged-generation/execute-validation-review.use-case";
import {
  LARGE_OUTPUT_STAGE_TIMEOUT_MS,
  STAGE_ATTEMPT_TIMEOUT_MS,
  STAGE_STREAMING_TIMEOUT_MS,
} from "../../../src/application/use-cases/staged-generation/stage-timeout";

function provider(baseUrl: string): ProviderFallbackChain["primary"] {
  return {
    providerId: "openai",
    baseUrl,
    model: "gpt-4o-mini",
    apiKeyEnvVar: "UNUSED",
    temperature: 0.4,
    maxTokens: 4096,
    timeoutMs: 60_000,
  };
}

/** A provider with a fallback, so that a second call would show. */
function configFor(
  fetchFn: typeof fetch,
  baseUrl = "https://primary.example.com/v1",
): CloudLLMPipelineAdapterConfig {
  return {
    fallbackChain: {
      primary: provider(baseUrl),
      fallbacks: [provider("https://backup.example.com/v1")],
    },
    secretVault: { getSecret: () => "sk-test" },
    fetchFn,
  };
}

function requestWith(signal: AbortSignal): LLMRequest {
  return {
    id: "llm-req-abort-test",
    modelId: "gpt-4o-mini" as never,
    messages: [{ role: "user", content: "test" }],
    schema: z.string(),
    signal,
  };
}

const frame = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n`;

/** Like `fetch`: sends `frames`, then nothing more until the signal aborts. */
function stallingFetch(frames: string[]) {
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal);
    signal.throwIfAborted();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const text of frames) {
            controller.enqueue(new TextEncoder().encode(text));
          }
          signal.addEventListener("abort", () =>
            controller.error(signal.reason),
          );
        },
      }),
    );
  });
}

/** The values and the failures of one request, in order. */
async function collect(
  fetchFn: typeof fetch,
  signal: AbortSignal,
  onResult: () => void = () => {},
  baseUrl?: string,
): Promise<string[]> {
  const seen: string[] = [];
  const config = configFor(fetchFn, baseUrl);
  for await (const result of streamStructuredRequest(
    config,
    fetchFn,
    requestWith(signal),
  )) {
    seen.push(result.success ? result.value : "failure");
    onResult();
  }
  return seen;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("cloud-llm-streaming — the request's signal", () => {
  it("ends a read that stalls after the headers with one failure, and asks no other provider", async () => {
    const abort = new AbortController();
    const fetchMock = stallingFetch([]);
    const seen = collect(fetchMock, abort.signal);
    await vi.waitFor(() =>
      assert.equal(fetchMock.mock.settledResults[0]?.type, "fulfilled"),
    );
    abort.abort();
    assert.deepEqual(await seen, ["failure"]);
    assert.equal(fetchMock.mock.calls.length, 1);
  });

  it("reports the failure after partial output too", async () => {
    const abort = new AbortController();
    const fetchMock = stallingFetch([frame("part")]);
    const seen = await collect(fetchMock, abort.signal, () => abort.abort());
    assert.deepEqual(seen, ["part", "failure"]);
    assert.equal(fetchMock.mock.calls.length, 1);
  });

  it("closes the connection of a real response", async () => {
    let closed: () => void;
    const connectionClosed = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const server = createServer((_request, response) => {
      response.on("close", () => closed());
      response.write(frame("part"));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const abort = new AbortController();
      const seen = await collect(
        fetch,
        abort.signal,
        () => abort.abort(),
        `http://127.0.0.1:${port}`,
      );
      assert.deepEqual(seen, ["part", "failure"]);
      await connectionClosed;
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("ends the wait before a repeated request", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const fetchMock = vi.fn(
      async () => new Response("slow down", { status: 429 }),
    );
    const seen = collect(fetchMock, abort.signal);
    // The first wait takes a second.
    await vi.advanceTimersByTimeAsync(500);
    assert.equal(fetchMock.mock.calls.length, 1);
    abort.abort();
    assert.deepEqual(await seen, ["failure"]);
    assert.equal(fetchMock.mock.calls.length, 1);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("does not start that wait when the abort came with the answer", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const fetchMock = vi.fn(async () => {
      abort.abort();
      return new Response("slow down", { status: 429 });
    });
    const seen = collect(fetchMock, abort.signal);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(vi.getTimerCount(), 0);
    assert.deepEqual(await seen, ["failure"]);
    assert.equal(fetchMock.mock.calls.length, 1);
  });

  it("sends nothing when the signal has aborted already", async () => {
    const fetchMock = stallingFetch([]);
    assert.deepEqual(await collect(fetchMock, AbortSignal.abort()), [
      "failure",
    ]);
    assert.equal(fetchMock.mock.calls.length, 0);
  });

  it("leaves no listener on the signal after a normal end", async () => {
    const abort = new AbortController();
    let during = 0;
    const fetchMock = vi.fn(async () => {
      during = getEventListeners(abort.signal, "abort").length;
      return new Response(`${frame("all")}data: [DONE]\n`);
    });
    assert.deepEqual(await collect(fetchMock, abort.signal), ["all"]);
    assert.equal(during, 1);
    assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  });

  it("does not end a slow body at the provider's own time limit", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    let done = false;
    const seen = collect(stallingFetch([frame("part")]), abort.signal);
    void seen.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(100_000);
    assert.equal(done, false);
    abort.abort();
    assert.deepEqual(await seen, ["part", "failure"]);
  });
});

describe("a stage whose streamed response stalls", () => {
  const context = { name: "orders", type: "core", reasoning: "Orders" };
  const state = {
    stage0: { intent: "Orders", projectName: "shop" },
    stage1: { rawContent: "Orders" },
    stage2: { accepted: [context], rejected: [], uncertain: [] },
    stage3: { contexts: [{ contextName: "orders", in: [], out: [] }] },
    stage5: { yaml: "a: 1", parsedObject: {}, assemblyWarnings: [] },
    contextMappings: [],
  } as never;
  /** Runs a stage until `limit` has passed, and returns what it reported. */
  async function runStalled<T>(
    partial: string,
    limit: number,
    run: (port: SendStructuredRequestPort) => Promise<T>,
  ) {
    vi.useFakeTimers();
    const fetchMock = stallingFetch([frame(partial)]);
    const config = configFor(fetchMock);
    const port = {
      streamStructuredRequest: (request: LLMRequest) =>
        streamStructuredRequest(config, fetchMock, request),
    } as unknown as SendStructuredRequestPort;
    const results: T[] = [];
    void run(port).then((value) => results.push(value));
    await vi.advanceTimersByTimeAsync(limit - 1);
    assert.equal(results.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(fetchMock.mock.calls.length, 1);
    assert.equal(results.length, 1);
    return results[0];
  }

  // Each partial answer would pass as a complete one.
  it.each([
    [
      "Manifest repair",
      "[]",
      STAGE_ATTEMPT_TIMEOUT_MS,
      (port: SendStructuredRequestPort) =>
        new ExecuteManifestRepairUseCase(port).execute("a: 1", {
          errors: ["[R05] no adapter"],
          warnings: [],
        }),
    ],
    [
      "Validation review",
      '{"type":"result","passed":true}\n',
      STAGE_ATTEMPT_TIMEOUT_MS,
      (port: SendStructuredRequestPort) =>
        new ExecuteValidationReviewUseCase(port).execute(state),
    ],
    [
      "Adapter assignment",
      '{"contextName":"orders","name":"InMemoryOrders","adapterType":"Repository","implements":"OrdersPort"}\n',
      LARGE_OUTPUT_STAGE_TIMEOUT_MS,
      (port: SendStructuredRequestPort) =>
        new ExecuteAdapterAssignmentUseCase(port).execute(state, {} as never),
    ],
  ])("%s reports its time limit", async (label, partial, limit, run) => {
    const result = await runStalled<
      { success: true; value: unknown } | { success: false; error: unknown }
    >(partial, limit, run);
    assert.ok(!result.success);
    assert.match(String(result.error), new RegExp(`${label} timed out after`));
  });

  it("port mapping keeps the ports that arrived before its time limit", async () => {
    const result = await runStalled(
      '{"contextName":"orders","direction":"in","name":"placeOrder","portType":"command","description":"d"}\n',
      STAGE_STREAMING_TIMEOUT_MS,
      (port) => new ExecutePortMappingUseCase(port).execute(state),
    );
    assert.ok(result.success);
    assert.match(JSON.stringify(result.value), /placeOrder/);
  });
});
