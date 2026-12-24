import { describe, it, afterEach, vi } from "vitest";
import assert from "node:assert/strict";
import { InMemoryTransactionManager } from "@hexagen/transaction-system";
import { GenerateManifestPipelineToolUseCase } from "../../../../src/application/use-cases/generate-manifest-pipeline-tool.use-case.js";
import { OpenAIManifestGenerationAdapter } from "../../../../src/infrastructure/adapters/manifest-generation.adapter.js";
import type { MCPServerAdapterDependencies } from "../../../../src/infrastructure/adapters/mcp-server.types.js";
import { generateManifestPipelineTool } from "../../../../src/infrastructure/adapters/tools/generate-manifest-pipeline.js";

const context = (name: string) => ({
  name,
  type: "core",
  description: name,
  ports: {
    in: [{ name: "ChargePort", type: "command", description: "charge" }],
    out: [],
  },
});
const TOPOLOGY = {
  workspace: { name: "shop", description: "shop" },
  boundedContexts: [context("billing"), context("catalog")],
};
const ADAPTERS = [
  { name: "HttpChargeAdapter", type: "http", implements: "ChargePort" },
];

const completion = (content: unknown) =>
  Response.json({
    choices: [{ message: { content: JSON.stringify(content) } }],
  });
const valid = (call: number) => completion(call === 1 ? TOPOLOGY : ADAPTERS);

/** Cancels while the given call is open, as `fetch` reports it. */
function cancelDuring(
  cancelled: number,
  controller: AbortController,
  reason?: string,
) {
  return (call: number, signal: AbortSignal) => {
    if (call !== cancelled) return valid(call);
    controller.abort(reason);
    throw signal.reason;
  };
}

function harness(
  reply: (call: number, signal: AbortSignal) => Response,
  onList: () => void = () => {},
) {
  let calls = 0;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) =>
    reply(++calls, init.signal as AbortSignal),
  );
  const transactions = new InMemoryTransactionManager();
  const stored = vi.spyOn(transactions, "begin");
  const publish = vi.fn();
  const useCase = new GenerateManifestPipelineToolUseCase(
    new OpenAIManifestGenerationAdapter({ apiKey: "test-key" }, {
      publish,
    } as never),
    transactions,
    {
      listContextNames: async () => {
        onList();
        return { success: true, value: [] };
      },
    },
  );
  const run = (dryRun: boolean, signal?: AbortSignal) =>
    generateManifestPipelineTool.handler(
      { description: "an online shop", dry_run: dryRun },
      {
        generateManifestPipelineToolUseCase: useCase,
      } as unknown as MCPServerAdapterDependencies,
      signal,
    );
  return { run, stored, publish, transactions, calls: () => calls };
}

const failure = (text: string) => ({
  isError: true,
  content: [{ type: "text", text }],
});

afterEach(() => {
  vi.unstubAllGlobals();
});

for (const dryRun of [false, true]) {
  describe(`manifest pipeline cancel, dry_run ${dryRun}`, () => {
    it("answers a cancel in the adapters step as one in the first step", async () => {
      const answers = [];
      for (const cancelled of [1, 2]) {
        const controller = new AbortController();
        const h = harness(cancelDuring(cancelled, controller));

        answers.push(await h.run(dryRun, controller.signal));

        assert.strictEqual(h.calls(), cancelled);
        assert.strictEqual(h.stored.mock.calls.length, 0);
        assert.strictEqual(h.publish.mock.calls.length, 0);
      }
      assert.deepStrictEqual(answers[1], answers[0]);
      assert.deepStrictEqual(answers[1], failure("This operation was aborted"));
    });

    it("stops after a cancel that follows the last model call", async () => {
      const controller = new AbortController();
      const h = harness((call) => {
        if (call === 3) controller.abort();
        return valid(call);
      });

      const answer = await h.run(dryRun, controller.signal);

      assert.deepStrictEqual(answer, failure("Request aborted"));
      assert.strictEqual(h.stored.mock.calls.length, 0);
      assert.strictEqual(h.publish.mock.calls.length, 0);
    });

    it("keeps the result when the adapters step fails otherwise", async () => {
      const h = harness((call) =>
        call === 1 ? valid(call) : new Response("", { status: 503 }),
      );

      const answer = await h.run(dryRun, new AbortController().signal);

      assert.strictEqual(answer.isError, undefined);
      const result = JSON.parse(answer.content[0]!.text);
      assert.strictEqual(result.totalAdapters, 0);
      assert.strictEqual(result.transactions.length, dryRun ? 0 : 2);
      assert.strictEqual(h.publish.mock.calls.length, dryRun ? 0 : 1);
    });
  });
}

describe("manifest pipeline cancel with a reason", () => {
  // The SDK client sends a reason, and `fetch` then rejects with that string.
  it("treats the adapters step like the first step", async () => {
    const answers = [];
    for (const cancelled of [1, 2]) {
      const controller = new AbortController();
      const h = harness(cancelDuring(cancelled, controller, "Error: stop"));

      answers.push(await h.run(false, controller.signal));

      assert.strictEqual(h.calls(), cancelled);
      assert.strictEqual(h.stored.mock.calls.length, 0);
      assert.strictEqual(h.publish.mock.calls.length, 0);
    }
    assert.strictEqual(answers[1]!.isError, true);
    assert.deepStrictEqual(answers[1], answers[0]);
  });
});

describe("manifest pipeline cancel while proposing", () => {
  it("stores nothing after a cancel during the context read", async () => {
    const controller = new AbortController();
    const h = harness(valid, () => controller.abort());

    const answer = await h.run(false, controller.signal);

    assert.deepStrictEqual(answer, failure("Request aborted"));
    assert.strictEqual(h.stored.mock.calls.length, 0);
  });

  it("finishes and reports a set it has started to store", async () => {
    const controller = new AbortController();
    const h = harness(valid);
    const begin = InMemoryTransactionManager.prototype.begin;
    h.stored.mockImplementation((...args) => {
      controller.abort();
      return begin.apply(h.transactions, args);
    });

    const answer = await h.run(false, controller.signal);

    const result = JSON.parse(answer.content[0]!.text);
    assert.strictEqual(h.stored.mock.calls.length, 2);
    assert.strictEqual(result.transactions.length, 2);
  });
});
