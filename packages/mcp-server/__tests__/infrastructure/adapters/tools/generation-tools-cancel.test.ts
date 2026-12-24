import { describe, it, beforeEach, afterEach, vi } from "vitest";
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { GenerateAdaptersToolUseCase } from "../../../../src/application/use-cases/generate-adapters-tool.use-case.js";
import { GenerateTopologyToolUseCase } from "../../../../src/application/use-cases/generate-topology-tool.use-case.js";
import { OpenAIManifestGenerationAdapter } from "../../../../src/infrastructure/adapters/manifest-generation.adapter.js";
import type { MCPServerAdapterDependencies } from "../../../../src/infrastructure/adapters/mcp-server.types.js";
import { generateAdaptersTool } from "../../../../src/infrastructure/adapters/tools/generate-adapters.js";
import { generateTopologyTool } from "../../../../src/infrastructure/adapters/tools/generate-topology.js";

const TOOLS = [
  { tool: generateTopologyTool, args: { description: "an online shop" } },
  {
    tool: generateAdaptersTool,
    args: { context_name: "billing", port_names: ["ChargePort"] },
  },
];

function dependencies(baseUrl?: string): MCPServerAdapterDependencies {
  const port = new OpenAIManifestGenerationAdapter({
    apiKey: "test-key",
    baseUrl,
  });
  return {
    generateTopologyToolUseCase: new GenerateTopologyToolUseCase(port),
    generateAdaptersToolUseCase: new GenerateAdaptersToolUseCase(port),
  } as unknown as MCPServerAdapterDependencies;
}

function failure(text: string) {
  return { isError: true, content: [{ type: "text", text }] };
}

for (const { tool, args } of TOOLS) {
  describe(`${tool.name} — cancel with a model call open`, () => {
    let server: Server;
    let baseUrl: string;
    let requests: number;
    let respond: (response: ServerResponse) => void;

    beforeEach(async () => {
      requests = 0;
      server = createServer((request, response) => {
        requests += 1;
        request.resume();
        respond(response);
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    });

    for (const [stage, stall] of [
      ["before the response headers", () => {}],
      [
        "during the response body",
        (response: ServerResponse) => {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.write('{"choices":[');
        },
      ],
    ] as const) {
      it(`ends the call ${stage}`, async () => {
        let closed = false;
        let reached!: () => void;
        const open = new Promise<void>((done) => (reached = done));
        respond = (response) => {
          response.on("close", () => (closed = true));
          stall(response);
          reached();
        };
        const controller = new AbortController();

        const answer = tool.handler(
          args,
          dependencies(baseUrl),
          controller.signal,
        );
        await open;
        // Lets the client read what the stub sent before the cancel.
        await new Promise((done) => setTimeout(done, 50));
        controller.abort();

        assert.deepStrictEqual(
          await answer,
          failure("This operation was aborted"),
        );
        await vi.waitFor(() => assert.ok(closed));
        assert.strictEqual(requests, 1);
      }, 5_000);
    }
  });

  describe(`${tool.name} — cancel between model calls`, () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("makes no call for a request that is already cancelled", async () => {
      const fetchStub = vi.fn(async () => new Response("{}"));
      vi.stubGlobal("fetch", fetchStub);

      const answer = await tool.handler(
        args,
        dependencies(),
        AbortSignal.abort(),
      );

      assert.deepStrictEqual(answer, failure("Request aborted"));
      assert.strictEqual(fetchStub.mock.calls.length, 0);
    });

    it("makes no retry after an unusable response", async () => {
      const controller = new AbortController();
      const fetchStub = vi.fn(async () => {
        controller.abort();
        return Response.json({
          choices: [{ message: { content: "no json" } }],
        });
      });
      vi.stubGlobal("fetch", fetchStub);

      const answer = await tool.handler(
        args,
        dependencies(),
        controller.signal,
      );

      assert.deepStrictEqual(answer, failure("Request aborted"));
      assert.strictEqual(fetchStub.mock.calls.length, 1);
    });
  });
}
