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

  const unusable = "Schema validation: each adapter needs a non-empty name";
  const item = { name: "A", type: "http", implements: "ChargePort" };

  for (const override of [
    { name: undefined },
    { name: 5 },
    { name: null },
    { name: ["A"] },
    { name: "" },
    { name: "  " },
  ]) {
    const reply = JSON.stringify([item, { ...item, ...override }]);
    it(`retries the adapters call after ${reply}`, async () => {
      const prompts = stubReplies(reply);

      await assert.rejects(adapter.generateAdapters(request), {
        name: "Error",
        message: unusable,
      });
      assert.strictEqual(prompts.length, 3);
      assert.ok(prompts[1]!.includes(unusable));
    });
  }

  it("keeps the other fields and values of an adapter item", async () => {
    const list = [{ ...item, name: " A ", type: "no such kind", extra: [1] }];
    const prompts = stubReplies(JSON.stringify(list));

    const result = await adapter.generateAdapters(request);

    assert.deepStrictEqual(result.adapters, list);
    assert.strictEqual(prompts.length, 1);
  });

  for (const override of [
    { type: undefined },
    { type: null },
    { type: 5 },
    { type: { toString: 1 } },
  ]) {
    const given = JSON.stringify({ ...item, ...override });
    it(`keeps ${given} after one call, without a type`, async () => {
      const prompts = stubReplies(`[${given}]`);

      const result = await adapter.generateAdapters(request);

      assert.deepStrictEqual(result.adapters, [{ ...item, type: "" }]);
      assert.strictEqual(prompts.length, 1);
    });
  }

  it("puts an adapter without a type in the manifest", async () => {
    const topology = topologyDraft({});
    topology.boundedContexts[0]!.ports.out = [
      { name: "ChargePort", type: "repository", description: "charge" },
    ] as never[];
    const prompts = stubReplies(
      JSON.stringify(topology),
      '[{"name":"StripeChargeAdapter","implements":"ChargePort"}]',
    );

    const result = await adapter.generateManifestPipeline({
      description: "an online shop",
      dryRun: true,
    });

    assert.strictEqual(prompts.length, 2);
    assert.strictEqual(result.totalAdapters, 1);
    assert.deepStrictEqual(result.diagnostics, []);
    assert.ok(result.yaml.includes("StripeChargeAdapter"));
  });

  for (const value of [
    '{"toString":1}',
    '{"toString":1,"valueOf":1}',
    '[{"toString":1}]',
    "5",
    "null",
  ]) {
    const reply = `[{"name":"A","type":"http","implements":${value}}]`;
    it(`retries the adapters call after ${reply}`, async () => {
      const prompts = stubReplies(reply);
      const message =
        'Invalid "implements" values: (not text). Must be one of: ChargePort';

      await assert.rejects(adapter.generateAdapters(request), {
        name: "Error",
        message,
      });
      assert.strictEqual(prompts.length, 3);
    });
  }

  /** The message for these `implements` values, seen after three calls. */
  async function refusalFor(values: string[]) {
    const prompts = stubReplies(
      JSON.stringify(values.map((value) => ({ ...item, implements: value }))),
    );
    let message = "";
    await assert.rejects(adapter.generateAdapters(request), (error: Error) => {
      message = error.message;
      return true;
    });
    assert.strictEqual(prompts.length, 3);
    assert.ok(prompts[1]!.length < 2_000, `prompt: ${prompts[1]!.length}`);
    return message;
  }

  const echo = (given: string) =>
    `Invalid "implements" values: ${given}. Must be one of: ChargePort`;

  // The last character takes two code units, and stays whole.
  for (const [what, value, shown] of [
    ["a 1 MB value", "x".repeat(1024 * 1024), `${"x".repeat(100)}…`],
    ["a cut beside a pair", `${"x".repeat(99)}😀t`, `${"x".repeat(99)}😀…`],
    ["100 pairs and more", "😀".repeat(150), `${"😀".repeat(100)}…`],
    ["nothing of 100 characters", "😀".repeat(100), "😀".repeat(100)],
  ] as const) {
    it(`cuts ${what} at 100 characters`, async () => {
      assert.strictEqual(await refusalFor([value]), echo(shown));
    });
  }

  for (const [count, more] of [
    [10, ""],
    [11, " and 1 more"],
    [20_000, " and 19990 more"],
  ] as const) {
    it(`shows at most 10 of ${count} values`, async () => {
      const values = Array.from({ length: count }, (_, i) => `P${i}`);

      assert.strictEqual(
        await refusalFor(values),
        echo(`${values.slice(0, 10).join(", ")}${more}`),
      );
    });
  }

  /** The topology step's message for this reply, seen after three calls. */
  async function topologyRefusal(draft: unknown) {
    const prompts = stubReplies(JSON.stringify(draft));
    let message = "";
    await assert.rejects(
      adapter.generateTopology({ description: "an online shop" }),
      (error: Error) => {
        message = error.message;
        return true;
      },
    );
    assert.strictEqual(prompts.length, 3);
    assert.ok(prompts[1]!.length < 5_000, `prompt: ${prompts[1]!.length}`);
    return message;
  }

  const draftWith = (context: object) => {
    const draft = topologyDraft({});
    Object.assign(draft.boundedContexts[0]!, context);
    return draft;
  };

  it("repeats ordinary schema issues word for word", async () => {
    const draft = draftWith({ type: "banana", extra: 1, description: 5 });

    assert.strictEqual(
      await topologyRefusal(draft),
      "Schema validation: " +
        "boundedContexts.0.type: Invalid enum value. Expected 'core' | 'supporting' | 'generic' | 'shared-kernel' | 'driver', received 'banana'; " +
        "boundedContexts.0.description: Expected string, received number; " +
        "boundedContexts.0: Unrecognized key(s) in object: 'extra'",
    );
  });

  it("shows 10 of 20,000 schema issues", async () => {
    const draft = draftWith({ ports: { in: Array(20_000).fill(1), out: [] } });
    const shown = Array.from(
      { length: 10 },
      (_, i) =>
        `boundedContexts.0.ports.in.${i}: Expected object, received number`,
    );

    assert.strictEqual(
      await topologyRefusal(draft),
      `Schema validation: ${shown.join("; ")} and 19990 more`,
    );
  });

  const big = "x".repeat(1024 * 1024);
  for (const [what, context, start] of [
    [
      "key name",
      { [big]: 1 },
      "boundedContexts.0: Unrecognized key(s) in object: '",
    ],
    [
      "value",
      { type: big },
      "boundedContexts.0.type: Invalid enum value. Expected 'core' | 'supporting' | 'generic' | 'shared-kernel' | 'driver', received '",
    ],
  ] as const) {
    it(`cuts an issue with a 1 MB ${what} at 200 characters`, async () => {
      const line = start + "x".repeat(200 - start.length);

      assert.strictEqual(
        await topologyRefusal(draftWith(context)),
        `Schema validation: ${line}…`,
      );
    });
  }

  it("bounds the port names it repeats from the topology", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `${i}${big}`);
    stubReplies('[{"name":"A","implements":"Other"}]');
    const shown = names.slice(0, 10).map((n) => `${n.slice(0, 100)}…`);

    await assert.rejects(
      adapter.generateAdapters({ contextName: "billing", portNames: names }),
      {
        message: `Invalid "implements" values: Other. Must be one of: ${shown.join(", ")} and 2 more`,
      },
    );
  });

  it("cuts the context name it takes from the topology", async () => {
    const draft = draftWith({
      name: "x".repeat(1024 * 1024),
      ports: {
        in: [{ name: "ChargePort", type: "command", description: "charge" }],
        out: [],
      },
    });
    const prompts = stubReplies(JSON.stringify(draft), "[]");

    await adapter.generateManifestPipeline({
      description: "an online shop",
      dryRun: true,
    });

    assert.strictEqual(prompts.length, 2);
    assert.ok(prompts[1]!.includes(`"${"x".repeat(200)}…"`));
    assert.ok(prompts[1]!.length < 1_000, `prompt: ${prompts[1]!.length}`);
  });

  it("takes an empty list after one call", async () => {
    const prompts = stubReplies("[]");

    const result = await adapter.generateAdapters(request);

    assert.deepStrictEqual(result.adapters, []);
    assert.strictEqual(prompts.length, 1);
  });
});

describe("manifest generation adapter — provider body without text", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** Answers each call with the next body, and the last one from then on. */
  function stubBodies(...bodies: unknown[]) {
    let calls = 0;
    globalThis.fetch = (async () =>
      Response.json(
        bodies[Math.min(++calls, bodies.length) - 1],
      )) as typeof fetch;
    return () => calls;
  }

  const completion = (content: unknown) => ({
    choices: [{ message: { content } }],
  });
  const adapter = new OpenAIManifestGenerationAdapter({ apiKey: "test-key" });
  const steps = {
    topology: () => adapter.generateTopology({ description: "a shop" }),
    adapters: () =>
      adapter.generateAdapters({
        contextName: "billing",
        portNames: ["ChargePort"],
      }),
  };

  for (const [step, run] of Object.entries(steps)) {
    for (const body of [
      null,
      completion(null),
      completion(5),
      completion(true),
      completion({ text: "[]" }),
      completion([{ type: "text", text: "[]" }]),
    ]) {
      it(`retries the ${step} call after ${JSON.stringify(body)}`, async () => {
        const calls = stubBodies(body);

        await assert.rejects(run(), {
          name: "Error",
          message: "JSON parse error: unable to parse or repair LLM output",
        });
        assert.strictEqual(calls(), 3);
      });
    }
  }

  it("takes a reply that follows a body of null", async () => {
    const calls = stubBodies(null, completion("[]"));

    assert.deepStrictEqual((await steps.adapters()).adapters, []);
    assert.strictEqual(calls(), 2);
  });
});
