import { describe, it, afterEach } from "vitest";
import assert from "node:assert";
import { OpenAIManifestGenerationAdapter } from "../../../src/infrastructure/adapters/manifest-generation.adapter.js";
import type { ManifestWritePort } from "../../../src/application/ports/out/manifest-write.port.js";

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
    const writePort = {} as ManifestWritePort;
    // @ts-expect-error a write port is not accepted by the constructor
    new OpenAIManifestGenerationAdapter({ apiKey: "test-key" }, writePort);
  });
});
