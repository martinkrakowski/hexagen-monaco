import { describe, it, afterEach } from "vitest";
import assert from "node:assert";
import { OpenAIManifestGenerationAdapter } from "../../../src/infrastructure/adapters/manifest-generation.adapter.js";
import type { EventBusPort } from "@hexagen/messaging";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

/** Stubs global fetch to return a fixed chat-completion payload. */
function stubLLMResponse(content: unknown) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(content) } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

function topologyDraft(opts: { dependsOn?: string[] }) {
  return {
    workspace: { name: "shop", description: "test workspace" },
    boundedContexts: [
      {
        name: "billing",
        type: "core",
        description: "Billing context",
        // No ports → enrichWithAdapters skips the adapter LLM call entirely,
        // so a single stubbed topology response drives the whole pipeline.
        ports: { in: [], out: [] },
        ...(opts.dependsOn ? { dependsOn: opts.dependsOn } : {}),
      },
    ],
  };
}

describe("manifest generation adapter — pipeline governance gate", () => {
  let restoreFetch: (() => void) | undefined;

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it("returns the draft and its diagnostics without proposing anything", async () => {
    // dependsOn references a context that does not exist → validateDraft
    // emits depends-on-unknown-context.
    restoreFetch = stubLLMResponse(
      topologyDraft({ dependsOn: ["ghost-context"] }),
    );
    const adapter = new OpenAIManifestGenerationAdapter({ apiKey: "test-key" });

    const result = await adapter.generateManifestPipeline({
      description: "an online shop",
    });

    assert.ok(
      result.diagnostics.some((d) => d.code === "depends-on-unknown-context"),
    );
    // The draft is still returned so the caller can repair and re-run.
    assert.ok(result.yaml.includes("billing"));
  });

  it("returns the contexts of a clean draft", async () => {
    restoreFetch = stubLLMResponse(topologyDraft({}));
    const adapter = new OpenAIManifestGenerationAdapter({ apiKey: "test-key" });

    const result = await adapter.generateManifestPipeline({
      description: "an online shop",
    });

    assert.deepStrictEqual(result.diagnostics, []);
    assert.deepStrictEqual(result.contexts, [
      { name: "billing", type: "core" },
    ]);
  });

  it("the adapter's constructor takes no write port", () => {
    type Params = ConstructorParameters<typeof OpenAIManifestGenerationAdapter>;
    type Expected = [
      config: { apiKey: string; baseUrl?: string; model?: string },
      eventBusPort?: EventBusPort,
    ];
    const exact: Equal<Params, Expected> = true;
    assert.ok(exact);
  });
});

describe("manifest generation adapter — provider failures", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function failureFor(status: number): Promise<string> {
    globalThis.fetch = (async () =>
      new Response("upstream-detail-marker", { status })) as typeof fetch;
    const adapter = new OpenAIManifestGenerationAdapter({ apiKey: "test-key" });
    try {
      await adapter.generateManifestPipeline({ description: "an online shop" });
    } catch (error) {
      return (error as Error).message;
    }
    return assert.fail("expected a failure");
  }

  for (const [status, expected] of [
    [401, "LLM API error 401: The model provider rejected the API key"],
    [503, "LLM API error 503: The model provider is unavailable"],
    [200, "The model provider returned an unreadable response"],
  ] as const) {
    it(`status ${status} gives a fixed message`, async () => {
      assert.strictEqual(await failureFor(status), expected);
    });
  }
});

describe("manifest generation adapter — thrown fetch", () => {
  it("gives a fixed message without the key", async () => {
    // Real `fetch`: it quotes a header value with a line break in its message.
    const adapter = new OpenAIManifestGenerationAdapter({
      apiKey: "fake-key-marker\nrest",
      baseUrl: "http://provider.invalid",
    });

    await assert.rejects(
      adapter.generateManifestPipeline({ description: "an online shop" }),
      { message: "The request to the model provider failed" },
    );
  });
});

describe("manifest generation adapter — reply of the wrong shape", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** Answers each call with the next reply, and the last one from then on. */
  function stubReplies(...replies: string[]) {
    const prompts: string[] = [];
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
      prompts.push(JSON.parse(init.body).messages[1].content);
      const content = replies[Math.min(prompts.length, replies.length) - 1];
      return Response.json({ choices: [{ message: { content } }] });
    }) as unknown as typeof fetch;
    return prompts;
  }

  const adapter = new OpenAIManifestGenerationAdapter({ apiKey: "test-key" });
  const request = { contextName: "billing", portNames: ["ChargePort"] };
  const refusal = "Schema validation: expected a list of adapter objects";

  for (const reply of [
    "{}",
    '{"adapters":[]}',
    "null",
    "5",
    '"text"',
    "[null]",
    "[1]",
    '["text"]',
    "[[]]",
    '[{"implements":"ChargePort"},null]',
  ]) {
    it(`retries the adapters call after ${reply}`, async () => {
      const prompts = stubReplies(reply);

      await assert.rejects(adapter.generateAdapters(request), {
        name: "Error",
        message: refusal,
      });
      assert.strictEqual(prompts.length, 3);
      assert.ok(prompts[1]!.includes(refusal));
    });
  }

  it("takes a list that follows an unusable reply", async () => {
    const list = [{ name: "A", type: "http", implements: "ChargePort" }];
    const prompts = stubReplies("{}", JSON.stringify(list));

    const result = await adapter.generateAdapters(request);

    assert.deepStrictEqual(result.adapters, list);
    assert.strictEqual(prompts.length, 2);
  });

  for (const reply of ["{}", "null", "5", '"text"', "[null]"]) {
    it(`retries the topology call after ${reply}`, async () => {
      const prompts = stubReplies(reply);

      await assert.rejects(
        adapter.generateTopology({ description: "an online shop" }),
        { name: "Error", message: /^Schema validation: / },
      );
      assert.strictEqual(prompts.length, 3);
    });
  }
});
