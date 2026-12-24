// The `max_retries` input of the three generation tools.
import { describe, it, afterEach, vi } from "vitest";
import assert from "node:assert/strict";
import { GenerateAdaptersToolUseCase } from "../../../../src/application/use-cases/generate-adapters-tool.use-case.js";
import { GenerateTopologyToolUseCase } from "../../../../src/application/use-cases/generate-topology-tool.use-case.js";
import { OpenAIManifestGenerationAdapter } from "../../../../src/infrastructure/adapters/manifest-generation.adapter.js";
import type { MCPServerAdapterDependencies } from "../../../../src/infrastructure/adapters/mcp-server.types.js";
import { generateAdaptersTool } from "../../../../src/infrastructure/adapters/tools/generate-adapters.js";
import { generateManifestPipelineTool } from "../../../../src/infrastructure/adapters/tools/generate-manifest-pipeline.js";
import { generateTopologyTool } from "../../../../src/infrastructure/adapters/tools/generate-topology.js";

const port = new OpenAIManifestGenerationAdapter({ apiKey: "test-key" });
const pipeline = vi.fn(async () => ({}));
const deps = {
  generateTopologyToolUseCase: new GenerateTopologyToolUseCase(port),
  generateAdaptersToolUseCase: new GenerateAdaptersToolUseCase(port),
  generateManifestPipelineToolUseCase: { execute: pipeline },
} as unknown as MCPServerAdapterDependencies;

const TOOLS = [
  { tool: generateTopologyTool, args: { description: "an online shop" } },
  {
    tool: generateAdaptersTool,
    args: { context_name: "billing", port_names: ["ChargePort"] },
  },
  {
    tool: generateManifestPipelineTool,
    args: { description: "an online shop" },
  },
];

/** A model that never gives a usable reply. It stops answering after 20. */
function stubModel() {
  let calls = 0;
  const fetchStub = vi.fn(async () => {
    if (++calls > 20) throw new Error("too many calls");
    return Response.json({ choices: [{ message: { content: "no json" } }] });
  });
  vi.stubGlobal("fetch", fetchStub);
  return fetchStub;
}

afterEach(() => {
  vi.unstubAllGlobals();
  pipeline.mockClear();
});

for (const { tool, args } of TOOLS) {
  describe(`${tool.name} — max_retries`, () => {
    it("declares the range in its input schema", () => {
      const { max_retries } = tool.inputSchema.properties as Record<
        string,
        Record<string, unknown>
      >;
      assert.equal(max_retries!.type, "integer");
      assert.equal(max_retries!.minimum, 0);
      assert.equal(max_retries!.maximum, 5);
      assert.match(String(max_retries!.description), /default: 2, at most 5/);
    });

    for (const value of [6, 1e9, Infinity, -1, 1.5, NaN, "3", true, [2]]) {
      it(`refuses the ${typeof value} ${String(value)} without a model call`, async () => {
        const fetchStub = stubModel();

        const answer = await tool.handler(
          { ...args, max_retries: value },
          deps,
        );

        assert.deepStrictEqual(answer, {
          isError: true,
          content: [
            {
              type: "text",
              text: "max_retries must be an integer between 0 and 5",
            },
          ],
        });
        assert.equal(fetchStub.mock.calls.length, 0);
        assert.equal(pipeline.mock.calls.length, 0);
      });
    }
  });
}

for (const { tool, args } of TOOLS.slice(0, 2)) {
  describe(`${tool.name} — model calls per max_retries`, () => {
    for (const [value, calls] of [
      [undefined, 3],
      [null, 3],
      [0, 1],
      [5, 6],
    ] as const) {
      it(`makes ${calls} calls for ${String(value)}`, async () => {
        const fetchStub = stubModel();

        await tool.handler({ ...args, max_retries: value }, deps);

        assert.equal(fetchStub.mock.calls.length, calls);
      });
    }
  });
}

describe(`${generateManifestPipelineTool.name} — max_retries at the cap`, () => {
  it("passes 5 on", async () => {
    await generateManifestPipelineTool.handler(
      { description: "an online shop", max_retries: 5 },
      deps,
    );

    const [input] = pipeline.mock.calls[0] as unknown as [
      { maxRetries: number },
    ];
    assert.equal(input.maxRetries, 5);
  });
});

describe(`${generateAdaptersTool.name} — port names that are not strings`, () => {
  for (const [portNames, listed] of [
    [[1], "(not text)"],
    [[null, "ChargePort"], "(not text), ChargePort"],
  ] as const) {
    it(`gives the clear message for ${JSON.stringify(portNames)}`, async () => {
      const fetchStub = vi.fn(async () =>
        Response.json({
          choices: [
            { message: { content: '[{"name":"A","implements":"Other"}]' } },
          ],
        }),
      );
      vi.stubGlobal("fetch", fetchStub);

      const answer = await generateAdaptersTool.handler(
        { context_name: "billing", port_names: portNames },
        deps,
      );

      assert.deepStrictEqual(answer, {
        isError: true,
        content: [
          {
            type: "text",
            text: `Invalid "implements" values: Other. Must be one of: ${listed}`,
          },
        ],
      });
      assert.equal(fetchStub.mock.calls.length, 3);
    });
  }
});
